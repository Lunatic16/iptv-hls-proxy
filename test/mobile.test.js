'use strict';
const test = require('node:test');
const assert = require('node:assert');
const read = (f) => require('node:fs').readFileSync(require('node:path').join(__dirname, '../public', f), 'utf8');
// public/ is browser ESM inside a CommonJS package, so import it by content
const load = () => import('data:text/javascript,' + encodeURIComponent(read('mobile.js')));

test('mobile: long lists are drawn in batches, desktop draws everything', async () => {
  const { rowsToShow, BATCH } = await load();
  assert.strictEqual(rowsToShow({ key: null, n: 0 }, 'a', false).n, Infinity);
  assert.strictEqual(rowsToShow({ key: null, n: 0 }, 'a', true).n, BATCH);
  assert.strictEqual(rowsToShow({ key: 'a', n: 300 }, 'a', true).n, 300); // refresh keeps the scrolled rows
  assert.strictEqual(rowsToShow({ key: 'a', n: 300 }, 'b', true).n, BATCH);
  assert.strictEqual(rowsToShow({ key: 'a', n: Infinity }, 'a', true).n, BATCH); // window was resized
});
test('mobile: scripts and stylesheets agree on what a small screen is', async () => {
  const { MOBILE } = await load();
  for (const f of ['app.css', 'wall.css']) assert.ok(read(f).includes(`@media ${MOBILE} {`), f);
});
