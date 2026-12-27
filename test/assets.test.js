'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { createAssets } = require('../lib/assets');

const PUBLIC = path.join(__dirname, '../public');
async function serve(t, dir) {
  const server = express().use(createAssets(dir)).listen(0);
  await new Promise((r) => server.once('listening', r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  return async (p) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`);
    return { status: r.status, cache: r.headers.get('cache-control'), type: r.headers.get('content-type'), text: await r.text() };
  };
}
const refs = (text) => [...text.matchAll(/["'(](?:\.?\/)?([\w./-]+\.(?:js|css)(?:\?v=\w+)?)["')]/g)].map((m) => m[1])
  .filter((r) => fs.existsSync(path.join(PUBLIC, r.split('?')[0])));

test('assets: every local script and style is versioned on both pages, imports included', async (t) => {
  const get = await serve(t, PUBLIC);
  for (const [page, needs] of [['/', ['app.css', 'app.js', 'mobile.js']], ['/index.html', ['app.js']], ['/wall', ['app.css', 'wall.css', 'wall.js', 'mobile.js']], ['/wall.html', ['wall.js']]]) {
    const html = await get(page);
    assert.strictEqual(html.cache, 'no-store', page);
    assert.match(html.type, /text\/html/);
    const seen = new Set();
    const queue = refs(html.text);
    while (queue.length) {
      const ref = queue.pop();
      assert.match(ref, /\?v=\w{12}$/, `${page}: ${ref}`);
      if (seen.has(ref)) continue;
      seen.add(ref);
      const file = await get('/' + ref);
      assert.strictEqual(file.status, 200);
      assert.match(file.cache, /immutable/, ref);
      assert.match(file.type, ref.includes('.css') ? /text\/css/ : /javascript/);
      queue.push(...refs(file.text));
    }
    for (const n of needs) assert.ok([...seen].some((r) => r.startsWith(n + '?')), `${page} loads ${n}`);
  }
});

test('assets: changing an imported file changes the address of everything that uses it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assets-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  fs.writeFileSync(path.join(dir, 'index.html'), '<script src="a.js"></script><script src="https://cdn.example/a.js"></script>');
  fs.writeFileSync(path.join(dir, 'a.js'), "import './b.js';");
  fs.writeFileSync(path.join(dir, 'b.js'), '1');
  const get = await serve(t, dir);
  const before = await get('/');
  assert.match(before.text, /src="https:\/\/cdn\.example\/a\.js"/); // not ours, untouched
  const old = before.text.match(/a\.js\?v=\w+/)[0];
  fs.writeFileSync(path.join(dir, 'b.js'), '2');
  assert.notStrictEqual((await get('/')).text.match(/a\.js\?v=\w+/)[0], old);
  // an outdated or missing version gets the current file, but nobody may keep it
  assert.strictEqual((await get('/' + old)).cache, 'no-store');
  assert.strictEqual((await get('/a.js')).cache, 'no-store');
});
