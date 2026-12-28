'use strict'
// streamsports99 source: public cdnlivetv api (events + channels), player page -> tokenised m3u8
const { createKeep } = require('./keep')
const why = require('./why')
const BASES = ['https://api.cdnlivetv.is/api/v1', 'https://api.cdnlivetv.ru/api/v1']
const Q = '?user=cdnlivetv&plan=free'
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36'
const TTL = 60 * 1000
const URL_TTL = 30 * 60 * 1000
// ENABLE_SS99=0 leaves the source out everywhere and makes no requests to its servers
const enabled = (env = process.env) => env.ENABLE_SS99 !== '0'

function createSs99({ fetchImpl = fetch, now = Date.now } = {}) {
  const urls = new Map() // player url -> {at, url}

  async function getJson(path) {
    let err
    for (const b of BASES) {
      try {
        const r = await fetchImpl(b + path + Q, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10000) })
        if (!r.ok) throw new Error(`HTTP ${r.status} for ${b + path}`)
        return await r.json()
      } catch (e) { err = e }
    }
    throw err
  }
  const eventsOf = d => Object.entries(d['cdn-live-tv'] || {}).filter(([, v]) => Array.isArray(v))
  const keepEvents = createKeep({ name: 'ss99 events', ttlMs: TTL, now, load: () => getJson('/events/sports/'), count: d => eventsOf(d).reduce((n, [, v]) => n + v.length, 0) })
  const keepChannels = createKeep({ name: 'ss99 channels', ttlMs: TTL, now, load: () => getJson('/channels/'), count: d => (d.channels || []).length })

  // flat event list: [{gameID, name, sport, tournament, img, start, end, status, channels}]
  async function events() {
    return eventsOf(await keepEvents.get()).flatMap(([sport, v]) => v.map(e => ({
      gameID: String(e.gameID),
      name: e.event || [e.homeTeam, e.awayTeam].filter(Boolean).join(' vs '),
      sport, tournament: e.tournament, country: e.country,
      img: e.homeTeam ? e.homeTeamIMG : e.eventIMG || e.homeTeamIMG,
      start: toSec(e.start), end: toSec(e.end), status: e.status,
      channels: (e.channels || []).map(c => ({ name: c.channel_name, url: c.url }))
    })))
  }

  async function channels() {
    return ((await keepChannels.get()).channels || []).map(c => ({ name: c.name, url: c.url, image: c.image, online: c.status === 'online' }))
  }

  // player page hides the m3u8 as base64url pieces joined in one var; decode them in order
  async function resolve(playerUrl) {
    const hit = urls.get(playerUrl)
    if (hit && now() - hit.at < URL_TTL) return hit.url
    const r = await fetchImpl(playerUrl, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10000) })
    if (!r.ok) throw Object.assign(new Error(`player ${r.status}`), { status: r.status })
    const url = playerM3u8(await r.text())
    if (!url) throw new Error('no playlist in player page')
    urls.set(playerUrl, { at: now(), url })
    return url
  }

  return { events, channels, ready: keepChannels.ready, resolve, forget: u => urls.delete(u) }
}

const b64d = s => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')

function playerM3u8(html) {
  const vars = Object.fromEntries([...html.matchAll(/var (\w+)='([^']*)'/g)].map(m => [m[1], m[2]]))
  for (const m of html.matchAll(/var (\w+)=((?:\w+\(\w+\)\+?)+);/g)) {
    const parts = [...m[2].matchAll(/\w+\((\w+)\)/g)].map(x => vars[x[1]])
    if (parts.some(p => p == null)) continue
    const s = parts.map(b64d).join('')
    if (/^https?:\/\/.+\.m3u8/.test(s)) return s
  }
  return null
}

// api times are "YYYY-MM-DD HH:MM", treated as UTC
const toSec = s => (s ? Math.floor(Date.parse(s.replace(' ', 'T') + 'Z') / 1000) || 0 : 0)

module.exports = createSs99()
module.exports.createSs99 = createSs99
module.exports.playerM3u8 = playerM3u8
module.exports.toSec = toSec
module.exports.enabled = enabled

// /ss/<b64 player url>/index.m3u8 -> playlist with segments rewritten to /ss/<b64>/s/<b64 seg>.ts
// segments are proxied too since the token may be bound to the resolving ip
function ssRouter(ss = module.exports, fetchImpl = fetch) {
  const express = require('express')
  const { createSegCache } = require('./segcache')
  const router = express.Router()
  if (!enabled()) { // links saved in an IPTV app must not reach the origin either
    router.use('/ss', (_req, res) => res.status(404).type('text/plain').send('StreamSports99 is switched off'))
    return router
  }
  const dec = s => { try { const u = Buffer.from(s, 'base64url').toString('utf8'); return /^https:\/\/[\w.-]*cdnlivetv\.\w+\//.test(u) ? u : null } catch { return null } }
  const enc = s => Buffer.from(s, 'utf8').toString('base64url')
  // segment cache + playlist prefetch: the origin caps each connection at ~2 MB/s.
  // depth 3: the viewer sits ~30 s behind the live edge on /ss/ (short sync
  // target, see app.js), so warming the newest 3 segments keeps its next
  // fetches in memory instead of on a throttled origin connection.
  const seg = createSegCache({ fetchImpl, depth: 3 })
  const UA_HDRS = { 'User-Agent': UA }

  // last good playlist per key (player url / variant url) — bridges transient
  // origin failures. The origin intermittently drops or times out playlist
  // requests; a hard 502 makes the player go through its stop-and-restart
  // recovery, which reads as the stream quitting and coming back.
  const lastGood = new Map() // key -> { at, url, text }
  const STALE_MS = 30000    // the ~60 s window slides ~3 segments in this time

  async function fetchPl(url) {
    const r = await fetchImpl(url, { headers: UA_HDRS, signal: AbortSignal.timeout(15000) })
    if (!r.ok) { r.body?.cancel?.().catch(() => {}); throw Object.assign(new Error(`playlist ${r.status}`), { status: r.status }) }
    const t = await r.text()
    // the origin intermittently answers 200 with an empty body (or a junk
    // page) while it recovers; parsing that as a playlist crashes hls.js
    // (levelParsingError) and the viewer reads it as stop-then-restart
    if (!/^#EXTM3U/.test(t.trim()) || !/#EXTINF/.test(t)) throw new Error('not a media playlist')
    return t
  }

  async function playlist(player) {
    let url = lastGood.get(player)?.url || null
    let text = null
    let lastErr = null
    for (let i = 0; i < 3 && !text; i++) {
      try {
        if (!url) url = await ss.resolve(player)
        text = await fetchPl(url)
        lastGood.set(player, { at: Date.now(), url, text })
      } catch (e) {
        lastErr = e
        // first failure: retry the same signed url — re-resolving hands out a
        // fresh signature, and every re-sign also rotates the segment urls,
        // which is exactly what trips the player's continuity check
        if (url && i === 0) {
          await new Promise(r => setTimeout(r, 600))
          continue
        }
        url = null
        ss.forget(player) // token likely expired -> re-resolve
        if (i < 2) await new Promise(r => setTimeout(r, 400))
      }
    }
    if (text) return { url, text }
    // still failing: re-serve the last good playlist while it is young enough
    // that its segments are (mostly) still in the upstream window. Serving the
    // same playlist twice is legal HLS — the player just polls again.
    const g = lastGood.get(player)
    if (g && Date.now() - g.at < STALE_MS) return { url: g.url, text: g.text }
    throw lastErr || new Error('playlist failed')
  }

  // stable segment urls: the upstream occasionally re-signs its whole window
  // (same MEDIA-SEQUENCE numbers, different signed urls). hls.js's merge check
  // treats a sequence whose relurl changed as "media sequence mismatch" and
  // fatally reloads — which reads as the stream stopping and restarting. Keep
  // the first url ever served per sequence number and keep rewriting those
  // sequences with it; the bytes are identical and mostly already in cache.
  const seqUrls = new Map() // playlist key -> Map(seq -> upstream url)
  const rewrite = (text, url, pre, key) => {
    let seq = Number((text.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1] || 0)
    // key must be stable across upstream re-resolves (the player url), or a
    // re-sign would present the same sequences with fresh urls again
    let m = seqUrls.get(key)
    if (!m) seqUrls.set(key, (m = new Map()))
    const out = text.split(/\r?\n/).map((l) => {
      if (!l.trim()) return l
      if (l.startsWith('#')) return l.replace(/URI="([^"]+)"/g, (a, u) => `URI="${pre}/s/${enc(new URL(u, url).href)}.bin"`)
      const abs = new URL(l.trim(), url).href
      if (/\.m3u8$/.test(new URL(abs).pathname)) return `${pre}/v/${enc(abs)}.m3u8`
      const keep = m.get(seq) || abs
      m.set(seq, keep)
      seq++
      return `${pre}/s/${enc(keep)}.ts`
    })
    for (const s of m.keys()) if (s < seq - 12) m.delete(s) // keep ~2 windows
    if (!m.size) seqUrls.delete(key)
    return out.join('\n')
  }
  const send = (res, out) => res.set('Content-Type', 'application/vnd.apple.mpegurl').set('Cache-Control', 'no-cache').send(out)

  router.get(/^\/ss\/([A-Za-z0-9_-]+)\/index\.m3u8$/, async (req, res) => {
    const player = dec(req.params[0])
    if (!player) return res.status(400).type('text/plain').send('bad url')
    try {
      const { url, text } = await playlist(player)
      seg.prefetch(text, { base: url, hdrs: UA_HDRS })
      why.ok('/ss/' + req.params[0])
      send(res, rewrite(text, url, `/ss/${req.params[0]}`, player))
    } catch (e) { why.fail('/ss/' + req.params[0], e); res.status(502).type('text/plain').send('upstream error: ' + e.message) }
  })

  router.get(/^\/ss\/([A-Za-z0-9_-]+)\/v\/([A-Za-z0-9_-]+)\.m3u8$/, async (req, res) => {
    const url = dec(req.params[1])
    if (!url) return res.status(400).type('text/plain').send('bad url')
    try {
      let text
      try {
        text = await fetchPl(url)
        lastGood.set(url, { at: Date.now(), url, text })
      } catch (e) {
        const g = lastGood.get(url)
        if (!(g && Date.now() - g.at < STALE_MS)) throw e
        text = g.text
      }
      seg.prefetch(text, { base: url, hdrs: UA_HDRS })
      send(res, rewrite(text, url, `/ss/${req.params[0]}`, url))
    } catch (e) { why.fail('/ss/' + req.params[0], e); res.status(502).type('text/plain').send('upstream error: ' + e.message) }
  })

  router.get(/^\/ss\/([A-Za-z0-9_-]+)\/s\/([A-Za-z0-9_-]+)\.(\w+)$/, async (req, res) => {
    const url = dec(req.params[1])
    const ext = req.params[2].toLowerCase()
    if (!url) return res.status(400).type('text/plain').send('bad url')
    try {
      // one spaced retry: the origin resets connections more often than the
      // playlist endpoint, and a failed fetch here becomes a player stall
      let e = await seg.get(url, UA_HDRS)
      if (!e) {
        await new Promise(r => setTimeout(r, 500))
        e = await seg.get(url, UA_HDRS)
      }
      if (!e) return res.status(502).type('text/plain').send('upstream returned error')
      res.set('Content-Type', e.ct || (ext === 'ts' ? 'video/mp2t' : 'application/octet-stream'))
      res.set('Content-Length', String(e.buf.length))
      res.send(e.buf)
    } catch (e) { res.status(502).type('text/plain').send('upstream error: ' + e.message) }
  })

  return router
}
module.exports.ssRouter = ssRouter
