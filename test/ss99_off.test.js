'use strict';
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const ss99 = require('../lib/ss99');
const { createEngine } = require('../lib/engine');

function withEnv(t, value) {
  const before = process.env.ENABLE_SS99;
  const set = (v) => { if (v === undefined) delete process.env.ENABLE_SS99; else process.env.ENABLE_SS99 = v; };
  t.after(() => { set(before); delete require.cache[require.resolve('../lib/addon')]; });
  set(value);
  delete require.cache[require.resolve('../lib/addon')];
  return require('../lib/addon');
}
let asks = 0; // counted, since callers swallow errors
const never = { channels: async () => { asks++; return []; }, events: async () => { asks++; return []; } };
const api = { getStreams: async () => [], flatten: async () => [{ uri_name: 'a', name: 'PPV A', always_live: 1 }] };
const hu = { groups: async () => [] };

test('ENABLE_SS99: on by default, off only with 0', () => {
  assert.strictEqual(ss99.enabled({}), true);
  assert.strictEqual(ss99.enabled({ ENABLE_SS99: '1' }), true);
  assert.strictEqual(ss99.enabled({ ENABLE_SS99: '0' }), false);
});

test('ENABLE_SS99=0: Stremio catalogs are gone and old ids make no requests', async (t) => {
  const on = withEnv(t, undefined);
  assert.ok(on.manifest.catalogs.some((c) => c.id === 'ss99-channels'));
  const off = withEnv(t, '0');
  assert.ok(!JSON.stringify(off.manifest).match(/ss99|streamsports/i));
  assert.ok(off.manifest.catalogs.some((c) => c.id === 'ppv-live') && off.manifest.catalogs.some((c) => c.id === 'huhu-live'));
  const i = off.buildAddon({ api, hu, ss: never, baseUrl: 'http://x', resolvePlaylist: async () => '' }).getInterface();
  assert.deepStrictEqual((await i.get('catalog', 'tv', 'ss99-events', {})).metas, []);
  assert.deepStrictEqual((await i.get('catalog', 'tv', 'ss99-channels', {})).metas, []);
  assert.deepStrictEqual((await i.get('stream', 'tv', 'ss99:ev:1')).streams, []);
  for (const id of ['ss99:ev:1', 'ss99:ch:QQ']) assert.ok(!(await i.get('meta', 'tv', id))?.meta);
  assert.strictEqual(asks, 0);
});

test('engine without StreamSports99: channels, events, playlists and guide leave it out', async () => {
  const cfg = { preStartMin: 15, postEndMin: 30, retentionHours: 24 };
  const off = createEngine({ api, hu, ss: null, cfg });
  assert.deepStrictEqual(off.sources(), ['ppv', 'huhu']);
  assert.deepStrictEqual((await off.channels()).map((c) => c.id), ['ppv:a']);
  assert.deepStrictEqual(await off.events(), []);
  assert.doesNotMatch(await off.m3u('http://x', 'all') + await off.epg(), /ss99|\/ss\//);
  assert.deepStrictEqual(createEngine({ api, hu, ss: never, cfg }).sources(), ['ppv', 'ss99', 'huhu']);
});

test('ENABLE_SS99=0: saved /ss/ links get a 404 without touching the origin', async (t) => {
  withEnv(t, '0');
  let asked = 0;
  const server = express().use(ss99.ssRouter(never, async () => { asked++; throw new Error('no'); })).listen(0);
  await new Promise((r) => server.once('listening', r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const id = Buffer.from('https://cdnlivetv.tv/p/1').toString('base64url');
  for (const p of ['index.m3u8', `v/${id}.m3u8`, `s/${id}.ts`]) {
    assert.strictEqual((await fetch(`http://127.0.0.1:${server.address().port}/ss/${id}/${p}`)).status, 404);
  }
  assert.strictEqual(asked, 0);
});
