'use strict';
// Regression test: transient /ss/ origin failures must not hard-fail the
// playlist route — the viewer's recovery from a 502 is a full stop/restart.
// The router should retry, then bridge with the last good playlist.

const test = require('node:test');
const assert = require('node:assert');
const { ssRouter } = require('../lib/ss99');

const b = (s) => Buffer.from(s).toString('base64url');
const PLAYER = 'https://cdnlivetv.tv/api/v1/channels/player/?name=ESPN';
const M3U8 = 'https://cdnlivetv.tv/secure/x/playlist.m3u8?token=t';
const good = (n) => `#EXTM3U\n#EXT-X-TARGETDURATION:12\n#EXT-X-MEDIA-SEQUENCE:${n}\n#EXTINF:10,\nseg${n}.ts\n`;
  const html = `<html><script>var a='${b('https://')}';var c='${b('//cdnlivetv.tv/secure/x/playlist.m3u8')}';var d='';var u=DMB(a)+DMB(c)+DMB(d);</script></html>`;

  // fake upstream: player pages resolve fine; the playlist endpoint's behaviour
  // is toggled per test
const state = { fail: false, text: good(100) };
const fakeFetch = async (u) => {
  if (u === PLAYER) return { ok: true, text: async () => html, arrayBuffer: async () => new ArrayBuffer(0) };
  if (u === M3U8 || u.startsWith('https://cdnlivetv.tv/seg')) {
    if (state.fail) throw new Error('connection reset');
    if (/seg\d+\.ts$/.test(u)) return { ok: true, arrayBuffer: async () => new ArrayBuffer(8), headers: { get: () => 'video/mp2t' } };
    return { ok: true, text: async () => state.text };
  }
  throw new Error('unexpected ' + u);
};
const fakeSs = { resolve: async () => M3U8, forget: () => {} };

function withServer(fn) {
  const express = require('express');
  const app = express();
  app.use(ssRouter(fakeSs, fakeFetch));
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  })
    .then((server) => fn(`http://127.0.0.1:${server.address().port}`).finally(() => {
      server.close();
      server.closeAllConnections?.();
    }));
}

test('stale playlist bridges upstream failures', () => withServer(async (base) => {
  const p = `/ss/${b(PLAYER)}/index.m3u8`;
  state.fail = false;
  state.text = good(100);
  // initial poll: resolve + serve, caches last-good with MEDIA-SEQUENCE 100
  const r1 = await fetch(base + p);
  assert.equal(r1.status, 200);
  assert.match(await r1.text(), /MEDIA-SEQUENCE:100/);
  // upstream now hard-fails on every playlist fetch — stale copy must bridge
  state.fail = true;
  const r2 = await fetch(base + p);
  assert.equal(r2.status, 200, 'stale playlist should bridge the outage');
  assert.match(await r2.text(), /MEDIA-SEQUENCE:100/);
}));

test('no last-good playlist -> upstream failure stays a 502', () => withServer(async (base) => {
  state.fail = true; // playlist endpoint fails from the very first request
  const r = await fetch(`/ss/${b(PLAYER)}/index.m3u8`.replace('/ss/', base + '/ss/'));
  assert.equal(r.status, 502);
}));

test('playlist recovers once upstream is back', () => withServer(async (base) => {
  const p = `/ss/${b(PLAYER)}/index.m3u8`;
  state.fail = false;
  state.text = good(200);
  assert.equal((await fetch(base + p)).status, 200);
  state.fail = true;
  assert.match(await (await fetch(base + p)).text(), /MEDIA-SEQUENCE:200/); // stale
  state.fail = false;
  state.text = good(201);
  assert.match(await (await fetch(base + p)).text(), /MEDIA-SEQUENCE:201/); // live again
}));

// the origin's nastiest failure mode: HTTP 200 with an empty body. It must be
// treated as a failure (retry + stale bridge), never cached or served.
test('200-with-empty-body is rejected and bridged by the stale copy', () => withServer(async (base) => {
  const p = `/ss/${b(PLAYER)}/index.m3u8`;
  state.fail = false;
  state.text = good(300);
  assert.match(await (await fetch(base + p)).text(), /MEDIA-SEQUENCE:300/);
  state.fail = false; // endpoint "responds", but with garbage
  state.text = '';
  const r = await fetch(base + p);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /MEDIA-SEQUENCE:300/, 'empty body must not displace the stale copy');
  // and the garbage must never be cached as last-good
  state.text = good(301);
  assert.match(await (await fetch(base + p)).text(), /MEDIA-SEQUENCE:301/);
}));

// hls.js's merge check fatals ("media sequence mismatch") when a sequence
// number maps to a different segment url on the next poll. The origin
// re-signs whole windows, so the proxy must keep the first url it served
// per sequence and keep rewriting with it.
test('re-signed windows keep sequence-stable segment urls', () => withServer(async (base) => {
  const p = `/ss/${b(PLAYER)}/index.m3u8`;
  const m3u = (seq0, sign) => {
    const segs = Array.from({ length: 6 }, (_, i) => `#EXTINF:10.009678,\nhttps://cdnlivetv.tv/seg/${sign}-${seq0 + i}.ts`).join('\n');
    return `#EXTM3U\n#EXT-X-TARGETDURATION:12\n#EXT-X-MEDIA-SEQUENCE:${seq0}\n${segs}\n`;
  };
  const urls = (t) => [...t.matchAll(/\/s\/([A-Za-z0-9_-]+)\.ts/g)]
    .map((m) => Buffer.from(m[1], 'base64url').toString('utf8'));
  state.fail = false;
  state.text = m3u(400, 'AAA');
  const t1 = await (await fetch(base + p)).text();
  state.text = m3u(401, 'BBB'); // window slides by one AND every url is re-signed
  const t2 = await (await fetch(base + p)).text();
  const u1 = urls(t1);
  const u2 = urls(t2);
  assert.equal(u1.length, 6);
  assert.equal(u2.length, 6);
  // the overlapping sequences (401-405) must keep the AAA urls
  for (let i = 0; i < 5; i++) assert.equal(u2[i], u1[i + 1], `seq ${401 + i} must keep its original url`);
  // only the genuinely new sequence (406) carries the re-signed url
  assert.match(u2[5], /BBB-406/);
}));
