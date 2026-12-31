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

// a stand-in for the iPhone's <video>; refuse = how many play() calls fail
async function fakeVideo(t, { refuse = 0, controls = true } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1e6 });
  const { trackPauses } = await load();
  const v = Object.assign(new EventTarget(), { controls, paused: false, ended: false, readyState: 4, plays: 0, byUser: false });
  v.play = async () => {
    v.plays++;
    if (refuse-- > 0) throw new Error('NotAllowedError');
    v.paused = false; v.dispatchEvent(new Event('play'));
  };
  v.pause = () => { v.paused = true; v.dispatchEvent(new Event('pause')); };
  v.closeFs = () => v.dispatchEvent(new Event('webkitendfullscreen'));
  v.wait = async (ms) => { await new Promise(setImmediate); t.mock.timers.tick(ms); await new Promise(setImmediate); };
  trackPauses(v, () => v.byUser, (on) => { v.byUser = on; }, { hidden: false });
  return v;
}
test('full screen closed while playing: goes on when iOS pauses just before the event', async (t) => {
  const v = await fakeVideo(t);
  v.pause(); await v.wait(400); v.closeFs(); await v.wait(0);
  assert.deepStrictEqual([v.paused, v.byUser], [false, false]);
});
test('full screen closed while playing: goes on when iOS pauses just after the event', async (t) => {
  const v = await fakeVideo(t);
  v.closeFs(); await v.wait(400); v.pause(); await v.wait(0);
  assert.deepStrictEqual([v.paused, v.byUser], [false, false]);
  await v.wait(2000); v.pause(); await v.wait(2000); // a later pause is the viewer's again
  assert.deepStrictEqual([v.paused, v.byUser], [true, true]);
});
test('full screen closed while paused by the viewer: stays paused', async (t) => {
  const v = await fakeVideo(t);
  v.pause(); await v.wait(1500); v.closeFs(); await v.wait(2000);
  assert.deepStrictEqual([v.paused, v.byUser, v.plays], [true, true, 0]);
});
test('full screen closed: a refused play() is tried once more, not for ever', async (t) => {
  const v = await fakeVideo(t, { refuse: 1 });
  v.pause(); v.closeFs(); await v.wait(0);
  assert.strictEqual(v.paused, true);
  await v.wait(300);
  assert.deepStrictEqual([v.paused, v.plays], [false, 2]);
});
test('full screen closed: gives up after the second refusal', async (t) => {
  const v = await fakeVideo(t, { refuse: 9 });
  v.pause(); v.closeFs(); await v.wait(300); await v.wait(5000);
  assert.deepStrictEqual([v.paused, v.plays], [true, 2]);
});
test('full screen closed: desktop controls are left alone', async (t) => {
  const v = await fakeVideo(t, { controls: false });
  v.pause(); v.closeFs(); await v.wait(2000);
  assert.deepStrictEqual([v.paused, v.byUser, v.plays], [true, false, 0]);
});

// a stand-in for the iPhone's <video>, after hls.js attached (it adds the first <source>)
function airVideo({ controls = true, sources = 1, webkit = true } = {}) {
  const v = Object.assign(new EventTarget(), { controls, disableRemotePlayback: true, kids: Array(sources).fill({}) });
  if (webkit) v.webkitCurrentPlaybackTargetIsWireless = false;
  v.ownerDocument = { createElement: () => ({}) };
  v.querySelector = () => v.kids[0] || null;
  v.appendChild = (k) => v.kids.push(k);
  v.wireless = (on) => { v.webkitCurrentPlaybackTargetIsWireless = on; v.dispatchEvent(new Event('webkitcurrentplaybacktargetiswirelesschanged')); };
  return v;
}
test('airplay: the iPhone gets the plain playlist as a second source', async () => {
  const { offerAirplay } = await load();
  const v = airVideo();
  offerAirplay(v, '/hu/1/index.m3u8');
  assert.strictEqual(v.disableRemotePlayback, false);
  assert.deepStrictEqual(v.kids[1], { type: 'application/vnd.apple.mpegurl', src: '/hu/1/index.m3u8' });
});
test('airplay: desktop, Android and plain playback are left alone', async () => {
  const { offerAirplay } = await load();
  for (const o of [{ controls: false }, { webkit: false }, { sources: 0 }]) {
    const v = airVideo(o);
    offerAirplay(v, '/x.m3u8');
    assert.strictEqual(v.disableRemotePlayback, true);
    assert.strictEqual(v.kids.length, o.sources ?? 1);
  }
});
test('airplay: playback returns to the phone once, not on a short drop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { watchAirplay, AIRPLAY_END_MS } = await load();
  const v = airVideo();
  let ends = 0;
  watchAirplay(v, () => ends++);
  v.wireless(false); t.mock.timers.tick(AIRPLAY_END_MS);
  assert.strictEqual(ends, 0); // was never on the TV
  v.wireless(true); v.wireless(false); t.mock.timers.tick(AIRPLAY_END_MS - 1); v.wireless(true); t.mock.timers.tick(AIRPLAY_END_MS);
  assert.strictEqual(ends, 0);
  v.wireless(false); t.mock.timers.tick(AIRPLAY_END_MS);
  assert.strictEqual(ends, 1);
});
