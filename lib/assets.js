'use strict';
// Serves the web pages with content-versioned script and style addresses
// (app.js?v=<hash>), so a cache in front of us can never pair a new page with
// an old script. Every quoted reference to a local .js/.css file is rewritten
// as it is served, imports inside scripts included: nothing to maintain.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const REF = /(["'(])((?:\.{0,2}\/)?[\w./-]+\.(?:js|css))(?=["')])/g;

function createAssets(dir) {
  // text of a file with its references versioned; a changed import therefore
  // changes the version of every file that uses it
  function render(rel, seen = []) {
    if (seen.includes(rel)) throw new Error('circular import: ' + [...seen, rel].join(' > '));
    const text = fs.readFileSync(path.join(dir, rel), 'utf8');
    return text.replace(REF, (all, open, ref) => {
      const target = path.posix.join(ref.startsWith('/') ? '.' : path.posix.dirname(rel), ref);
      if (target.startsWith('..') || !fs.existsSync(path.join(dir, target))) return all;
      return `${open}${ref}?v=${version(target, [...seen, rel])}`;
    });
  }
  const hash = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 12);
  const version = (rel, seen) => hash(render(rel, seen));

  const router = express.Router();
  const page = (file) => (_req, res) => res.set('Cache-Control', 'no-store').type('html').send(render(file));
  router.get(['/', '/index.html'], page('index.html'));
  router.get(['/wall', '/wall.html'], page('wall.html'));
  router.get(/\.(?:js|css)$/, (req, res, next) => {
    const rel = path.posix.normalize(req.path).slice(1);
    if (!fs.existsSync(path.join(dir, rel))) return next();
    const text = render(rel);
    // only the exact version may be kept; anything else must not be stored
    // under an address that belongs to other content
    const exact = req.query.v === hash(text);
    res.set('Cache-Control', exact ? 'public, max-age=31536000, immutable' : 'no-store');
    res.type(path.extname(rel)).send(text);
  });
  return router;
}

module.exports = { createAssets };
