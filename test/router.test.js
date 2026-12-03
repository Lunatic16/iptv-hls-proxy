const test = require('node:test')
const assert = require('node:assert')
const { stremioRouter, parseExtras } = require('../lib/router')
const express = require('express')

test('parseExtras: path-style extras', () => {
  assert.deepEqual(parseExtras(''), {})
  assert.deepEqual(parseExtras('search=Arsenal'), { search: 'Arsenal' })
  assert.deepEqual(parseExtras('search=Arsenal%20FC&genre=Football&skip=100'), { search: 'Arsenal FC', genre: 'Football', skip: '100' })
  assert.deepEqual(parseExtras('flag'), { flag: '' })
})

test('stremioRouter serves manifest/catalog/meta/stream with path extras', async () => {
  const calls = []
  const iface = {
    manifest: { id: 'org.ppvst.live', resources: ['catalog', 'meta', 'stream'] },
    async get(kind, type, id, extra) {
      if (id === 'boom') throw new Error('kaboom')
      calls.push({ kind, type, id, extra })
      if (kind === 'catalog') return { metas: [{ id, name: 'x' }] }
      if (kind === 'meta') return { meta: { id } }
      if (kind === 'stream') return { streams: [{ url: 'http://x' }] }
      throw new Error('bad kind')
    },
  }
  const app = express()
  app.disable('x-powered-by')
  app.use(stremioRouter(iface))
  const server = app.listen(0)
  await new Promise((ok) => server.on('listening', ok))
  const base = `http://127.0.0.1:${server.address().port}`
  const j = async (path) => (await fetch(base + path)).json()

  try {
    const man = await j('/manifest.json')
    assert.equal(man.id, 'org.ppvst.live')

    await j('/catalog/tv/ppv-live.json')
    assert.deepEqual(calls.at(-1), { kind: 'catalog', type: 'tv', id: 'ppv-live', extra: {} })

    // extras ride in the path, exactly as Stremio/the old SDK expect
    await j('/catalog/tv/ppv-live/search=Arsenal%20FC&skip=100.json')
    assert.deepEqual(calls.at(-1), { kind: 'catalog', type: 'tv', id: 'ppv-live', extra: { search: 'Arsenal FC', skip: '100' } })

    await j('/catalog/tv/ppv-category/genre=Football.json')
    assert.deepEqual(calls.at(-1).extra, { genre: 'Football' })

    await j('/meta/tv/ppv:live-high.json')
    assert.deepEqual(calls.at(-1), { kind: 'meta', type: 'tv', id: 'ppv:live-high', extra: {} })

    await j('/stream/tv/huhu:abc.json')
    assert.deepEqual(calls.at(-1), { kind: 'stream', type: 'tv', id: 'huhu:abc', extra: {} })

    // handler errors -> 500 json
    const r2 = await fetch(base + '/stream/tv/boom.json').then(async r => ({ s: r.status, b: await r.json() }))
    assert.equal(r2.s, 500)
    assert.ok(r2.b.err.includes('kaboom'))
  } finally {
    server.close()
    server.closeAllConnections?.()
  }
})
