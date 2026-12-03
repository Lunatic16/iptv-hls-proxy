'use strict';
// Bounded byte cache for live segments, with background prefetch of the newest
// segments of a playlist.
//
// Why: the huhu/ss99 origins throttle to ~2 MB/s per connection while an 11 s
// segment weighs 10-16 MB, and their playlist windows hold only ~6 segments
// (~65 s). A player that downloads sequentially can barely keep pace, and one
// slow fetch makes the window slide past its position — the visible result is
// stall, forward jump, stall. The server prefetches the newest segments over
// parallel connections (the per-connection throttle is upstream-side, not a
// server-side limit), so player fetches are served from memory instantly and
// supply is decoupled from the player's own download.
//
// Only used for /hu/ and /ss/: the ppv.st CDN allows one concurrent stream per
// IP, so prefetching there would fight with the player's own fetch.

const DEFAULT_MAX_BYTES = 160 * 1024 * 1024; // ~10 segments at 16 MB
const SEGMENT_TTL_MS = 90 * 1000;            // a 6-segment window slides past this fast

function createSegCache({ fetchImpl = fetch, maxBytes = DEFAULT_MAX_BYTES, ttlMs = SEGMENT_TTL_MS, depth = 2 } = {}) {
  const cache = new Map();   // url -> { at, buf, ct }  (Map order = LRU order)
  const pending = new Map(); // url -> Promise<entry|null>, joins concurrent requests
  let bytes = 0;
  let lastSweep = 0;

  function dropEntry(url) {
    const e = cache.get(url);
    if (e) { bytes -= e.buf.length; cache.delete(url); }
  }

  // prune expired entries first, then enforce the byte budget from the oldest side
  function evict(now = Date.now()) {
    for (const [k, v] of cache) if (now - v.at > ttlMs) dropEntry(k);
    while (bytes > maxBytes && cache.size) {
      const [k] = cache.entries().next().value;
      dropEntry(k);
    }
  }

  // junk guard: the origins intermittently answer 200 with an error page
  // (HTML/json/plain text) instead of media bytes. Caching/serving that
  // poisons the decoder — the element sets a sticky error, every later
  // appendBuffer throws and the picture freezes. Valid TS (0x47 sync),
  // fMP4 ('ftyp'/'styp') and ADTS audio never start with '<' and never carry
  // a text content type, so valid huhu / StreamSports99 segments pass.
  function looksLikeJunk(buf, ct) {
    if (/\btext\/html\b|\bapplication\/(json|xhtml)\b|\btext\/plain\b/i.test(ct || '')) return true;
    const b = buf[0];
    return b === 0x3c; // '<'
  }

  async function fetchBuf(url, hdrs) {
    const r = await fetchImpl(url, { headers: hdrs, signal: AbortSignal.timeout(30000) });
    if (!r.ok) { r.body?.cancel?.().catch(() => {}); return null; }
    // fake fetches in tests hand back a bare web stream, not a Response
    const ab = typeof r.arrayBuffer === 'function' ? await r.arrayBuffer() : await new Response(r.body).arrayBuffer();
    const e = { at: Date.now(), buf: Buffer.from(ab), ct: r.headers?.get?.('content-type') || '' };
    if (looksLikeJunk(e.buf, e.ct)) { r.body?.cancel?.().catch(() => {}); return null; }
    if (cache.has(url)) dropEntry(url);
    cache.set(url, e);
    bytes += e.buf.length;
    evict();
    return e;
  }

  // cached entry, joining an in-flight download when one exists
  function get(url, hdrs = {}) {
    const hit = cache.get(url);
    if (hit) { cache.delete(url); cache.set(url, hit); return Promise.resolve(hit); } // LRU touch
    let p = pending.get(url);
    if (!p) {
      p = fetchBuf(url, hdrs)
        .catch(() => null)
        .finally(() => pending.delete(url));
      pending.set(url, p);
    }
    return p;
  }

  // Warm the newest `depth` media segments of an upstream playlist. Called when
  // a playlist is served, i.e. only while a player is actually polling the
  // stream. Fire-and-forget: never delays the response, failures stay silent.
  function prefetch(text, { base = '', hdrs = {}, depth: d = depth } = {}) {
    const now = Date.now();
    if (now - lastSweep > 5000) { evict(now); lastSweep = now; }
    const segs = text.split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && !/\.m3u8(\?|$)/i.test(l))
      .map((l) => { try { return base ? new URL(l, base).href : l; } catch { return ''; } })
      .filter((u) => /^https?:\/\//.test(u))
      .slice(-d);
    let started = 0;
    for (const u of segs) {
      if (cache.has(u) || pending.has(u)) continue;
      get(u, hdrs).catch(() => {});
      started++;
    }
    return started;
  }

  function stats() { return { entries: cache.size, bytes, inflight: pending.size }; }
  return { get, prefetch, stats };
}

module.exports = { createSegCache, DEFAULT_MAX_BYTES, SEGMENT_TTL_MS };
