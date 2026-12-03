const test = require('node:test')
const assert = require('node:assert')
const { createSegCache } = require('../lib/segcache')

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64url')
const tsBody = (n) => Buffer.alloc(1024 * 1024, n) // 1 MB segments

function fakeUp(inflight) {
  const calls = []
  const fetch = async (u) => {
    calls.push(u)
    await new Promise((ok) => setTimeout(ok, 10)) // joinable window
    if (u.includes('gone')) return { ok: false, status: 404, body: null }
    return { ok: true, headers: new Headers({ 'content-type': 'video/mp2t' }), body: new Blob([tsBody(calls.length)]).stream(), arrayBuffer: async () => tsBody(calls.length).buffer }
  }
  return { fetch, calls }
}

test('get caches, joins inflight downloads and reports content type', async () => {
  const { fetch, calls } = fakeUp()
  const seg = createSegCache({ fetchImpl: fetch, maxBytes: 8 * 1024 * 1024 })
  const u = 'http://up/seg1.ts'
  const [a, b] = await Promise.all([seg.get(u), seg.get(u)]) // concurrent: one download
  assert.equal(calls.length, 1, 'second get joins the first download')
  assert.equal(a.buf.length, 1024 * 1024)
  assert.equal(a.ct, 'video/mp2t')
  assert.equal((await seg.get(u)).buf, b.buf, 'cache hit returns the stored entry')
  assert.equal(calls.length, 1)
})

test('prefetch warms only the newest media segments, skipping variants', async () => {
  const { fetch, calls } = fakeUp()
  const seg = createSegCache({ fetchImpl: fetch, depth: 2 })
  const pl = ['#EXTM3U', 'http://up/a.ts', 'http://up/list.m3u8', 'seg_c.ts', 'seg_d.ts'].join('\n')
  const started = seg.prefetch(pl, { base: 'http://up/live/' })
  assert.equal(started, 2, 'depth 2: only the two newest segments')
  await new Promise((ok) => setTimeout(ok, 30))
  assert.deepEqual(calls.sort(), ['http://up/live/seg_c.ts', 'http://up/live/seg_d.ts'], 'relative lines resolved against base')
  // a second poll with the same playlist starts nothing new
  assert.equal(seg.prefetch(pl, { base: 'http://up/live/' }), 0)
  // the player's own fetch is served from the warmed cache
  const e = await seg.get('http://up/live/seg_d.ts')
  assert.equal(e.buf[0], 2)
})

test('byte budget evicts oldest entries', async () => {
  const { fetch } = fakeUp()
  const seg = createSegCache({ fetchImpl: fetch, maxBytes: 2.5 * 1024 * 1024 })
  await seg.get('http://up/one.ts')
  await seg.get('http://up/two.ts')
  await seg.get('http://up/three.ts') // 3 MB total > 2.5 MB budget
  const st = seg.stats()
  assert.equal(st.entries, 2)
  assert.ok(st.bytes <= 2.5 * 1024 * 1024)
  assert.equal(await seg.get('http://up/gone.ts'), null, 'upstream error -> null')
})
