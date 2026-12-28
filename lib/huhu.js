'use strict'
// huhu.to live tv (mhub addon, not stremio format): channel catalog + resolve -> tokenised hls (often plain http)
const { createKeep } = require('./keep')
const why = require('./why')
const BASE = 'https://huhu.to/live'
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36'
const TTL = 5 * 60 * 1000
const URL_TTL = 10 * 60 * 1000
const PAGE = 300
const PAR = 8
// background check: many channels are dead at any moment, some only for minutes
const CHECK_PAR = 12
const CHECK_TIMEOUT = 8 * 1000
const WAKE_TIMEOUT = 20 * 1000 // once it failed: some streams need 15 s or more to start, then answer fast
const FAILS = 2 // failures in a row before a channel is hidden
const RECHECK_FAIL = 10 * 60 * 1000 // second look after a first failure; also the least time between two counted failures
const RECHECK_DEAD = 30 * 60 * 1000
const RECHECK = 3 * 60 * 60 * 1000
const OUTAGE = 20 // this many failures in a row, across channels, means the trouble is not the channels

function createHuhu({ fetchImpl = fetch, now = Date.now, checks = process.env.HUHU_CHECK !== '0' } = {}) {
  let grouped = null // {list, groups}
  const urls = new Map() // id -> {at, url, headers}
  const origins = new Set() // upstream origins seen in resolves; the proxy only fetches these

  const health = new Map() // id -> {fails, at, due}
  let failRun = 0

  // outcome of opening a channel's playlist, from the background check or a viewer
  function report(id, ok) {
    const t = now()
    const h = health.get(id) || { fails: 0, at: -Infinity, due: 0 }
    if (ok) { failRun = 0; health.set(id, { fails: 0, at: t, due: t + RECHECK }); return }
    if (t - h.at < RECHECK_FAIL && h.fails) return // a player retrying is still one failure
    const outage = ++failRun >= OUTAGE
    const fails = outage ? h.fails : h.fails + 1
    health.set(id, { fails, at: t, due: t + (fails >= FAILS ? RECHECK_DEAD : RECHECK_FAIL) })
  }
  // huhu.to replaces hundreds of ids an hour; drop what is long gone from its list
  function prune(list) {
    const t = now(), ids = new Set(list.map(i => i.id))
    for (const [id, h] of health) if (!ids.has(id) && t - h.due > 24 * 60 * 60 * 1000) health.delete(id)
    for (const [id, u] of urls) if (t - u.at > URL_TTL) urls.delete(id)
  }
  const dead = id => checks && (health.get(id)?.fails || 0) >= FAILS

  // channels with their dead variants left out; a channel with none left is hidden
  const alive = groups => groups.map(g => {
    const items = g.items.filter(i => !dead(i.id))
    return items.length === g.items.length ? g : { ...g, items }
  }).filter(g => g.items.length)

  async function check(id) {
    for (let i = 0; i < 2; i++) {
      let r
      try { r = await resolve(id) } catch { // huhu.to itself: says nothing about the channel
        health.set(id, { fails: 0, at: -Infinity, ...health.get(id), due: now() + RECHECK_FAIL })
        return
      }
      try {
        const res = await fetchImpl(r.url, { headers: { 'User-Agent': UA, ...r.headers }, signal: AbortSignal.timeout(health.get(id)?.fails ? WAKE_TIMEOUT : CHECK_TIMEOUT) })
        if (res.ok) return report(id, (await res.text()).startsWith('#EXTM3U'))
        res.body?.cancel?.().catch(() => {})
        if (i || res.status >= 500) return report(id, false)
        forget(id) // 4xx: the token may have expired
      } catch { return report(id, false) }
    }
  }

  // next to check: second looks, then unchecked ones (most popular first), then the most overdue
  const busy = new Set()
  function nextDue(list) {
    const t = now()
    let second, fresh, old, due = t
    for (const { id } of list) {
      if (busy.has(id)) continue
      const h = health.get(id)
      if (!h) fresh ??= id
      else if (h.due > t) continue
      else if (h.fails && h.fails < FAILS) second ??= id
      else if (h.due <= due) { old = id; due = h.due }
    }
    return second ?? fresh ?? old
  }

  function startChecks() {
    let on = checks
    const nap = ms => new Promise(r => setTimeout(r, ms).unref())
    const worker = async () => {
      while (on) {
        const c = await load().catch(() => null)
        const id = c && nextDue(c.list)
        if (!id) { await nap(30 * 1000); continue }
        busy.add(id) // no await since nextDue, or two workers take the same one
        try { await check(id) } finally { busy.delete(id) }
      }
    }
    for (let i = 0; i < CHECK_PAR; i++) worker()
    return () => { on = false }
  }

  async function getJson(url) {
    const r = await fetchImpl(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) })
    if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status} for ${url}`), { status: r.status })
    return r.json()
  }
  const page = c => getJson(`${BASE}/catalog/live/channels.json?sort=trending${c ? '&cursor=' + c : ''}`)

  // cursor is a numeric offset, so fetch the remaining pages in parallel batches
  async function fetchAll() {
    const first = await page(0)
    const list = [...(first.items || [])]
    let next = first.nextCursor
    if (next && !/^\d+$/.test(String(next))) { // opaque cursor: sequential
      while (next) { const p = await page(next); list.push(...(p.items || [])); next = p.nextCursor }
      return list
    }
    let off = Number(next) || 0
    while (off) {
      const pages = await Promise.all(Array.from({ length: PAR }, (_, i) => page(off + i * PAGE)))
      let done = false
      for (const p of pages) { list.push(...(p.items || [])); if (!p.nextCursor) { done = true; break } }
      off = done ? 0 : off + PAR * PAGE
    }
    const seen = new Set()
    return list.filter(i => i && i.id && !seen.has(i.id) && seen.add(i.id))
  }

  // waitMs 0: serve the old list while a refresh runs. A lineup cut short by a
  // bad page is caught by its length.
  const keep = createKeep({ name: 'huhu', ttlMs: TTL, waitMs: 0, now, load: fetchAll })
  async function load() {
    const list = await keep.get()
    if (grouped?.list !== list) { grouped = { list, groups: groupChannels(list) }; prune(list) }
    return grouped
  }

  async function resolve(id) {
    const hit = urls.get(id)
    if (hit && now() - hit.at < URL_TTL) return hit
    const d = await getJson(`${BASE}/resolve?url=${encodeURIComponent(`${BASE}/play/${id}`)}`)
    if (!d || !/^https?:\/\//.test(d.url || '')) throw new Error('no url from resolve')
    const v = { at: now(), url: d.url, headers: d.headers && typeof d.headers === 'object' ? d.headers : {} }
    urls.set(id, v)
    origins.add(new URL(d.url).origin)
    return v
  }

  const forget = id => urls.delete(id)

  return {
    channels: async () => (await load()).list,
    groups: async () => (await load()).groups,
    alive, dead, report, check, nextDue, startChecks,
    resolve, forget, warm: () => load(), ready: keep.ready,
    known: u => { try { return origins.has(new URL(u).origin) } catch { return false } }
  }
}

// "4K TR: TRT SPOR HD (1)" -> full "TRT SPOR HD", base "TRT SPOR", src "1"
const QUAL = /\s+(?:F?HD\+?|SD|UHD|[48]K|HEVC|H\.?265|\(H265\)|RAW|HQ|\(?\d{3,4}P(?:\s?FEED)?\)?|50 ?FPS|\(BACKUP(?: \d+)?\)|BACKUP|\(TURKEY\))$/i
function parseName(name) {
  const m = String(name || '').trim().match(/^(.*?)\s*\((\d+)\)$/)
  const full = (m ? m[1] : String(name || '')).replace(/^4K\s+TR:\s*/i, '').replace(/\s+/g, ' ').trim()
  let base = full, b
  while ((b = base.replace(QUAL, '')) !== base && b) base = b
  return { full, base, src: m ? m[2] : '' }
}

const fold = s => String(s || '').toLocaleLowerCase('tr').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ı/g, 'i')

// group variants of one channel (same country + base name), keeping trending order
function groupChannels(list) {
  const map = new Map()
  list.forEach((c, rank) => {
    const p = parseName(c.name)
    const tag = (c.tags || [])[0] || ''
    const key = tag + '|' + p.base.toUpperCase()
    let g = map.get(key)
    if (!g) map.set(key, g = { key, name: p.base, country: tag, rank, items: [] })
    g.items.push({ ...c, ...p })
  })
  for (const g of map.values()) g.search = fold(g.name + ' ' + g.items.map(i => i.full).join(' '))
  return [...map.values()]
}

const nowNext = (items, t) => {
  for (const i of items) {
    const epg = (i.epg || []).map(e => ({ title: e.title, start: Date.parse(e.start), end: Date.parse(e.end) })).filter(e => e.title && !/^no data$/i.test(e.title) && e.end > t)
    const cur = epg.find(e => e.start <= t)
    if (cur) return { cur, next: epg.find(e => e.start >= cur.end) }
  }
  return {}
}

module.exports = createHuhu()
Object.assign(module.exports, { createHuhu, parseName, groupChannels, nowNext, fold, UA })

// /hu/<id>/index.m3u8 -> playlist with variants as /hu/<id>/v/<b64>.m3u8 and segments as /hu/<id>/s/<b64>.ts
// everything goes through here so plain-http upstreams become https via the tunnel
function huRouter(hu = module.exports, fetchImpl = fetch) {
  const express = require('express')
  const { createSegCache } = require('./segcache')
  const router = express.Router()
  const enc = s => Buffer.from(s, 'utf8').toString('base64url')
  const dec = s => { try { return Buffer.from(s, 'base64url').toString('utf8') } catch { return '' } }
  const hdrs = r => ({ 'User-Agent': UA, ...r.headers })

  router.use('/hu', (req, res, next) => { res.set('Access-Control-Allow-Origin', '*'); next() })

  const rewrite = (text, url, pre) => text.split(/\r?\n/).map(l => {
    if (!l.trim()) return l
    if (l.startsWith('#')) return l.replace(/URI="([^"]+)"/g, (a, u) => `URI="${pre}/s/${enc(new URL(u, url).href)}.bin"`)
    const abs = new URL(l.trim(), url).href
    return /\.m3u8$/.test(new URL(abs).pathname) ? `${pre}/v/${enc(abs)}.m3u8` : `${pre}/s/${enc(abs)}.ts`
  }).join('\n')
  const send = (res, out) => res.set('Content-Type', 'application/vnd.apple.mpegurl').set('Cache-Control', 'no-cache').send(out)
  const drop = r => r.body?.cancel?.().catch(() => {})

  // segments are served from a shared cache; playlists prefetch the newest
  // segments so the player never downloads against the origin's ~2 MB/s cap
  const seg = createSegCache({ fetchImpl })

  // fetch a playlist; on 4xx the token probably expired, so re-resolve once
  async function playlist(id, url) {
    for (let i = 0; i < 2; i++) {
      const r = await hu.resolve(id)
      const u = url || r.url
      const report = ok => { if (!url) hu.report?.(id, ok) }
      if (url && !hu.known(url)) throw new Error('foreign url')
      const res = await fetchImpl(u, { headers: hdrs(r), signal: AbortSignal.timeout(15000) }).catch(e => { report(false); throw e })
      if (res.ok) {
        const text = await res.text()
        report(text.startsWith('#EXTM3U'))
        return { url: res.url || u, text, hdrs: hdrs(r) }
      }
      drop(res)
      if (i || res.status >= 500) report(false)
      const err = Object.assign(new Error(`playlist ${res.status}`), { status: res.status })
      if (i || res.status >= 500) throw err
      hu.forget(id)
      if (url) throw err // variant urls carry the old token
    }
  }

  const ID = '([0-9A-Za-z_-]{1,40})'
  router.get(new RegExp(`^/hu/${ID}/index\\.m3u8$`), async (req, res) => {
    try {
      const { url, text, hdrs: h } = await playlist(req.params[0])
      why.ok('/hu/' + req.params[0])
      seg.prefetch(text, { base: url, hdrs: h })
      send(res, rewrite(text, url, `/hu/${req.params[0]}`))
    } catch (e) { why.fail('/hu/' + req.params[0], e); res.status(502).type('text/plain').send('upstream error: ' + e.message) }
  })

  router.get(new RegExp(`^/hu/${ID}/v/([A-Za-z0-9_-]+)\\.m3u8$`), async (req, res) => {
    try {
      const { url, text, hdrs: h } = await playlist(req.params[0], dec(req.params[1]))
      seg.prefetch(text, { base: url, hdrs: h })
      send(res, rewrite(text, url, `/hu/${req.params[0]}`))
    } catch (e) { why.fail('/hu/' + req.params[0], e); res.status(502).type('text/plain').send('upstream error: ' + e.message) }
  })

  router.get(new RegExp(`^/hu/${ID}/s/([A-Za-z0-9_-]+)\\.(\\w+)$`), async (req, res) => {
    const id = req.params[0], url = dec(req.params[1]), ext = req.params[2].toLowerCase()
    try {
      const r = await hu.resolve(id)
      if (!hu.known(url)) return res.status(400).type('text/plain').send('bad url')
      const e = await seg.get(url, hdrs(r))
      if (!e) {
        if (ext !== 'bin') hu.forget(id)
        return res.status(502).type('text/plain').send('upstream returned error')
      }
      res.set('Content-Type', e.ct || (ext === 'ts' ? 'video/mp2t' : 'application/octet-stream'))
      res.set('Content-Length', String(e.buf.length))
      res.send(e.buf)
    } catch (e) { res.status(502).type('text/plain').send('upstream error: ' + e.message) }
  })

  return router
}
module.exports.huRouter = huRouter
