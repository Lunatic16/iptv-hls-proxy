'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createKeep } = require('../lib/keep');
const { createApi } = require('../lib/api');
const { createHuhu } = require('../lib/huhu');
const { createSs99 } = require('../lib/ss99');
const { createEngine } = require('../lib/engine');
const { buildAddon } = require('../lib/addon');

const MIN = 60 * 1000;
const list = (n) => Array.from({ length: n }, (_, i) => i);
function mk(opts = {}) {
  const s = { t: 1e12, answer: list(100), loads: 0 };
  s.keep = createKeep({
    name: 'x', ttlMs: MIN, waitMs: 20, coldWaitMs: 40, now: () => s.t, warn: () => {}, ...opts,
    load: async () => { s.loads++; if (s.answer === 'hang') return new Promise(() => {}); if (s.answer instanceof Error) throw s.answer; return s.answer; },
  });
  s.after = async (ms, answer) => { s.t += ms; s.answer = answer; return (await s.keep.get()).length; };
  return s;
}

test('a failing, empty or much shorter answer keeps the last complete list', async () => {
  for (const bad of [new Error('down'), [], list(30), 'hang']) {
    const s = mk();
    assert.equal((await s.keep.get()).length, 100);
    assert.equal(await s.after(2 * MIN, bad), 100, String(bad).slice(0, 20));
  }
  const s = mk();
  await s.keep.get();
  await s.after(2 * MIN, []);
  assert.equal(await s.after(2 * MIN, list(98)), 98, 'and moves on once the source is back');
});

test('real removals: small ones at once, a big one when it lasts', async () => {
  const s = mk();
  await s.keep.get();
  assert.equal(await s.after(2 * MIN, list(60)), 60);
  assert.equal(await s.after(2 * MIN, list(10)), 60);
  assert.equal(await s.after(20 * MIN, list(10)), 60);
  assert.equal(await s.after(11 * MIN, list(10)), 10);
  const few = mk({});
  few.answer = list(8);
  await few.keep.get();
  assert.equal(await few.after(2 * MIN, list(2)), 2, 'short lists may shrink freely');
});

test('age limit: after six hours without a complete answer the list is dropped', async () => {
  const s = mk();
  await s.keep.get();
  assert.equal(await s.after(5 * 60 * MIN, new Error('down')), 100);
  await assert.rejects(s.after(2 * 60 * MIN, new Error('down')), /down/);
  await assert.rejects(s.after(MIN, 'hang'), /no answer yet/);
});

test('a start without a saved list: not ready until a real list came', async () => {
  const s = mk();
  s.answer = 'hang';
  await assert.rejects(s.keep.get(), /no answer yet/);
  assert.equal(s.keep.ready(), false);
  const e = mk();
  assert.equal(await e.after(0, []), 0);
  assert.equal(e.keep.ready(), false, 'an empty first answer is not kept');
  assert.equal(await e.after(0, list(5)), 5);
  assert.equal(e.keep.ready(), true);
});

// the real clients behind playlist, guide, viewer and Stremio
test('every output stays complete while the sources fail, stall or shrink', async (t) => {
  let mode = 'ok', clock = Date.parse('2026-12-28T12:00:00Z');
  const cut = (l) => (mode === 'short' ? l.slice(0, 3) : l);
  const realFetch = global.fetch, realWarn = console.warn;
  console.warn = () => {};
  t.after(() => { global.fetch = realFetch; console.warn = realWarn; });
  const fake = async (u, o) => {
    if (mode === 'down') throw new TypeError('fetch failed');
    if (mode === 'hang') return new Promise((_, no) => { const h = setTimeout(() => {}, 5000); o.signal.addEventListener('abort', () => { clearTimeout(h); no(o.signal.reason); }); t.after(() => clearTimeout(h)); });
    u = String(u);
    const j = (d) => ({ ok: true, json: async () => d });
    if (u.includes('/ping')) return j({ domains: ['a.test'] });
    if (u.includes('/streams')) return j({ streams: [{ category: 'x', streams: cut(list(30)).map((i) => ({ uri_name: 'p' + i, name: 'PPV' + i, always_live: 1 })) }] });
    if (u.includes('/channels.json')) return j({ items: cut(list(40)).map((i) => ({ id: 'h' + i, name: `HU${i} (1)`, tags: ['Turkey'] })) });
    if (u.includes('/channels/')) return j({ channels: cut(list(30)).map((i) => ({ name: 'SS' + i, url: 'https://x.cdnlivetv.is/' + i, status: 'online' })) });
    return j({ 'cdn-live-tv': {} });
  };
  global.fetch = fake; // api.js uses the global one
  const now = () => clock;
  const api = createApi({ now, timeoutMs: 100, retryDelayMs: 1, keep: { waitMs: 30 } });
  const hu = createHuhu({ fetchImpl: fake, now, checks: false });
  const ss = createSs99({ fetchImpl: fake, now });
  const engine = createEngine({ api, hu, ss, now: () => clock / 1000 });
  assert.deepEqual(engine.missing(), ['ppv', 'huhu', 'ss99']);
  const addon = buildAddon({ api, hu, ss, resolvePlaylist: async () => '', baseUrl: 'http://x', now: () => clock / 1000 }).getInterface();
  const count = async () => [
    (await engine.m3u('http://x')).split('#EXTINF').length - 1,
    (await engine.epg()).split('<channel ').length - 1,
    (await engine.channels()).length,
    (await addon.get('catalog', 'tv', 'huhu-live', {})).metas.length,
  ];
  const full = await count();
  assert.deepEqual(full, [100, 100, 100, 40]);
  assert.deepEqual(engine.missing(), []);
  for (mode of ['down', 'short', 'ok', 'hang']) {
    clock += 6 * MIN;
    await count(); // huhu refreshes behind the first request
    assert.deepEqual(await count(), full, mode);
  }
});
