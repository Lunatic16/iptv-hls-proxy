'use strict';
// Playlist & EPG engine: assembles 24/7 channels and events from every source,
// computes event lifecycle at request time (never stored), and renders M3U / XMLTV.
//
// Event lifecycle: upcoming -> live (from start - preStartMinutes to end + postEndGraceMinutes)
// -> ended. Ended events are remembered only for the EPG (so guide history survives) and are
// pruned by a background sweep after retentionHours.

const { renderM3u, filterBy } = require('./m3u');
const { renderEpg } = require('./epg');

const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64url');
const num = (v, def) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : def);

function defaultCfg(env = process.env) {
  return {
    preStartMin: num(env.PRE_START_MINUTES, 15),
    postEndMin: num(env.POST_END_GRACE_MINUTES, 30),
    retentionHours: num(env.RETENTION_HOURS, 24),
  };
}

// Lifecycle of a timed event, computed at request time (times in seconds).
// Events without an end time are live from `start` until manually removed upstream.
function lifecycle(start, end, nowSec, cfg) {
  const from = (Number(start) || 0) - cfg.preStartMin * 60;
  if (nowSec < from) return 'upcoming';
  const until = end ? end + cfg.postEndMin * 60 : Infinity;
  return nowSec <= until ? 'live' : 'ended';
}

function createEngine({ api, hu, ss, now = () => Date.now() / 1000, cfg = defaultCfg(), ssLeadSec = 7 * 24 * 3600 } = {}) {
  // ended-event registry (id -> { ev, endAt }): EPG history + pruning bookkeeping only
  const ended = new Map();

  const safe = (fn) => fn().catch(() => null);
  const ppvStreams = async () => (await safe(() => api.flatten())) || [];
  const huGroups = async () => (await safe(() => hu.groups())) || [];
  // no ss: the source is switched off (ENABLE_SS99=0)
  const ssChannels = async () => (ss && await safe(() => ss.channels())) || [];
  const ssEvents = async () => (ss && await safe(() => ss.events())) || [];
  const sources = () => ['ppv', ...(ss ? ['ss99'] : []), 'huhu']; // what the web pages offer

  // sources that never delivered a list since the start: a playlist made now would be short
  const missing = () => Object.entries({ ppv: api, huhu: hu, ...(ss ? { ss99: ss } : {}) })
    .filter(([, m]) => m.ready && !m.ready()).map(([k]) => k);

  function ppvSources(s) {
    const feeds = [{ label: s.source_tag || s.tag || s.name || 'Main', uri: s.uri_name }];
    for (const sub of s.substreams || []) {
      if (!sub?.uri_name || sub.uri_name === s.uri_name) continue;
      feeds.push({ label: sub.source_tag || sub.tag || sub.name || sub.uri_name, uri: sub.uri_name });
    }
    return feeds.map((f) => ({ label: f.label, url: `/p/${encodeURIComponent(f.uri)}/master.m3u8` }));
  }

  // 24/7 lineup: huhu.to channel groups (variants become switchable sources, epg carried),
  // online StreamSports99 channels, ppv.st always-live streams. Deterministic numbering.
  async function channels() {
    const [huG, ssC, ppv] = await Promise.all([huGroups(), ssChannels(), ppvStreams()]);
    const out = [];
    for (const g of huG) {
      const epgSrc = (g.items || []).find((i) => Array.isArray(i.epg) && i.epg.length);
      // variants can share a label; make each source chip distinguishable
      const seen = new Set();
      const huSrcs = (g.items || []).filter((i) => !hu.dead?.(i.id)).slice(0, 10).map((i) => {
        const base = String(i.full || i.name || i.id);
        let label = i.src && !/source/i.test(base) ? `${base} · src ${i.src}` : base;
        if (seen.has(label)) label = `${base} · feed ${seen.size + 1}`;
        seen.add(label);
        return { label, url: `/hu/${i.id}/index.m3u8` };
      });
      out.push({
        kind: 'channel', src: 'huhu',
        id: 'huhu:' + b64(g.key), tvgId: 'huhu-' + b64(g.key),
        name: g.name, group: g.country || 'Live TV', logo: '',
        sources: huSrcs,
        epg: (epgSrc ? epgSrc.epg : [])
          .map((e) => ({ title: e.title, start: Date.parse(e.start), stop: Date.parse(e.end) }))
          .filter((p) => p.title && p.start && p.stop && p.stop > p.start),
      });
    }
    for (const c of ssC.filter((c) => c.online)) {
      out.push({
        kind: 'channel', src: 'ss99',
        id: 'ss99:ch:' + b64(c.name), tvgId: 'ss99-ch-' + b64(c.name),
        name: c.name, group: 'Sports TV', logo: c.image || '',
        sources: [{ label: c.name, url: `/ss/${b64(c.url)}/index.m3u8` }],
        epg: [],
      });
    }
    for (const s of ppv.filter((s) => s.always_live)) {
      out.push({
        kind: 'channel', src: 'ppv',
        id: 'ppv:' + s.uri_name, tvgId: 'ppv-' + s.uri_name,
        name: s.name, group: 'ppv.st 24/7', logo: s.poster || '',
        sources: ppvSources(s), epg: [],
      });
    }
    out.sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name));
    out.forEach((c, i) => { c.num = i + 1; });
    return out.filter((c) => c.sources.length); // after numbering, so hiding a dead channel renumbers nothing
  }

  // Events with computed lifecycle; ended ones go to the registry (kept for EPG, pruned by sweep).
  async function events() {
    const t = now();
    const [ssE, ppv] = await Promise.all([ssEvents(), ppvStreams()]);
    const out = [];
    const record = (ev) => { if (!ended.has(ev.id)) ended.set(ev.id, { ev, endAt: ev.end || t }); };
    for (const s of ppv) {
      if (s.always_live) continue;
      const ev = {
        kind: 'event', src: 'ppv',
        id: 'ppv:' + s.uri_name, tvgId: 'ppv-' + s.uri_name,
        name: s.name, category: s.category_name || 'Misc', poster: s.poster || '',
        start: s.starts_at || 0, end: s.ends_at || 0,
        state: lifecycle(s.starts_at, s.ends_at, t, cfg),
        sources: ppvSources(s),
      };
      if (ev.state === 'ended') { record(ev); continue; }
      out.push(ev);
    }
    for (const e of ssE) {
      if (!e.channels.length || /CANC|FT|POST/.test(e.status || '')) continue;
      if (t < e.start - ssLeadSec) continue;
      const ev = {
        kind: 'event', src: 'ss99',
        id: 'ss99:ev:' + e.gameID, tvgId: 'ss99-ev-' + e.gameID,
        name: e.name, category: e.sport || 'Sport', poster: e.img || '',
        start: e.start, end: e.end,
        state: lifecycle(e.start, e.end, t, cfg),
        sources: e.channels.map((c) => ({ label: c.name, url: `/ss/${b64(c.url)}/index.m3u8` })),
      };
      if (ev.state === 'ended') { record(ev); continue; }
      out.push(ev);
    }
    out.sort((a, b) => (a.state === 'live' ? 0 : 1) - (b.state === 'live' ? 0 : 1) || a.start - b.start);
    return out;
  }

  // Background sweep: drop ended events older than retentionHours from the registry.
  function sweep() {
    const t = now();
    let pruned = 0;
    for (const [id, rec] of ended) {
      if (t > rec.endAt + cfg.retentionHours * 3600) { ended.delete(id); pruned++; }
    }
    return pruned;
  }
  let sweepTimer = null;
  function startSweep(ms = 10 * 60 * 1000) { sweepTimer = setInterval(() => sweep(), ms); sweepTimer.unref?.(); }
  function stopSweep() { if (sweepTimer) clearInterval(sweepTimer); sweepTimer = null; }

  // --- M3U playlists (regenerated on every request) ------------------------

  const chToM3u = (c, base) => ({ tvgId: c.tvgId, tvgName: c.name, logo: c.logo, group: c.group, title: c.name, url: absUrl(base, c.sources[0]?.url) });

  const evToM3u = (e, base) => ({ tvgId: e.tvgId, tvgName: e.name, logo: e.poster, group: e.category, title: e.name, url: absUrl(base, e.sources[0]?.url) });

  // external players need absolute URLs; source paths are same-origin relative
  const absUrl = (base, url) => (!url ? '' : /^https?:\/\//.test(url) ? url : base + url);

  // which: 'all' | '247' | 'events'; filters: { groups: [], cats: [] }
  async function m3u(base, which = 'all', filters = {}) {
    const items = [];
    if (which !== 'events') items.push(...filterBy((await channels()).map((c) => chToM3u(c, base)), 'group', filters.groups));
    if (which !== '247') items.push(...filterBy((await events()).map((e) => evToM3u(e, base)), 'group', filters.cats));
    return renderM3u({ tvgUrl: `${base}/epg.xml`, items });
  }

  // --- XMLTV EPG (generated on request) ------------------------------------

  async function epg() {
    const t = now();
    const cut = t - cfg.retentionHours * 3600; // don't emit programmes older than retention
    const horizon = t + 48 * 3600;
    const chans = await channels();
    const evs = await events();

    const chOut = chans.map((c) => {
      const programmes = (c.epg || [])
        .filter((p) => p.stop / 1000 > cut && p.start / 1000 < horizon)
        .map((p) => ({ title: p.title, start: p.start, stop: p.stop }));
      if (!programmes.length) {
        programmes.push({ title: `${c.name} — live`, start: (t - 3600) * 1000, stop: (t + 24 * 3600) * 1000 });
      }
      return { tvgId: c.tvgId, name: c.name, logo: c.logo || '', programmes };
    });

    // live/upcoming events computed at request time + recent ended ones from the registry
    const seen = new Set();
    const evAll = [...evs, ...[...ended.values()].map((r) => r.ev)].filter((e) => !seen.has(e.id) && seen.add(e.id));
    for (const ev of evAll) {
      if ((ev.end || t) < cut) continue;
      const start = (ev.start || t) * 1000;
      const stop = (ev.end || ev.start + 3 * 3600 || t + 3 * 3600) * 1000;
      chOut.push({
        tvgId: ev.tvgId, name: ev.name, logo: ev.poster || '',
        programmes: [{ title: ev.name, desc: `${ev.category} · ${ev.sources.length} source(s)`, category: ev.category, start, stop }],
      });
    }
    return renderEpg(chOut);
  }

  return {
    channels, events, sources, missing, m3u, epg, sweep, startSweep, stopSweep,
    endedCount: () => ended.size,
    cfg: () => ({ ...cfg }),
  };
}

module.exports = { createEngine, lifecycle, defaultCfg };
