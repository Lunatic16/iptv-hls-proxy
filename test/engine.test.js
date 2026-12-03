const test = require('node:test')
const assert = require('node:assert')
const { createEngine, lifecycle, defaultCfg } = require('../lib/engine')

const T0 = 1_700_000_000 // fixed "now" in seconds

const mkHu = () => ({
  groups: async () => [{
    key: 'tr|TRT SPOR', name: 'TRT SPOR', country: 'Turkey',
    items: [{
      id: 'abc123', name: 'TRT SPOR HD (1)', full: 'TRT SPOR HD',
      epg: [{ title: 'Football: Match A', start: '2023-11-14T22:00:00Z', end: '2023-11-15T00:00:00Z' }],
    }, { id: 'def456', name: 'TRT SPOR HD (2)', full: 'TRT SPOR HD · source 2' }],
  }],
})
const mkSs = () => ({
  channels: async () => [
    { name: 'SS Sports 1', url: 'https://player.cdnlivetv.is/p/1', online: true, image: 'http://img/1.png' },
    { name: 'SS Sports 2', url: 'https://player.cdnlivetv.is/p/2', online: false, image: '' },
  ],
  events: async () => [
    { gameID: 'g1', name: 'Final: A vs B', sport: 'Football', img: 'http://img/ev.png', start: T0 + 1800, end: T0 + 7200, status: '', channels: [{ name: 'SS 1', url: 'https://player.cdnlivetv.is/p/3' }] },
    { gameID: 'g2', name: 'Old match', sport: 'Football', img: '', start: T0 - 9 * 3600, end: T0 - 8 * 3600, status: '', channels: [{ name: 'SS 1', url: 'https://player.cdnlivetv.is/p/4' }] },
  ],
})
const mkApi = () => ({
  flatten: async () => [
    { uri_name: 'always-1', name: 'PPV 24/7 Channel', always_live: 1, poster: 'http://p/1', category_name: '24/7 Streams', source_tag: 'M', substreams: [{ uri_name: 'always-1/alt', source_tag: 'Alt' }] },
    { uri_name: 'live-1', name: 'PPV Live Event', starts_at: T0 - 100, ends_at: T0 + 7000, category_name: 'Football', poster: '', source_tag: 'M', substreams: [] },
    { uri_name: 'soon-1', name: 'PPV Soon Event', starts_at: T0 + 3600, ends_at: T0 + 9000, category_name: 'Tennis', poster: '', source_tag: '', substreams: [] },
    { uri_name: 'over-1', name: 'PPV Over Event', starts_at: T0 - 9000, ends_at: T0 - 6000, category_name: 'Misc', poster: '', source_tag: '', substreams: [] },
  ],
})

const mkEngine = (cfg = {}) => createEngine({ api: mkApi(), hu: mkHu(), ss: mkSs(), now: () => T0, cfg: { ...defaultCfg({}), ...cfg } })

test('lifecycle: upcoming -> live (preStart .. postEnd) -> ended', () => {
  const cfg = defaultCfg({})
  const start = 1000, end = 2000
  assert.equal(lifecycle(start, end, 1000 - cfg.preStartMin * 60 - 1, cfg), 'upcoming')
  assert.equal(lifecycle(start, end, 1000 - cfg.preStartMin * 60, cfg), 'live') // starts preStart minutes early
  assert.equal(lifecycle(start, end, 2000 + cfg.postEndMin * 60, cfg), 'live')
  assert.equal(lifecycle(start, end, 2000 + cfg.postEndMin * 60 + 1, cfg), 'ended')
  // no end time: live once started, forever
  assert.equal(lifecycle(1000, 0, 999_999_999, cfg), 'live')
})

test('default config from env (preStart/postEnd/retention)', () => {
  const cfg = defaultCfg({ PRE_START_MINUTES: '10', POST_END_GRACE_MINUTES: '45', RETENTION_HOURS: '12' })
  assert.deepEqual(cfg, { preStartMin: 10, postEndMin: 45, retentionHours: 12 })
  assert.deepEqual(defaultCfg({}), { preStartMin: 15, postEndMin: 30, retentionHours: 24 })
})

test('channels: all sources, deterministic numbering, group order', async () => {
  const ch = await mkEngine().channels()
  // 1 huhu group + 1 online ss99 channel (offline excluded) + 1 ppv always-live
  assert.equal(ch.length, 3)
  // localeCompare sorts case-insensitively: ppv.st < Sports < Turkey
  assert.deepEqual(ch.map(c => c.group), ['ppv.st 24/7', 'Sports TV', 'Turkey'])
  assert.deepEqual(ch.map(c => c.num), [1, 2, 3])
  const hu = ch.find(c => c.src === 'huhu')
  assert.equal(hu.id, 'huhu:' + Buffer.from('tr|TRT SPOR').toString('base64url'))
  assert.equal(hu.tvgId, 'huhu-' + Buffer.from('tr|TRT SPOR').toString('base64url'))
  assert.equal(hu.sources.length, 2)
  assert.equal(hu.sources[0].url, '/hu/abc123/index.m3u8')
  assert.equal(hu.epg.length, 1)
  const ppv = ch.find(c => c.src === 'ppv')
  assert.equal(ppv.sources.length, 2) // main + substream
  assert.equal(ppv.sources[1].url, '/p/always-1%2Falt/master.m3u8')
})

test('events: lifecycle computed at request time, ended pruned from the list', async () => {
  const ev = await mkEngine().events()
  // ended ppv + ended ss99 excluded; live-1, soon-1 (ppv) and Final (ss99) stay
  assert.deepEqual(ev.map(e => e.id), ['ppv:live-1', 'ss99:ev:g1', 'ppv:soon-1'])
  assert.equal(ev[0].state, 'live')
  assert.equal(ev[1].state, 'upcoming')
  assert.equal(ev[1].sources[0].url, '/ss/' + Buffer.from('https://player.cdnlivetv.is/p/3').toString('base64url') + '/index.m3u8')
})

test('ended events land in the registry and the sweep prunes them after retention', async () => {
  let clock = T0
  const engine = createEngine({ api: mkApi(), hu: mkHu(), ss: mkSs(), now: () => clock, cfg: { ...defaultCfg({}) } })
  await engine.events()
  assert.equal(engine.endedCount(), 2) // over-1 (ppv) + g2 (ss99)
  // sweep right away: nothing pruned (ended less than 24 h ago)
  assert.equal(engine.sweep(), 0)
  // advance the clock past retention -> both pruned
  clock = T0 + 25 * 3600
  assert.equal(engine.sweep(), 2)
  assert.equal(engine.endedCount(), 0)
})

test('m3u: combined/247/events playlists with tvg-url and group filters', async () => {
  const engine = mkEngine()
  const all = await engine.m3u('http://x', 'all')
  assert.match(all, /^#EXTM3U x-tvg-url="http:\/\/x\/epg\.xml"/)
  assert.match(all, /tvg-id="huhu-[^"]+" tvg-name="TRT SPOR" group-title="Turkey",TRT SPOR/)
  assert.match(all, /group-title="ppv\.st 24\/7"/)
  assert.match(all, /group-title="Football",Final: A vs B/)
  // urls are absolutized for external players
  assert.match(all, /http:\/\/x\/hu\/abc123\/index\.m3u8/)
  assert.match(all, /http:\/\/x\/p\/live-1\/master\.m3u8/)
  const nOf = (s, re) => s.split('\n').filter(l => re.test(l)).length
  // combined = 3 channels + 3 events
  assert.equal(nOf(all, /^#EXTINF/), 6)
  const only247 = await engine.m3u('http://x', '247')
  assert.equal(nOf(only247, /^#EXTINF/), 3)
  const onlyEv = await engine.m3u('http://x', 'events')
  assert.equal(nOf(onlyEv, /^#EXTINF/), 3)
  // group/category filters
  const turkey = await engine.m3u('http://x', '247', { groups: ['Turkey'] })
  assert.equal(nOf(turkey, /^#EXTINF/), 1)
  const football = await engine.m3u('http://x', 'events', { cats: ['Football'] })
  assert.equal(nOf(football, /^#EXTINF/), 2) // Final + (Old match is ended -> excluded)
})

test('epg: xmltv channels + programmes with real event times, escaped text', async () => {
  // soon-1 carries a category needing XML escaping
  const engine = createEngine({
    api: { flatten: async () => [
      { uri_name: 'soon-1', name: 'PPV Soon Event', starts_at: T0 + 3600, ends_at: T0 + 9000, category_name: 'Drama & <Sports>', poster: '', source_tag: '', substreams: [] },
    ] },
    hu: { groups: async () => [] }, ss: { channels: async () => [], events: async () => [] }, now: () => T0,
  })
  const xml0 = await engine.epg()
  assert.match(xml0, /<category lang="en">Drama &amp; &lt;Sports&gt;<\/category>/)
})

test('epg: guide carries real event times and registry history', async () => {
  const engine = mkEngine()
  const xml = await engine.epg()
  assert.match(xml, /<tv generator-info-name="ppv-iptv">/)
  assert.match(xml, /<channel id="huhu-[^"]+"><display-name>TRT SPOR<\/display-name><\/channel>/)
  // huhu epg carried into the guide (UTC xmltv date form)
  assert.match(xml, /<title lang="en">Football: Match A<\/title>/)
  assert.match(xml, /start="20231114220000 \+0000" stop="20231115000000 \+0000"/)
  // live ppv event has a real programme window
  assert.match(xml, /<programme channel="ppv-live-1" start="\d+ \+0000" stop="\d+ \+0000">/)
  assert.match(xml, /<desc lang="en">Football · 1 source\(s\)<\/desc>/)
  // ended events (within retention) stay in the guide for history
  assert.match(xml, /channel="ppv-over-1"/)
  assert.match(xml, /channel="ss99-ev-g2"/)
})

test('epg: channels without guide data get a placeholder programme', async () => {
  const xml = await mkEngine().epg()
  assert.match(xml, /<title lang="en">SS Sports 1 — live<\/title>/)
})

test('upstream failures degrade to empty source sections, never throw', async () => {
  const engine = createEngine({
    api: { flatten: async () => { throw new Error('down') } },
    hu: { groups: async () => { throw new Error('down') } },
    ss: { channels: async () => { throw new Error('down') }, events: async () => { throw new Error('down') } },
    now: () => T0,
  })
  assert.deepEqual(await engine.channels(), [])
  assert.deepEqual(await engine.events(), [])
  const m = await engine.m3u('http://x')
  assert.equal(m, '#EXTM3U x-tvg-url="http://x/epg.xml"\n')
})
