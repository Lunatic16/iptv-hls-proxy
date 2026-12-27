'use strict';
const test = require('node:test');
const assert = require('node:assert');
const api = require('../lib/api');
const { embedHost, referer } = require('../lib/resolve');

test('embed host comes from the catalogue, with a fallback', async (t) => {
  const flatten = t.mock.method(api, 'flatten', async () => { throw new Error('api down'); });
  assert.strictEqual(await embedHost(), 'https://streamer.st');
  assert.strictEqual(referer(), 'https://streamer.st/');

  flatten.mock.mockImplementation(async () => [{ iframe: '' }, { iframe: 'https://new.example/embed/a/b' }]);
  assert.strictEqual(await embedHost(), 'https://new.example');
  assert.strictEqual(referer(), 'https://new.example/');

  flatten.mock.mockImplementation(async () => { throw new Error('api down'); }); // keeps the last known host
  assert.strictEqual(await embedHost(), 'https://new.example');
});
