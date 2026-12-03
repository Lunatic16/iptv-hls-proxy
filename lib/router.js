'use strict';
// Hand-written Stremio protocol router (replaces stremio-addon-sdk's getRouter,
// which dragged in vulnerable transitive deps: path-to-regexp ReDoS, inquirer->tmp).
//
// Implements exactly what the addon needs:
//   GET /manifest.json
//   GET /catalog/:type/:id.json            GET /catalog/:type/:id/:extras.json
//   GET /meta/:type/:id.json
//   GET /stream/:type/:id.json
// Extras ride in the path per the Stremio convention ("/catalog/tv/id/search=x&skip=100.json"),
// NOT in the query string — external clients (and the SDK we replaced) ignore query params.

const express = require('express');

// "search=Arsenal&genre=Football&skip=100" -> { search: 'Arsenal', genre: 'Football', skip: '100' }
function parseExtras(seg) {
  const extra = {};
  if (!seg) return extra;
  for (const part of seg.split('&')) {
    if (!part) continue;
    const i = part.indexOf('=');
    try {
      if (i < 0) extra[decodeURIComponent(part)] = '';
      else extra[decodeURIComponent(part.slice(0, i))] = decodeURIComponent(part.slice(i + 1));
    } catch { /* malformed percent-encoding: skip this pair */ }
  }
  return extra;
}

function stremioRouter(iface) {
  const router = express.Router();

  router.get('/manifest.json', (req, res) => res.json(iface.manifest));

  const handle = (kind) => async (req, res) => {
    // regex route -> positional captures: [type, "id" or "id/extras"]
    const full = req.params[1] ?? req.params[0] ?? '';
    const slash = full.indexOf('/');
    const rawId = slash < 0 ? full : full.slice(0, slash);
    const extra = slash < 0 ? {} : parseExtras(full.slice(slash + 1));
    let id = rawId;
    try { id = decodeURIComponent(rawId); } catch { /* keep raw */ }
    try {
      const out = await iface.get(kind, req.params.type ?? req.params[0], id, extra);
      if (!out) return res.status(404).json({ err: 'not found' });
      res.json(out);
    } catch (e) {
      res.status(500).json({ err: String((e && e.message) || e) });
    }
  };

  // capture: [type, id+extras]; lazy id so ids/extras containing dots survive the .json suffix
  router.get(/^\/catalog\/([^/]+)\/(.+?)\.json$/, handle('catalog'));
  router.get(/^\/meta\/([^/]+)\/(.+?)\.json$/, handle('meta'));
  router.get(/^\/stream\/([^/]+)\/(.+?)\.json$/, handle('stream'));

  return router;
}

module.exports = { stremioRouter, parseExtras };
