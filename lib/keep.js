'use strict';
// Keeps the last complete list of a source, so a slow, failing or half-answering
// source never makes playlists wait or shrink. One instance per list.
const HOUR = 60 * 60 * 1000;

function createKeep({
  name, load, count = (l) => l.length, ttlMs,
  waitMs = 3000, // how long a request waits for a refresh when there is a list to fall back on
  coldWaitMs = 12000, // same without one (just after a start)
  maxAgeMs = 6 * HOUR, // an older list is dropped rather than served
  settleMs = 30 * 60 * 1000, // a much shorter list that lasts this long is real
  retryMs = 15000, // pause after a failure
  now = Date.now, warn = console.warn,
}) {
  let good = null; // { data, n, at }: last complete list
  let next = 0; // when to refresh again
  let shortSince = null;
  let flight = null, flightAt = 0;
  const usable = () => !!good && now() - good.at <= maxAgeMs;

  function accept(data) {
    const n = count(data), t = now();
    if (!good && !n) return data; // nothing yet: not worth keeping, ask again next time
    const short = usable() && (n === 0 || (good.n >= 20 && n < good.n / 2));
    if (short) {
      if (shortSince === null) { shortSince = t; warn(`${name}: got ${n} instead of ${good.n}, keeping the last complete list`); }
      if (t - shortSince < settleMs) { next = t + Math.min(ttlMs, 60000); return good.data; }
    }
    shortSince = null;
    good = { data, n, at: t };
    next = t + ttlMs;
    return data;
  }

  function refresh() {
    if (flight) return flight;
    flightAt = Date.now();
    flight = Promise.resolve().then(load).then(accept).catch((e) => {
      if (!usable()) throw e;
      warn(`${name}: refresh failed, keeping the last complete list: ${e.message}`);
      next = now() + Math.min(ttlMs, retryMs);
      return good.data;
    }).finally(() => { flight = null; });
    flight.catch(() => {}); // it may outlive the request that waited for it
    return flight;
  }

  async function get() {
    if (usable() && now() < next) return good.data;
    const p = refresh();
    const left = Math.max(0, (usable() ? waitMs : coldWaitMs) - (Date.now() - flightAt));
    if (usable() && !left) return good.data;
    let timer;
    const late = new Promise((ok, no) => {
      timer = setTimeout(() => (usable() ? ok(good.data) : no(new Error(name + ': no answer yet'))), left);
    });
    return Promise.race([p, late]).finally(() => clearTimeout(timer));
  }

  return { get, refresh, ready: () => !!good, peek: () => good?.data, reset() { good = null; next = 0; shortSince = null; } };
}

module.exports = { createKeep };
