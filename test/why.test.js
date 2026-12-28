'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const why = require('../lib/why');
const { createProxy } = require('../lib/proxy');
const { createHuhu, huRouter } = require('../lib/huhu');
const { ssRouter } = require('../lib/ss99');

const timeout = () => Object.assign(new Error('aborted'), { name: 'TimeoutError' });
const page = import('data:text/javascript,' + encodeURIComponent(fs.readFileSync(path.join(__dirname, '../public/why.js'), 'utf8')));

test('classify only names what is known', () => {
  const c = (e) => why.classify(e)?.reason;
  assert.equal(c({ status: 403 }), 'refused');
  assert.equal(c({ status: 404 }), 'notfound');
  assert.equal(c({ status: 502 }), 'error');
  assert.equal(c(timeout()), 'silent');
  assert.equal(c(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })), 'silent');
  assert.equal(c(new Error('no playlist from /fetch')), undefined);
});

test('a reason is forgotten when the stream plays and after two minutes', () => {
  let t = 0;
  const w = why.createWhy({ now: () => t });
  w.fail('/p/a/b', { status: 404 });
  assert.equal(w.get('/p/a%2Fb/master.m3u8').reason, 'notfound');
  t = 121000;
  assert.equal(w.get('/p/a%2Fb/master.m3u8'), null);
  w.fail('/hu/1', { status: 403 }); w.ok('/hu/1');
  assert.equal(w.get('/hu/1/index.m3u8'), null);
  w.fail('/hu/1', { status: 403 }); w.fail('/hu/1', new Error('?'));
  assert.equal(w.get('/hu/1/index.m3u8'), null, 'an unknown failure does not keep an older reason');
  assert.equal(w.get('%'), null);
});

test('every proxy records why its source failed', async () => {
  let answer;
  const upstream = async (u) => {
    if (String(u).includes('/resolve?')) return { ok: true, json: async () => ({ url: 'http://up.test/x.m3u8' }) };
    if (answer instanceof Error) throw answer;
    return { ok: false, status: answer, text: async () => '' };
  };
  const app = express()
    .use(createProxy({ resolvePlaylist: async () => 'http://up.test/m.m3u8', fetchImpl: upstream }))
    .use(huRouter(createHuhu({ fetchImpl: upstream }), upstream))
    .use(ssRouter({ resolve: async () => 'https://x.cdnlivetv.is/a.m3u8', forget() {} }, upstream));
  const srv = app.listen(0);
  try {
    const player = Buffer.from('https://x.cdnlivetv.is/p').toString('base64url');
    for (const src of ['/p/cup%2Fa-b/master.m3u8', '/hu/77/index.m3u8', `/ss/${player}/index.m3u8`]) {
      for (const [a, reason] of [[404, 'notfound'], [500, 'error'], [timeout(), 'silent']]) {
        answer = a;
        assert.equal((await fetch(`http://127.0.0.1:${srv.address().port}${src}`)).status, 502);
        assert.equal(why.get(src)?.reason, reason, src);
      }
    }
    answer = 403;
    await fetch(`http://127.0.0.1:${srv.address().port}/hu/77/index.m3u8`);
    assert.deepEqual(why.get('/hu/77/index.m3u8'), { reason: 'refused', status: 403 });
  } finally { srv.close(); }
});

test('text: start time in the viewer\'s time zone, otherwise the source\'s reason or nothing', async () => {
  const { whyText } = await page;
  const now = Date.parse('2026-12-28T20:00:00Z'), start = Date.parse('2026-12-29T01:30:00Z') / 1000;
  assert.match(whyText(start, null, now, 'America/New_York', 'en-US'), /^Not started yet\. It starts today at 8:30\sPM\.$/);
  assert.match(whyText(start, { reason: 'refused' }, now, 'Europe/Berlin', 'en-GB'), /^Not started yet\. It starts Tue,? 29 Dec at 0?2:30\.$/);
  assert.equal(whyText(start, { reason: 'refused' }, start * 1000 + 1), 'The source refused to play this stream.');
  assert.equal(whyText(0, { reason: 'silent' }), 'The source is not answering.');
  assert.equal(whyText(0, { reason: 'notfound' }), 'The source could not find this stream.');
  assert.equal(whyText(0, { reason: 'error', status: 502 }), 'The source answered with an error (502).');
  assert.equal(whyText(0, {}), '');
  assert.equal(whyText(0, null), '');
});
