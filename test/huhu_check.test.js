const test = require('node:test')
const assert = require('node:assert')
const express = require('express')
const { createHuhu, huRouter } = require('../lib/huhu')
const { createEngine } = require('../lib/engine')
const { buildAddon } = require('../lib/addon')

const MIN = 60 * 1000
const item = (id, name) => ({ id, name, tags: ['Turkey'] })
// status per id: number = http status, 'hang' = timeout, 'junk' = 200 without a playlist; resolveDown = huhu.to itself fails
function setup(list, opts = {}) {
  const s = { t: 1e12, status: {}, resolveDown: false, asked: [] }
  const fetchImpl = async u => {
    if (u.includes('/channels.json')) return { ok: true, json: async () => ({ items: list }) }
    if (u.includes('/resolve')) {
      if (s.resolveDown) return { ok: false, status: 500 }
      return { ok: true, json: async () => ({ url: 'http://up.stream/' + u.split('%2Fplay%2F')[1] }) }
    }
    const id = u.split('/').pop()
    s.asked.push(id)
    const st = s.status[id] ?? 200
    if (st === 'hang') throw new Error('timeout')
    return { ok: st === 200 || st === 'junk', status: st === 'junk' ? 200 : st, url: u, text: async () => st === 'junk' ? '<html>' : '#EXTM3U\n' }
  }
  s.fetchImpl = fetchImpl
  s.hu = createHuhu({ fetchImpl, now: () => s.t, checks: true, ...opts })
  s.engine = createEngine({ api: { flatten: async () => [] }, hu: s.hu, ss: null })
  s.failTwice = async id => { await s.hu.check(id); s.t += 11 * MIN; await s.hu.check(id) }
  return s
}
const LIST = [item('a1', 'ALPHA (1)'), item('a2', 'ALPHA (2)'), item('b1', 'BRAVO (1)'), item('c1', 'CHARLIE (1)')]

test('hidden after two failures, not one, and back once it works', async () => {
  for (const bad of [502, 403, 'hang', 'junk']) {
    const s = setup(LIST)
    s.status.b1 = bad
    await s.hu.check('b1')
    assert.equal(s.hu.dead('b1'), false, 'one failure is not enough')
    await s.hu.check('b1')
    assert.equal(s.hu.dead('b1'), false, 'nor is a second one right away')
    s.t += 11 * MIN
    await s.hu.check('b1')
    assert.equal(s.hu.dead('b1'), true, String(bad))
    s.status.b1 = 200
    await s.hu.check('b1')
    assert.equal(s.hu.dead('b1'), false)
  }
})

test('viewer, playlist, guide and Stremio leave dead channels and sources out', async () => {
  const s = setup(LIST)
  s.status = { a1: 502, b1: 502 }
  const before = (await s.engine.channels()).map(c => [c.name, c.num])
  await s.failTwice('a1'); await s.failTwice('b1')
  const chans = await s.engine.channels()
  assert.deepEqual(chans.map(c => c.name), ['ALPHA', 'CHARLIE'])
  assert.deepEqual(chans[0].sources.map(x => x.url), ['/hu/a2/index.m3u8'])
  assert.deepEqual(chans.map(c => [c.name, c.num]), before.filter(([n]) => n !== 'BRAVO'), 'numbers stay')
  const m3u = await s.engine.m3u('http://x', '247')
  assert.ok(m3u.includes('/hu/a2/') && !/a1|b1|BRAVO/.test(m3u))
  assert.ok(!(await s.engine.epg()).includes('BRAVO'))
  const i = buildAddon({ api: { getStreams: async () => [] }, hu: s.hu, resolvePlaylist: async () => '', baseUrl: 'http://x' }).getInterface()
  const { metas } = await i.get('catalog', 'tv', 'huhu-live', {})
  assert.deepEqual(metas.map(m => m.name), ['ALPHA', 'CHARLIE'])
  assert.deepEqual((await i.get('stream', 'tv', metas[0].id)).streams.map(x => x.url), ['http://x/hu/a2/index.m3u8'])
})

test('trouble at huhu.to or on our own connection hides nothing', async () => {
  const s = setup(LIST)
  s.resolveDown = true
  await s.failTwice('b1')
  assert.equal(s.hu.dead('b1'), false)
  const many = Array.from({ length: 60 }, (_, i) => item('m' + i, `CH${i} (1)`))
  const o = setup(many)
  for (const m of many) o.status[m.id] = 'hang'
  for (const m of many) await o.hu.check(m.id)
  o.t += 11 * MIN
  for (const m of many) await o.hu.check(m.id)
  assert.equal(many.filter(m => o.hu.dead(m.id)).length, 0)
})

test('order: second look, then unchecked by popularity, then the most overdue', async () => {
  const s = setup(LIST)
  assert.equal(s.hu.nextDue(LIST), 'a1')
  s.status.a1 = 502
  await s.hu.check('a1')
  assert.equal(s.hu.nextDue(LIST), 'a2')
  s.t += 11 * MIN
  assert.equal(s.hu.nextDue(LIST), 'a1')
  for (const id of ['a1', 'a2', 'b1', 'c1']) await s.hu.check(id)
  assert.equal(s.hu.nextDue(LIST), undefined)
  s.t += 61 * MIN
  assert.equal(s.hu.nextDue(LIST), 'a1', 'a hidden one is looked at again after an hour')
})

test('a viewer opening a channel counts too', async () => {
  const s = setup(LIST)
  s.status.b1 = 502
  const srv = express().use(huRouter(s.hu, s.fetchImpl)).listen(0)
  try {
    const open = async () => (await fetch(`http://127.0.0.1:${srv.address().port}/hu/b1/index.m3u8`)).status
    for (let i = 0; i < 5; i++) assert.equal(await open(), 502)
    assert.equal(s.hu.dead('b1'), false, 'a player retrying is one failure')
    s.t += 11 * MIN
    await open()
    assert.equal(s.hu.dead('b1'), true)
    s.status.b1 = 200
    assert.equal(await open(), 200)
    assert.equal(s.hu.dead('b1'), false)
  } finally { srv.close() }
})

test('HUHU_CHECK=0 checks nothing and hides nothing', async () => {
  const s = setup(LIST, { checks: false })
  s.status.b1 = 502
  await s.failTwice('b1')
  assert.equal(s.hu.dead('b1'), false)
  s.asked = []
  s.hu.startChecks()
  await new Promise(r => setTimeout(r, 30))
  assert.deepEqual(s.asked, [])
})

test('startChecks works through the list by itself', async () => {
  const s = setup(LIST)
  const stop = s.hu.startChecks()
  await new Promise(r => setTimeout(r, 50))
  stop()
  assert.deepEqual([...s.asked].sort(), ['a1', 'a2', 'b1', 'c1'])
})
