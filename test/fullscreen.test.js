'use strict';
const test = require('node:test');
const assert = require('node:assert');

// public/ is browser ESM inside a CommonJS package, so import it by content
const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../public/fs.js'), 'utf8');
const load = () => import('data:text/javascript,' + encodeURIComponent(src));
const run = async ({ el = {}, video = {}, doc = {} }) => {
  const { toggleFullscreen } = await load();
  const calls = [];
  const wrap = (o, k) => { const f = o[k]; if (f) o[k] = () => { calls.push(k); return f(); }; };
  wrap(el, 'requestFullscreen'); wrap(video, 'webkitEnterFullscreen'); wrap(doc, 'exitFullscreen');
  await toggleFullscreen(el, video, (m) => calls.push('fail: ' + m), doc);
  return calls;
};
const ok = async () => {};
const no = async () => { throw new Error('denied'); };

test('fullscreen: element fullscreen wins where it exists (desktop, Android, desktop Safari)', async () => {
  assert.deepStrictEqual(await run({ el: { requestFullscreen: ok }, video: { readyState: 4, webkitEnterFullscreen() {} } }), ['requestFullscreen']);
});
test('fullscreen: exits when already fullscreen', async () => {
  assert.deepStrictEqual(await run({ el: { requestFullscreen: ok }, doc: { fullscreenElement: {}, exitFullscreen: ok } }), ['exitFullscreen']);
});
test('fullscreen: iPhone falls back to the native video player', async () => {
  const video = () => ({ readyState: 1, webkitEnterFullscreen() {} });
  assert.deepStrictEqual(await run({ video: video() }), ['webkitEnterFullscreen']);
  assert.deepStrictEqual(await run({ el: { requestFullscreen: no }, video: video() }), ['requestFullscreen', 'webkitEnterFullscreen']);
});
test('fullscreen: says why when it cannot open', async () => {
  assert.match((await run({ video: { readyState: 0, webkitEnterFullscreen() {} } }))[0], /Start a channel first/);
  assert.match((await run({}))[0], /not available/);
  assert.match((await run({ el: { requestFullscreen: no } }))[1], /not available/);
});
test('fullscreen: the player has its own button on the video, wired like the control bar one', () => {
  const read = (f) => require('node:fs').readFileSync(require('node:path').join(__dirname, '../public', f), 'utf8');
  assert.match(read('index.html'), /id="videoWrap"[\s\S]*id="fsTap"[\s\S]*id="controls"/);
  assert.match(read('app.js'), /els\.fsTap\.onclick = toggleFs;/);
});
test('pause: buffering restarts a stalled video, never one the viewer paused', async () => {
  const { shouldResume } = await load();
  assert.strictEqual(shouldResume({ paused: true }, false), true);
  assert.strictEqual(shouldResume({ paused: true }, true), false);
  assert.strictEqual(shouldResume({ paused: false }, false), false);
  assert.strictEqual(shouldResume({ paused: true, webkitDisplayingFullscreen: true }, false), false);
});
