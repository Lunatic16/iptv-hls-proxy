'use strict';
const path = require('path');
const express = require('express');
const QRCode = require('qrcode');

const PORT = Number(process.env.PORT) || 7000;
const ENV_BASE = (process.env.BASE_URL || '').replace(/\/+$/, '');

function tryRequire(p) {
  try { return require(p); } catch (e) {
    if (e.code === 'MODULE_NOT_FOUND' && e.message.includes(p)) return null;
    throw e;
  }
}

let resolvePlaylist;
if (process.env.STUB_RESOLVE) {
  resolvePlaylist = async () => 'https://stub.invalid/secure/stub/0/0/stub/index.m3u8';
  console.warn('[server] STUB_RESOLVE=1: using fixed stub playlist URL');
} else {
  const r = tryRequire('./lib/resolve');
  if (r && typeof r.resolvePlaylist === 'function') resolvePlaylist = r.resolvePlaylist;
  else {
    console.warn('[server] lib/resolve.js not found; using stub that throws "resolver not implemented"');
    resolvePlaylist = async () => { throw new Error('resolver not implemented'); };
  }
}

const apiMod = tryRequire('./lib/api') || {};
const api = apiMod.api || apiMod;
const ss99 = require('./lib/ss99');
const huhu = require('./lib/huhu');
const { buildAddon, categoriesFromStreams } = require('./lib/addon');
const { createProxy } = require('./lib/proxy');
const { stremioRouter } = require('./lib/router');
const { createEngine } = require('./lib/engine');
const { createAssets } = require('./lib/assets');
const why = require('./lib/why');
const resolverMod = tryRequire('./lib/resolve');

// Real ppv.st categories for the manifest's genre options; routers rebuild once loaded.
let ppvCategories;
api.getStreams?.()
  .then(list => { ppvCategories = categoriesFromStreams(list); routers.clear(); console.log(`[server] ppv categories loaded: ${ppvCategories.length}`); })
  .catch(e => console.warn('[server] ppv category warmup failed: ' + e.message));

// playlist & EPG engine + ended-event retention sweep
const engine = createEngine({ api, hu: huhu, ss: ss99.enabled() ? ss99 : null });
engine.startSweep();

// One addon router per base URL (derived from request host unless BASE_URL is set).
const routers = new Map();
function routerFor(baseUrl) {
  let r = routers.get(baseUrl);
  if (!r) {
    const addon = buildAddon({ api, resolvePlaylist, baseUrl, categories: ppvCategories });
    r = stremioRouter(addon.getInterface());
    routers.set(baseUrl, r);
  }
  return r;
}
function baseUrlOf(req) {
  return ENV_BASE || `${req.protocol}://${req.get('host')}`;
}

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');

const CORS_PATHS = ['/manifest.json', '/catalog', '/stream', '/meta', '/api', '/playlist.m3u8', '/playlist-247.m3u8', '/playlist-events.m3u8', '/epg.xml', '/qr'];
app.use(CORS_PATHS, (req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.get('/healthz', (req, res) => {
  let streams = 0;
  try {
    if (typeof api.cachedCount === 'function') streams = api.cachedCount();
    else if (typeof api.getStreams === 'function' && api._cache) streams = api.flatten ? api.flatten(api._cache).length : 0;
  } catch (_) {}
  const cfg = engine.cfg();
  res.json({ ok: true, uptime: Math.round(process.uptime()), streams, lifecycle: cfg });
});

// modern IPTV web viewer (standalone: also usable from any static host via CORS)
// pages, scripts and styles go out with versioned addresses; static has the rest
app.use(createAssets(path.join(__dirname, 'public')));
app.use(express.static(path.join(__dirname, 'public')));

// simple browser player: /watch?src=/hu/<id>/index.m3u8 (only our own proxy paths)
app.get('/watch', (req, res) => {
  const src = String(req.query.src || '');
  if (!/^\/(hu|ss|p)\/[A-Za-z0-9_%.\-\/]+\.m3u8$/.test(src)) return res.status(400).type('text/plain').send('bad src');
  const title = String(req.query.t || 'Live').replace(/[^\w .()\-]/g, '').slice(0, 80);
  res.type('html').send(`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{margin:0;background:#000;color:#ccc;font-family:sans-serif}video{width:100vw;height:100vh;background:#000}#m{position:fixed;top:8px;left:8px;font-size:13px;opacity:.7}</style>
<div id=m>${title}</div><video id=v controls autoplay playsinline></video>
<script src="https://cdn.jsdelivr.net/npm/hls.js@1"></script>
<script>const v=document.getElementById('v'),s=${JSON.stringify(src)};
if(window.Hls&&Hls.isSupported()){const h=new Hls({liveSyncDurationCount:6});h.loadSource(s);h.attachMedia(v);h.on(Hls.Events.ERROR,(e,d)=>{if(d.fatal){document.getElementById('m').textContent='${title}: stream error, reload or try another source';}});}
else if(v.canPlayType('application/vnd.apple.mpegurl'))v.src=s;
else document.getElementById('m').textContent='Browser cannot play HLS';</script>`);
});

// --- playlist & EPG engine endpoints (regenerated on every request) ---

// /playlist-247.m3u8?group=Turkey&group=Germany   (repeatable group filter)
// /playlist-events.m3u8?cat=Football              (repeatable category filter)
// /playlist.m3u8                                  (combined)
// Just after a start there is no last complete list to fall back on. IPTV apps keep
// their old playlist on an error but would store a short one, so ask them to come
// back, for a few minutes at most: a source that is really down must not block the rest.
const START_MS = 3 * 60 * 1000;
function tooEarly(res) {
  const missing = process.uptime() * 1000 < START_MS ? engine.missing() : [];
  if (!missing.length) return false;
  res.status(503).set('Retry-After', '30').type('text/plain').send('starting, still waiting for: ' + missing.join(', '));
  return true;
}

const M3U_ROUTES = { '/playlist.m3u8': 'all', '/playlist-247.m3u8': '247', '/playlist-events.m3u8': 'events' };
for (const [route, which] of Object.entries(M3U_ROUTES)) {
  app.get(route, async (req, res) => {
    try {
      const text = await engine.m3u(baseUrlOf(req), which, {
        groups: [].concat(req.query.group || []),
        cats: [].concat(req.query.cat || []),
      });
      if (tooEarly(res)) return;
      res.type('application/x-mpegurl').set('Cache-Control', 'no-cache').send(text);
    } catch (e) { res.status(502).type('text/plain').send('playlist error: ' + e.message); }
  });
}

app.get('/epg.xml', async (req, res) => {
  try {
    const xml = await engine.epg();
    if (tooEarly(res)) return;
    res.type('application/xml').set('Cache-Control', 'no-cache').send(xml);
  } catch (e) { res.status(502).type('text/plain').send('epg error: ' + e.message); }
});

// JSON feeds powering the web viewer (filters live client-side, sources are switchable)
app.get('/api/channels.json', async (req, res) => {
  res.json({ channels: await engine.channels(), sources: engine.sources(), now: Date.now() });
});
app.get('/api/events.json', async (req, res) => {
  res.json({ events: await engine.events(), now: Date.now(), cfg: engine.cfg() });
});

// why a stream just failed, for the web pages: {} when its source gave no reason
app.get('/api/why', (req, res) => {
  res.set('Cache-Control', 'no-store').json(why.get(req.query.src) || {});
});

// QR codes for the playlists dialog: /qr?u=<absolute url>
app.get('/qr', async (req, res) => {
  const u = String(req.query.u || `${baseUrlOf(req)}/playlist.m3u8`);
  if (!/^https?:\/\//.test(u)) return res.status(400).type('text/plain').send('bad url');
  try {
    res.type('image/png').set('Cache-Control', 'public, max-age=3600').send(await QRCode.toBuffer(u, { width: 260, margin: 1 }));
  } catch { res.status(500).end(); }
});

app.use(ss99.ssRouter());
app.use(huhu.huRouter());
huhu.warm().catch(e => console.warn('[server] huhu warmup failed: ' + e.message));
huhu.startChecks(); // hides channels that don't work (HUHU_CHECK=0: off)
app.use(createProxy({ resolvePlaylist, playlistGet: resolverMod && resolverMod.get, referer: resolverMod?.referer }));

// Stremio protocol (manifest/catalog/meta/stream) — catch-all, built per request host
app.use((req, res, next) => routerFor(baseUrlOf(req))(req, res, next));

// express 5 forwards rejected async handlers here; keep errors as plain JSON
app.use((err, req, res, _next) => {
  console.error('[server]', err?.message || err);
  if (!res.headersSent) res.status(500).type('text/plain').send('server error: ' + (err?.message || err));
});

const server = app.listen(PORT, () => console.log(`[server] listening on :${PORT}`));

function shutdown(sig) {
  console.log(`[server] ${sig}, shutting down`);
  engine.stopSweep();
  server.close(() => process.exit(0));
  server.closeAllConnections?.();
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

module.exports = { app, server };
