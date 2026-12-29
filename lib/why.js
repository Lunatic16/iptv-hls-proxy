'use strict';
// Why a stream did not play, as far as its source told us. The players ask for
// it separately (/api/why), since a proxy in front may replace a 502's body.
const KEEP_MS = 2 * 60 * 1000;
const MAX = 500;
const SILENT = new Set(['UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ETIMEDOUT', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH']);

// null: we don't know
function classify(e) {
  const status = Number(e?.status) || 0;
  if (status === 404 || status === 410) return { reason: 'notfound', status };
  if (status === 401 || status === 403 || status === 451) return { reason: 'refused', status };
  if (status >= 400) return { reason: 'error', status };
  if (e?.name === 'TimeoutError' || SILENT.has(e?.code) || SILENT.has(e?.cause?.code)) return { reason: 'silent' };
  return null;
}

function createWhy({ now = Date.now } = {}) {
  const seen = new Map(); // '/p/<uri>' | '/hu/<id>' | '/ss/<b64>' -> { why, at }
  return {
    ok(key) { seen.delete(key); },
    fail(key, e) {
      seen.delete(key);
      const why = classify(e);
      if (!why) return;
      seen.set(key, { why, at: now() });
      if (seen.size > MAX) seen.delete(seen.keys().next().value);
    },
    // src: a playlist path as the web pages use it
    get(src) {
      let key;
      try { key = decodeURIComponent(String(src)).replace(/\/(?:master|index)\.m3u8$/, ''); } catch { return null; }
      const hit = seen.get(key);
      return hit && now() - hit.at < KEEP_MS ? hit.why : null;
    },
  };
}

module.exports = createWhy();
Object.assign(module.exports, { createWhy, classify });
