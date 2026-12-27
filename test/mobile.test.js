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
test('pause: buffering restarts a stalled video, never one the viewer paused', async () => {
  const { shouldResume, isUserPause } = await load();
  assert.strictEqual(shouldResume({ paused: true }, false), true);
  assert.strictEqual(shouldResume({ paused: true }, true), false);
  assert.strictEqual(shouldResume({ paused: false }, false), false);
  assert.strictEqual(isUserPause({ ended: false, readyState: 4 }, false), true);
  assert.strictEqual(isUserPause({ ended: false, readyState: 4 }, true), false); // page in the background
  assert.strictEqual(isUserPause({ ended: true, readyState: 4 }, false), false);
  assert.strictEqual(isUserPause({ ended: false, readyState: 0 }, false), false); // switching source
});
test('mobile: native controls are chosen by touch in scripts and stylesheets', async () => {
  const { TOUCH } = await load();
  for (const f of ['app.css', 'wall.css']) assert.ok(read(f).includes(`@media ${TOUCH} {`), f);
  for (const f of ['app.js', 'wall.js']) assert.match(read(f), /matchMedia\(TOUCH\)/, f);
});
test('mobile: lineup refresh is rarer on phones and stops in the background', async () => {
  const { refreshDue, MOBILE_REFRESH_MS } = await load();
  assert.strictEqual(refreshDue({ mobile: false, hidden: true, age: 0 }), true); // desktop: every tick, as before
  assert.strictEqual(refreshDue({ mobile: true, hidden: false, age: 45000 }), false);
  assert.strictEqual(refreshDue({ mobile: true, hidden: false, age: MOBILE_REFRESH_MS }), true);
  assert.strictEqual(refreshDue({ mobile: true, hidden: true, age: MOBILE_REFRESH_MS * 2 }), false);
});
