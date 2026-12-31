// Live IPTV viewer: dark app shell, pinned player, tabs with live counts,
// favorites, search, event lifecycle sections, resilient HLS playback and
// playlists dialog. No autoplay on load — playback always starts from a gesture.

import { autoRefresh, BATCH, isMobile, offerAirplay, onAirplay, rowsToShow, shouldResume, TOUCH, trackPauses, watchAirplay } from './mobile.js';
import { AGAIN_MS, askWhy, EARLY_MS } from './why.js';

const $ = (sel) => document.querySelector(sel);

const els = {
  video: $('#video'), videoWrap: $('#videoWrap'),
  idleLayer: $('#idleLayer'), idleTitle: $('#idleTitle'),
  resumeBtn: $('#resumeBtn'),
  errLayer: $('#errLayer'), errMsg: $('#errMsg'),
  retryBtn: $('#retryBtn'), nextSrcBtn: $('#nextSrcBtn'), errClose: $('#errClose'),
  spinner: $('#spinner'),
  controls: $('#controls'),
  prevBtn: $('#prevBtn'), playBtn: $('#playBtn'), nextBtn: $('#nextBtn'), stopBtn: $('#stopBtn'),
  muteBtn: $('#muteBtn'), vol: $('#vol'),
  nowStar: $('#nowStar'), nowName: $('#nowName'), nowSub: $('#nowSub'),
  quality: $('#quality'), pipBtn: $('#pipBtn'), fsBtn: $('#fsBtn'),
  sourcesRow: $('#sourcesRow'), sources: $('#sources'),
  plBtn: $('#plBtn'), plDlg: $('#plDlg'), plClose: $('#plClose'),
  plGroup: $('#plGroup'), plCat: $('#plCat'), plList: $('#plList'),
  tab247: $('#tab247'), tabEv: $('#tabEv'), cnt247: $('#cnt247'), cntEv: $('#cntEv'),
  search: $('#search'), chips: $('#chips'), list: $('#list'),
  panelToggle: $('#panelToggle'),
  toasts: $('#toasts'),
};

const ICONS = {
  prev: '<svg viewBox="0 0 24 24"><path d="M7 6h2v12H7zM20 6l-9 6 9 6z"/></svg>',
  next: '<svg viewBox="0 0 24 24"><path d="M15 6h2v12h-2zM4 6l9 6-9 6z"/></svg>',
  play: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>',
  stop: '<svg viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>',
  vol: '<svg viewBox="0 0 24 24"><path d="M4 9v6h4l5 4V5L8 9H4z"/></svg>',
  mute: '<svg viewBox="0 0 24 24"><path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16 9l5 6m0-6l-5 6" stroke="currentColor" stroke-width="2" fill="none"/></svg>',
  pip: '<svg viewBox="0 0 24 24"><path d="M19 11h-8v6h8v-6zm2-8H3a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h18a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2zm0 14H3V5h18v12z"/></svg>',
  fs: '<svg viewBox="0 0 24 24"><path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>',
  fsExit: '<svg viewBox="0 0 24 24"><path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z"/></svg>',
  star: '<svg viewBox="0 0 24 24"><path d="M12 3.6l2.5 5.4 5.9.7-4.4 4 1.2 5.7L12 16.6 6.8 19.4 8 13.7 3.6 9.7l5.9-.7z"/></svg>',
};

// the 24/7 tab gates the channel list behind a provider choice
const PROVIDERS = {
  ppv: { label: 'ppv.st', tag: 'PPV', desc: '24/7 streams with camera and quality feeds from ppv.st' },
  ss99: { label: 'StreamSports99', tag: 'SS99', desc: 'Sports channels that are online right now' },
  huhu: { label: 'HUHU Live TV', tag: 'HUHU', desc: 'Worldwide live TV channels, grouped by country' },
};

const store = {
  get(k, def) { try { const v = localStorage.getItem('iptv.' + k); return v == null ? def : JSON.parse(v); } catch { return def; } },
  set(k, v) { try { localStorage.setItem('iptv.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

const state = {
  tab: store.get('tab', '247'),
  provider: store.get('provider', ''), // 24/7 provider gate ('' = picker shown)
  group: store.get('group', ''),       // 24/7 group filter (inside the chosen provider)
  cat: store.get('cat', ''),           // events category filter
  favOnly: false,
  liveOnly: false,
  query: '',
  channels: [],
  sources: [],     // providers the server has switched on
  events: [],
  cfg: { preStartMin: 15, postEndMin: 30, retentionHours: 24 },
  playing: null,   // { kind, id, name, sub, sources, favId }
  srcIndex: 0,
  favs: new Set(store.get('favs', [])),
  openRows: new Set(), // rows with the source panel expanded (session-only)
  resume: null,    // last played item, found in current data
};

let hls = null;
let backoff = 0;
let retryTimer = null;
let earlyTimer = null, early = false; // reason shown while still trying
let userPaused = false; // paused on purpose: buffering must not start it again
let srcFailed = new Set();
let fatalTimes = []; // fatal media-error timestamps on the current source (decode recovery budget)

// ---------- data ----------

async function getJson(url, timeoutMs = 15000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

async function refresh() {
  const [c, e] = await Promise.allSettled([getJson('/api/channels.json'), getJson('/api/events.json')]);
  if (c.status === 'fulfilled') {
    state.channels = c.value.channels || [];
    state.sources = c.value.sources || Object.keys(PROVIDERS);
    // the remembered provider may have been switched off since
    if (state.provider && !state.sources.includes(state.provider)) setProvider('');
  }
  if (e.status === 'fulfilled') { state.events = e.value.events || []; if (e.value.cfg) state.cfg = e.value.cfg; }
  updateResume();
  withScroll(() => renderAll());
}

// keep the scroll position across background refreshes (anchor on the top visible row)
function withScroll(fn) {
  if (isMobile()) { const y = scrollY; fn(); scrollTo(0, y); return; } // the page scrolls, not the list
  const list = els.list;
  const top = list.scrollTop;
  const first = [...list.querySelectorAll('.row')].find((r) => r.offsetTop + r.offsetHeight > top);
  const anchorId = first?.dataset.id;
  const anchorOffset = anchorId ? first.offsetTop - top : 0;
  fn();
  if (anchorId) {
    const again = list.querySelector(`.row[data-id="${CSS.escape(anchorId)}"]`);
    if (again) list.scrollTop = again.offsetTop - anchorOffset;
    else list.scrollTop = top;
  } else list.scrollTop = top;
}

function updateResume() {
  const last = store.get('last', null);
  state.resume = last ? findItem(last.kind, last.id) : null;
  if (state.resume && !state.playing) {
    els.resumeBtn.textContent = 'Resume ' + state.resume.name;
    els.resumeBtn.hidden = false;
    els.idleTitle.textContent = 'Nothing playing';
  } else if (!state.playing) {
    els.resumeBtn.hidden = true;
  }
}

const findItem = (kind, id) => kind === 'ev'
  ? state.events.find((e) => e.id === id)
  : state.channels.find((c) => c.id === id);

// ---------- rendering ----------

function renderAll() { renderTabs(); renderChips(); renderList(); }

function renderTabs() {
  els.cnt247.textContent = state.channels.length;
  const liveN = liveEvents().length;
  els.cntEv.textContent = liveN;
  els.cntEv.classList.toggle('live', liveN > 0);
  els.tab247.classList.toggle('on', state.tab === '247');
  els.tab247.setAttribute('aria-selected', state.tab === '247');
  els.tabEv.classList.toggle('on', state.tab === 'ev');
  els.tabEv.setAttribute('aria-selected', state.tab === 'ev');
}

const liveEvents = () => state.events.filter((e) => e.state === 'live');

function matchQuery(item) {
  if (!state.query) return true;
  const q = state.query.toLowerCase();
  return item.name.toLowerCase().includes(q) || (item.category || item.group || '').toLowerCase().includes(q);
}

function renderChips() {
  const chips = [];
  if (state.tab === '247') {
    chips.push(chip('fav', '★ Favorites', state.favOnly, () => { state.favOnly = !state.favOnly; }));
    // group chips only make sense once a provider is chosen (or while searching across all)
    if (state.provider || state.query) {
      const groups = new Map();
      for (const c of providerChannels()) groups.set(c.group, (groups.get(c.group) || 0) + 1);
      for (const [g, n] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
        chips.push(chip('g:' + g, `${g} <span class="n">${n}</span>`, state.group === g, () => {
          state.group = state.group === g ? '' : g;
          store.set('group', state.group);
        }));
      }
    }
  } else {
    chips.push(chip('live', '● Live only', state.liveOnly, () => { state.liveOnly = !state.liveOnly; }));
    const cats = new Map();
    for (const e of state.events) cats.set(e.category, (cats.get(e.category) || 0) + 1);
    for (const [cat, n] of [...cats].sort((a, b) => a[0].localeCompare(b[0]))) {
      chips.push(chip('c:' + cat, `${cat} <span class="n">${n}</span>`, state.cat === cat, () => {
        state.cat = state.cat === cat ? '' : cat;
        store.set('cat', state.cat);
      }));
    }
  }
  els.chips.replaceChildren(...chips);
}

function chip(id, html, active, onClick) {
  const b = document.createElement('button');
  b.className = 'chip' + (active ? ' on' : '');
  b.innerHTML = html;
  b.onclick = () => { onClick(); renderChips(); renderList(); listToTop(); };
  return b;
}

// channels of the provider chosen in the 24/7 gate ('' = all providers)
function providerChannels() {
  return state.provider ? state.channels.filter((c) => c.src === state.provider) : state.channels;
}

// 24/7 visible list
function visibleChannels() {
  let list = providerChannels();
  if (state.group) list = list.filter((c) => c.group === state.group);
  if (state.favOnly) list = list.filter((c) => state.favs.has(c.id));
  if (state.query) list = list.filter(matchQuery);
  return list;
}

// events bucketed into sticky sections
function eventSections() {
  const cfgSec = state.cfg.preStartMin * 60;
  const t = Date.now() / 1000;
  let list = state.events;
  if (state.cat) list = list.filter((e) => e.category === state.cat);
  if (state.liveOnly) list = list.filter((e) => e.state === 'live');
  if (state.query) list = list.filter(matchQuery);
  const buckets = { live: [], soon: [], today: [], tomorrow: [], upcoming: [] };
  const dayStart = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const today = dayStart(Date.now());
  for (const e of list) {
    const startMs = e.start * 1000;
    if (e.state === 'live') buckets.live.push(e);
    else if (e.start - t <= 1800) buckets.soon.push(e);
    else if (dayStart(startMs) === today) buckets.today.push(e);
    else if (dayStart(startMs) === today + 86400000) buckets.tomorrow.push(e);
    else buckets.upcoming.push(e);
  }
  const byStart = (a, b) => a.start - b.start;
  const titles = { live: 'Live Now', soon: 'Starting Soon', today: 'Later Today', tomorrow: 'Tomorrow', upcoming: 'Upcoming' };
  const out = [];
  for (const [key, title] of Object.entries(titles)) {
    const items = buckets[key].sort(byStart);
    if (items.length) out.push({ key, title, items });
  }
  void cfgSec;
  return out;
}

function renderList() {
  if (state.tab === '247') {
    // the provider gate: pick ppv.st / StreamSports99 / HUHU first — unless a
    // search query is active, which spans every provider so search never dead-ends
    if (!state.provider && !state.query) renderProviders();
    else renderChannels();
  } else renderEvents();
  highlightPlaying();
}

// ---------- 24/7 provider gate ----------

function renderProviders() {
  if (!state.channels.length) return emptyState('Loading sources…', 'Fetching the channel lineups from every provider.');
  const frag = document.createDocumentFragment();
  const head = document.createElement('div');
  head.className = 'section';
  head.innerHTML = `Choose a source <span class="n">${state.channels.length}</span>`;
  frag.append(head);
  for (const [key, p] of Object.entries(PROVIDERS)) {
    if (!state.sources.includes(key)) continue;
    const list = state.channels.filter((c) => c.src === key);
    const multi = list.reduce((n, c) => n + (c.sources.length > 1 ? 1 : 0), 0);
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'prov-card';
    card.innerHTML = `
      <span class="prov-tag">${p.tag}</span>
      <span class="prov-name">${p.label}</span>
      <span class="prov-desc">${p.desc}</span>
      <span class="prov-stats"><b>${list.length}</b> channels${multi ? ` · <b>${multi}</b> multi-source` : ''}</span>`;
    card.onclick = () => setProvider(key);
    frag.append(card);
  }
  els.list.replaceChildren(frag);
}

function setProvider(key) {
  state.provider = key;
  store.set('provider', key);
  state.group = '';       // groups rarely exist across providers
  store.set('group', '');
  renderAll();
  els.list.scrollTop = 0;
  listToTop();
}

// provider + group, without repeating ppv.st in “ppv.st · ppv.st 24/7”
function provSub(item) {
  const l = PROVIDERS[item.src]?.label || '';
  const g = item.group || '';
  return l && g.toLowerCase().includes(l.toLowerCase()) ? g : [l, g].filter(Boolean).join(' · ');
}

function providerBackRow() {
  const p = PROVIDERS[state.provider];
  const back = document.createElement('button');
  back.type = 'button';
  back.className = 'prov-back';
  back.title = 'Choose a different source';
  back.innerHTML = `<span class="prov-back-arrow">‹</span> <b>${p?.label || 'All sources'}</b><span class="n">change source</span>`;
  back.onclick = () => {
    state.provider = '';
    store.set('provider', '');
    state.group = '';
    store.set('group', '');
    renderAll();
  };
  return back;
}

function rowEl(item, { kind }) {
  const row = document.createElement('div');
  row.className = 'row';
  row.dataset.id = item.id;
  row.tabIndex = 0;
  row.setAttribute('role', 'button');

  // a row keeps its content in .row-line so the source panel can open beneath it
  const line = document.createElement('div');
  line.className = 'row-line';
  row.append(line);

  const isFav = state.favs.has(item.id);
  if (kind === 'ch') {
    const num = document.createElement('span');
    num.className = 'num';
    num.textContent = item.num;
    line.append(num);
  }
  if (item.poster || item.logo) {
    const img = document.createElement('img');
    img.className = kind === 'ev' ? 'thumb' : 'logo';
    img.loading = 'lazy';
    img.src = item.poster || item.logo;
    img.alt = '';
    img.onerror = () => img.remove();
    line.append(img);
  }

  const meta = document.createElement('div');
  meta.className = 'meta';
  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = item.name;
  const sub = document.createElement('span');
  sub.className = 'sub';
  if (kind === 'ev') {
    sub.textContent = `${item.category || ''} · ${item.sources.length} source${item.sources.length > 1 ? 's' : ''}`.replace(/^ · /, '');
  } else {
    const provLabel = state.provider ? '' : PROVIDERS[item.src]?.label || '';
    const g = item.group || '';
    const base = provLabel && !g.toLowerCase().includes(provLabel.toLowerCase())
      ? provLabel + ' · ' + g
      : g;
    sub.textContent = base + (item.sources.length > 1 ? ` · ${item.sources.length} sources` : '');
  }
  meta.append(name, sub);
  line.append(meta);

  // every channel/event with several feeds gets an inline source picker,
  // like the source chips in the player
  if (item.sources?.length > 1) {
    const tgl = document.createElement('button');
    tgl.type = 'button';
    tgl.className = 'srcs-toggle';
    tgl.textContent = item.sources.length;
    tgl.title = `${item.sources.length} sources — show them`;
    tgl.setAttribute('aria-label', tgl.title);
    tgl.onclick = (ev) => { ev.stopPropagation(); toggleRowSrcs(row, item, kind); };
    line.append(tgl);
  }

  if (kind === 'ev') {
    const b = badgeFor(item);
    if (b) line.append(b);
  } else {
    const star = document.createElement('button');
    star.className = 'row-star' + (isFav ? ' on' : '');
    star.innerHTML = ICONS.star;
    star.title = isFav ? 'Remove from favorites' : 'Add to favorites';
    star.setAttribute('aria-label', star.title);
    star.onclick = (ev) => { ev.stopPropagation(); toggleFav(item); };
    line.append(star);
  }

  if (item.sources?.length > 1 && state.openRows.has(item.id)) {
    row.classList.add('open');
    row.append(srcsPanel(item, kind));
  }

  row.onclick = () => tune(item, kind);
  row.onkeydown = (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); tune(item, kind); }
  };
  return row;
}

// the expandable per-row source list; picking one tunes straight into that feed
function srcsPanel(item, kind) {
  const wrap = document.createElement('div');
  wrap.className = 'row-srcs';
  wrap.onclick = (e) => e.stopPropagation(); // clicks in the panel are not channel clicks
  item.sources.forEach((s, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'src-chip';
    b.textContent = s.label || 'Source ' + (i + 1);
    b.title = b.textContent;
    b.onclick = () => { backoff = 0; srcFailed.clear(); tune(item, kind, i); };
    wrap.append(b);
  });
  return wrap;
}

function toggleRowSrcs(row, item, kind) {
  const open = row.classList.toggle('open');
  if (open) { state.openRows.add(item.id); row.append(srcsPanel(item, kind)); }
  else { state.openRows.delete(item.id); row.querySelector('.row-srcs')?.remove(); }
}

function badgeFor(e) {
  const t = Date.now() / 1000;
  if (e.state === 'live' || (e.start && t >= e.start)) {
    const b = document.createElement('span');
    b.className = 'badge-live';
    b.textContent = 'LIVE';
    return b;
  }
  const cd = document.createElement('span');
  cd.className = 'cd' + (e.start - t <= 1800 ? ' soon' : '');
  cd.dataset.start = e.start;
  cd.textContent = 'in ' + humanDelta(e.start - t);
  return cd;
}

function humanDelta(sec) {
  sec = Math.max(0, Math.round(sec));
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${m}m`;
}

function renderChannels() {
  const list = visibleChannels();
  const frag = document.createDocumentFragment();
  if (state.provider) frag.append(providerBackRow());
  if (!list.length) {
    const d = document.createElement('div');
    d.className = 'empty';
    d.innerHTML = `<b>No channels match</b><p>${state.favs.size ? 'Try clearing the favorites or group filter.' : 'Try a different search or group.'}</p>`;
    frag.append(d);
  } else {
    const key = [state.provider, state.group, state.favOnly, state.query].join('|');
    batch = rowsToShow(batch, key, isMobile());
    for (const c of list.slice(0, batch.n)) frag.append(rowEl(c, { kind: 'ch' }));
    if (list.length > batch.n) frag.append(moreRows(list));
  }
  els.list.replaceChildren(frag);
}

// phones draw long lists in batches: this marker adds the next one as it nears
let batch = { key: null, n: 0 };
let moreObserver = null;
function moreRows(list) {
  const mark = document.createElement('div');
  mark.className = 'more-rows';
  moreObserver?.disconnect();
  moreObserver = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    const next = list.slice(batch.n, batch.n + BATCH);
    batch = { ...batch, n: batch.n + BATCH };
    mark.before(...next.map((c) => rowEl(c, { kind: 'ch' })));
    if (batch.n >= list.length) { moreObserver.disconnect(); mark.remove(); }
    else { moreObserver.unobserve(mark); moreObserver.observe(mark); } // still near? fire again
    highlightPlaying();
  }, { rootMargin: '1000px' });
  moreObserver.observe(mark);
  return mark;
}

// phones: after a new search or filter, show its results from the first row
function listToTop() {
  if (!isMobile()) return;
  const bar = els.search.parentElement;
  const y = els.chips.getBoundingClientRect().top + scrollY - bar.offsetHeight - (parseFloat(getComputedStyle(bar).top) || 0);
  if (scrollY > y) scrollTo(0, y);
}

function renderEvents() {
  const sections = eventSections();
  if (!sections.length) return emptyState('No events scheduled', 'Live and upcoming events will appear here automatically.');
  const frag = document.createDocumentFragment();
  for (const sec of sections) {
    const head = document.createElement('div');
    head.className = 'section';
    head.innerHTML = `${sec.title} <span class="n">${sec.items.length}</span>`;
    frag.append(head);
    for (const e of sec.items) frag.append(rowEl(e, { kind: 'ev' }));
  }
  els.list.replaceChildren(frag);
}

function emptyState(title, sub) {
  const d = document.createElement('div');
  d.className = 'empty';
  d.innerHTML = `<b>${title}</b><p>${sub}</p>`;
  els.list.replaceChildren(d);
}

// one ticker for countdowns + live-badge flips (recompute cheap DOM updates each second)
setInterval(() => {
  const t = Date.now() / 1000;
  for (const cd of els.list.querySelectorAll('.cd')) {
    const start = Number(cd.dataset.start);
    if (!start) continue;
    if (t >= start) {
      const b = document.createElement('span');
      b.className = 'badge-live';
      b.textContent = 'LIVE';
      cd.replaceWith(b);
    } else cd.textContent = 'in ' + humanDelta(start - t);
  }
}, 1000);

// ---------- favorites ----------

function toggleFav(item) {
  const id = item.id;
  if (state.favs.has(id)) state.favs.delete(id); else state.favs.add(id);
  store.set('favs', [...state.favs]);
  renderChips();
  renderList();
  syncNowStar();
  toast(state.favs.has(id) ? 'Added to favorites' : 'Removed from favorites');
}

// ---------- player ----------

function tune(item, kind, srcIdx = 0) {
  const isEv = kind === 'ev';
  state.playing = {
    kind: isEv ? 'ev' : 'ch',
    id: item.id,
    name: item.name,
    sub: isEv
      ? `${item.category || ''} · ${item.sources.length} source${item.sources.length > 1 ? 's' : ''}`.replace(/^ · /, '')
      : provSub(item),
    sources: item.sources,
    start: isEv ? item.start : 0,
    favId: item.id,
  };
  store.set('last', { kind: state.playing.kind, id: item.id, name: item.name });
  state.resume = item;
  els.resumeBtn.hidden = true;
  backoff = 0;
  srcFailed = new Set();
  els.idleLayer.hidden = true;
  userPaused = false;
  state.srcIndex = -1; // never inherit keepPos from the previously played channel
  loadSource(Number.isInteger(srcIdx) ? Math.max(0, srcIdx) : 0);
  highlightPlaying();
}

function loadSource(i) {
  const p = state.playing;
  if (!p || !p.sources?.length) return;
  clearTimeout(retryTimer);
  const sameSource = i === state.srcIndex && p === state.playing;
  // preserve the watched position across a same-source restart, otherwise the
  // re-anchor at the live edge reads as another fast-forward skip
  const keepPos = sameSource && els.video.currentTime > 1 ? els.video.currentTime : 0;
  if (!sameSource) fatalTimes = []; // fresh source, fresh recovery budget
  state.srcIndex = Math.min(i, p.sources.length - 1);
  hideErr();
  els.spinner.hidden = false;
  renderSources();
  renderNowBar();
  destroyHls();
  const src = p.sources[state.srcIndex].url;
  clearTimeout(earlyTimer);
  early = false;
  const ask = async () => {
    const mine = earlyTimer;
    const text = await askWhy(src, p.start);
    if (earlyTimer !== mine || state.playing !== p || els.video.readyState > 1 || !els.errLayer.hidden) return;
    if (!text) { earlyTimer = setTimeout(ask, AGAIN_MS); return; }
    showErr(text + ' Still trying…');
    early = true;
  };
  earlyTimer = setTimeout(ask, EARLY_MS);
  // while the TV plays (AirPlay), hand it the plain playlist: it cannot take hls.js
  if (window.Hls && Hls.isSupported() && !onAirplay(els.video)) {
    // never speed up playback to reach the live edge: catch-up reads as
    // fast-forward-then-stall on the proxy-fed live feeds (the encoder only
    // produces 1s of video per second, so >1x playback drains the buffer).
    // A generous 6-segment sync target gives the cushion instead — except on
    // StreamSports99, whose playlists hold only ~6x10s (the whole window IS
    // the target, zero cushion, so any upstream hiccup slides the window past
    // the player and reads as stop-then-restart). /ss/ syncs 3 segments
    // (~30s, half its window) instead; ppv.st and huhu keep the wide target
    // that works for them.
    const isSs = src.startsWith('/ss/');
    hls = new Hls({ liveSyncDurationCount: isSs ? 3 : 6, maxLiveSyncPlaybackRate: 1 });
    if (window.__hlsDebug) window.__hlsDebug(hls); // test hook: capture diagnostics
    hls.loadSource(src);
    hls.attachMedia(els.video);
    offerAirplay(els.video, src);
    if (keepPos) {
      // resume where the viewer was, clamped into the new playlist window
      els.video.addEventListener('loadedmetadata', () => {
        const sk = els.video.seekable;
        if (sk.length) els.video.currentTime = Math.min(Math.max(keepPos, sk.start(0)), sk.end(0) - 1);
      }, { once: true });
    }
    hls.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
      renderQuality(data.levels || []);
      if (!userPaused) els.video.play().catch(() => {});
    });
    hls.on(Hls.Events.FRAG_BUFFERED, () => {
      backoff = 0;
      if (early) { early = false; hideErr(); }
      srcFailed.delete(state.srcIndex);
      renderSources();
      if (shouldResume(els.video, userPaused)) els.video.play().catch(() => {}); // resume after a source flap
    });
    hls.on(Hls.Events.ERROR, (_e, data) => {
      if (!data.fatal) return;
      // the TV has taken over: hls.js losing the video is expected, a dead source is not
      if (onAirplay(els.video) && data.type !== Hls.ErrorTypes.NETWORK_ERROR) return;
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR) { onFatalMediaError(); return; }
      scheduleRetry();
    });
  } else if (els.video.canPlayType('application/vnd.apple.mpegurl')) {
    els.video.src = src;
    els.video.onerror = () => { if (!hls && state.playing === p && els.video.getAttribute('src') === src) showWhy(); };
    if (!userPaused) els.video.play().catch(() => {});
  } else {
    showErr('This browser cannot play HLS video.');
  }
}

function destroyHls() {
  if (hls) { try { hls.destroy(); } catch { /* already gone */ } hls = null; }
  els.quality.replaceChildren(new Option('Auto', '-1'));
}

// resilient playback: auto-retry with exponential backoff; when a source keeps
// failing, move on to the next one automatically
function scheduleRetry() {
  if (!state.playing) return;
  srcFailed.add(state.srcIndex);
  renderSources();
  if (backoff >= 3) {
    const next = nextSourceIndex();
    if (next !== state.srcIndex) {
      toast(`Source failed — switching to “${state.playing.sources[next].label}”`, true);
      backoff = 0;
      loadSource(next);
    } else {
      showWhy();
    }
    return;
  }
  const delay = 800 * 2 ** backoff++;
  els.spinner.hidden = false;
  // clear any sticky element error before retrying: a poisoned media element
  // makes every retry's appendBuffer throw, and the picture freezes forever
  // even though the retry loop keeps running
  els.video.load();
  retryTimer = setTimeout(() => loadSource(state.srcIndex), delay);
}

const nextSourceIndex = () => {
  const n = state.playing?.sources.length || 0;
  for (let s = 1; s <= n; s++) {
    const i = (state.srcIndex + s) % n;
    if (!srcFailed.has(i)) return i;
  }
  return state.srcIndex;
};

// Recover from fatal decode errors without the visible recover-storm:
// upstream restreams (huhu / StreamSports99) intermittently emit H.264 that
// Chromium's decoder rejects, and hls.js's built-in recoverMediaError just
// resets MSE and re-anchors at the live edge over and over — which looks like
// fast playback, then buffering, then a jump. Instead: one clean pipeline
// restart, then an automatic hop to the next feed, then the error overlay.
function onFatalMediaError() {
  const now = Date.now();
  fatalTimes = fatalTimes.filter((t) => now - t < 20000);
  fatalTimes.push(now);
  if (fatalTimes.length < 2) return hardRestart(); // one clean restart
  // keep failing: mark this feed and move to the next one
  srcFailed.add(state.srcIndex);
  fatalTimes = [];
  const next = nextSourceIndex();
  if (next !== state.srcIndex) {
    toast(`Playback error — switching to “${state.playing.sources[next].label}”`, true);
    loadSource(next);
  } else {
    // a retry of a dead source ends up here too, so the source's own reason goes first
    showWhy('This feed keeps failing to decode — try another channel or source.');
  }
}

// full pipeline reset: a poisoned decoder cannot be recovered in place,
// the media element must drop its sticky error state before a new MediaSource
function hardRestart() {
  els.spinner.hidden = false;
  els.video.load();
  loadSource(state.srcIndex);
}

function showErr(msg) {
  els.spinner.hidden = true;
  els.errMsg.textContent = msg;
  els.errLayer.hidden = false;
}
// the reason, when the event's start time or the source itself tells us
async function showWhy(fallback = 'Stream unavailable. The source may have ended — try another one.') {
  const p = state.playing, i = state.srcIndex;
  clearTimeout(earlyTimer);
  early = false;
  showErr(fallback);
  const text = await askWhy(p.sources[i].url, p.start);
  if (text && state.playing === p && state.srcIndex === i && !els.errLayer.hidden) showErr(text);
}
const hideErr = () => { els.errLayer.hidden = true; };

function stopPlayback() {
  clearTimeout(retryTimer);
  clearTimeout(earlyTimer);
  destroyHls();
  els.video.removeAttribute('src');
  els.video.load();
  state.playing = null;
  state.srcIndex = 0;
  els.nowName.textContent = 'Nothing playing';
  els.nowSub.textContent = '';
  els.sourcesRow.hidden = true;
  els.idleLayer.hidden = false;
  syncNowStar();
  updateResume();
  highlightPlaying();
}

function renderNowBar() {
  const p = state.playing;
  els.nowName.textContent = p.name;
  els.nowSub.textContent = p.sub + (p.sources.length > 1 ? ` · source ${state.srcIndex + 1}/${p.sources.length}` : '');
  syncNowStar();
  setPlayIcon();
}

function renderSources() {
  const p = state.playing;
  if (!p || p.sources.length <= 1) { els.sourcesRow.hidden = true; return; }
  els.sourcesRow.hidden = false;
  const chips = p.sources.map((s, i) => {
    const b = document.createElement('button');
    b.className = 'src-chip' + (i === state.srcIndex ? ' on' : '') + (srcFailed.has(i) ? ' dead' : '');
    b.textContent = s.label || 'Source ' + (i + 1);
    b.title = s.label;
    b.onclick = () => { backoff = 0; userPaused = false; loadSource(i); };
    return b;
  });
  els.sources.replaceChildren(...chips);
}

function renderQuality(levels) {
  const sel = els.quality;
  sel.replaceChildren(new Option('Auto', '-1'));
  const sorted = [...levels].map((l, i) => ({ i, h: l.height || 0, bw: l.bitrate || 0 })).filter((l) => l.h).sort((a, b) => b.h - a.h || b.bw - a.bw);
  for (const l of sorted) sel.append(new Option(`${l.h}p`, String(l.i)));
  sel.value = '-1';
}

function setPlayIcon() {
  els.playBtn.innerHTML = els.video.paused ? ICONS.play : ICONS.pause;
}

function syncNowStar() {
  const on = state.playing && state.favs.has(state.playing.favId);
  els.nowStar.classList.toggle('on', !!on);
  els.nowStar.title = on ? 'Remove from favorites' : 'Add to favorites';
}

function togglePlay() {
  if (!state.playing) { if (state.resume) tune(state.resume, state.resume.kind === 'event' ? 'ev' : 'ch'); return; }
  setPaused(!els.video.paused);
}
function setPaused(on) {
  userPaused = on;
  if (on) els.video.pause(); else els.video.play().catch(() => {});
}

// zap across the currently visible list of the active tab
function visibleZapList() {
  const isEv = state.tab === 'ev';
  const list = isEv ? eventSections().flatMap((s) => s.items) : visibleChannels();
  return list.map((x) => ({ item: x, kind: isEv ? 'ev' : 'ch' }));
}

function zap(dir) {
  const list = visibleZapList();
  if (!list.length) return;
  const idx = list.findIndex((x) => x.item.id === state.playing?.id);
  const next = list[(idx + (dir > 0 ? 1 : -1) + list.length) % list.length];
  if (idx === -1 && dir < 0) { tune(list[0].item, list[0].kind); return; }
  tune(next.item, next.kind);
}

// highlight the playing row and bring it into view
function highlightPlaying() {
  const id = state.playing?.id;
  let target = null;
  for (const row of els.list.querySelectorAll('.row')) {
    const on = row.dataset.id === id;
    row.classList.toggle('playing', on);
    row.setAttribute('aria-selected', on);
    if (on) target = row;
  }
  if (!isMobile()) target?.scrollIntoView({ block: 'nearest' }); // on phones this would move the whole page
}

// ---------- fullscreen idle fade ----------

let idleTimer = null;
function armIdle() {
  if (!document.fullscreenElement) return;
  clearTimeout(idleTimer);
  els.videoWrap.classList.remove('idle');
  idleTimer = setTimeout(() => els.videoWrap.classList.add('idle'), 3500);
}
for (const evt of ['pointermove', 'pointerdown', 'keydown']) {
  els.videoWrap.addEventListener(evt, armIdle);
}
document.addEventListener('fullscreenchange', () => {
  const fs = !!document.fullscreenElement;
  els.fsBtn.innerHTML = fs ? ICONS.fsExit : ICONS.fs;
  els.videoWrap.classList.remove('idle');
  clearTimeout(idleTimer);
  if (fs) armIdle();
});

function toggleFs() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else els.videoWrap.requestFullscreen?.().catch(() => toast('Fullscreen is not available here', true));
}

async function togglePip() {
  try {
    if (document.pictureInPictureElement) await document.exitPictureInPicture();
    else await els.video.requestPictureInPicture();
  } catch { toast('Picture-in-picture is not available', true); }
}

// ---------- browse panel collapse ----------

const appEl = document.querySelector('.app');
function setPanel(open) {
  appEl.classList.toggle('panel-closed', !open);
  els.panelToggle.textContent = open ? '\u203A' : '\u2039'; // › collapses, ‹ brings it back
  els.panelToggle.title = open ? 'Hide panel (B)' : 'Show panel (B)';
  store.set('panel', open ? 'open' : 'closed');
}
els.panelToggle.onclick = () => setPanel(appEl.classList.contains('panel-closed'));

// ---------- toasts ----------

function toast(msg, isErr = false) {
  const t = document.createElement('div');
  t.className = 'toast' + (isErr ? ' err' : '');
  t.textContent = msg;
  els.toasts.append(t);
  setTimeout(() => t.remove(), 3200);
}

// ---------- playlists dialog ----------

function plUrl(path, param, value) {
  const u = new URL(path, location.origin);
  if (value) u.searchParams.set(param, value);
  return u.href;
}

function openPlaylists() {
  // filter selects with the groups/categories we actually have
  const fill = (sel, values, current) => {
    sel.replaceChildren(new Option(sel === els.plGroup ? 'All groups' : 'All categories', ''));
    for (const v of values) sel.append(new Option(v, v));
    sel.value = [...sel.options].some((o) => o.value === current) ? current : '';
  };
  fill(els.plGroup, [...new Set(state.channels.map((c) => c.group))].sort(), els.plGroup.dataset.cur || '');
  fill(els.plCat, [...new Set(state.events.map((e) => e.category))].sort(), els.plCat.dataset.cur || '');

  const rows = [
    ['Combined playlist', plUrl('/playlist.m3u8', 'cat', els.plCat.value)],
    ['24/7 playlist', plUrl('/playlist-247.m3u8', 'group', els.plGroup.value)],
    ['Events playlist', plUrl('/playlist-events.m3u8', 'cat', els.plCat.value)],
    ['XMLTV EPG', plUrl('/epg.xml')],
  ];
  els.plList.replaceChildren(...rows.map(([label, url]) => {
    const div = document.createElement('div');
    div.className = 'pl-row';
    div.innerHTML = `
      <div class="pl-info">
        <div class="pl-label">${label}</div>
        <input class="pl-url" readonly value="${url}">
      </div>
      <img class="pl-qr" alt="QR code" src="/qr?u=${encodeURIComponent(url)}">
      <button class="btn copy">Copy</button>`;
    div.querySelector('.copy').onclick = () => {
      navigator.clipboard?.writeText(url).then(() => toast('Copied'), () => toast('Copy failed', true));
    };
    return div;
  }));
  els.plDlg.showModal();
}

els.plGroup.onchange = () => { els.plGroup.dataset.cur = els.plGroup.value; openPlaylists(); };
els.plCat.onchange = () => { els.plCat.dataset.cur = els.plCat.value; openPlaylists(); };
els.plBtn.onclick = openPlaylists;
els.plClose.onclick = () => els.plDlg.close();
els.plDlg.addEventListener('click', (e) => { if (e.target === els.plDlg) els.plDlg.close(); });

// ---------- events ----------

els.tab247.onclick = () => setTab('247');
els.tabEv.onclick = () => setTab('ev');
function setTab(tab) {
  state.tab = tab;
  store.set('tab', tab);
  state.query = '';
  els.search.value = '';
  renderAll();
  listToTop();
}

els.search.addEventListener('input', () => { state.query = els.search.value.trim(); renderList(); listToTop(); });
els.search.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const first = els.list.querySelector('.row');
    if (first) first.click();
  }
});

els.resumeBtn.onclick = () => { if (state.resume) tune(state.resume, state.resume.kind === 'event' ? 'ev' : 'ch'); };
els.prevBtn.onclick = () => zap(-1);
els.nextBtn.onclick = () => zap(1);
els.stopBtn.onclick = stopPlayback;
els.playBtn.onclick = togglePlay;
els.retryBtn.onclick = () => { backoff = 0; hideErr(); loadSource(state.srcIndex); };
els.nextSrcBtn.onclick = () => { backoff = 0; hideErr(); loadSource(nextSourceIndex()); };
els.errClose.onclick = hideErr;
els.pipBtn.onclick = togglePip;
els.fsBtn.onclick = toggleFs;
els.nowStar.onclick = () => { if (state.playing) toggleFav({ id: state.playing.favId }); };

els.muteBtn.onclick = () => {
  els.video.muted = !els.video.muted;
  els.muteBtn.innerHTML = els.video.muted ? ICONS.mute : ICONS.vol;
};
els.vol.addEventListener('input', () => {
  els.video.volume = Number(els.vol.value);
  els.video.muted = false;
  els.muteBtn.innerHTML = els.video.muted ? ICONS.mute : ICONS.vol;
  store.set('vol', els.vol.value);
});
els.quality.onchange = () => {
  if (!hls) return;
  hls.currentLevel = Number(els.quality.value);
  toast(els.quality.selectedOptions[0].textContent === 'Auto' ? 'Quality: auto' : 'Quality: ' + els.quality.selectedOptions[0].textContent);
};

// click = pause, double-click = fullscreen (timer separates the two)
let clickTimer = null;
els.video.addEventListener('click', () => {
  if (els.video.controls) return; // native controls handle their own taps
  clearTimeout(clickTimer);
  clickTimer = setTimeout(togglePlay, 240);
});
els.video.addEventListener('dblclick', () => { if (els.video.controls) return; clearTimeout(clickTimer); toggleFs(); });
els.video.addEventListener('play', () => { setPlayIcon(); hideErr(); els.spinner.hidden = true; });
els.video.addEventListener('pause', setPlayIcon);
trackPauses(els.video, () => userPaused, (v) => { userPaused = v; });
watchAirplay(els.video, () => { if (state.playing) loadSource(state.srcIndex); }); // back on the phone

// media session integration
if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('previoustrack', () => zap(-1));
  navigator.mediaSession.setActionHandler('nexttrack', () => zap(1));
  navigator.mediaSession.setActionHandler('play', () => setPaused(false));
  navigator.mediaSession.setActionHandler('pause', () => setPaused(true));
}
els.video.addEventListener('play', () => {
  if (!('mediaSession' in navigator) || !state.playing) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: state.playing.name,
    artist: state.playing.sources[state.srcIndex]?.label || 'Live IPTV',
    artwork: [{ src: 'icon.svg', sizes: 'any', type: 'image/svg+xml' }],
  });
});

// keyboard: arrows zap, space plays, F fullscreen, M mute (never while typing)
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input,select,textarea,video[controls]') || els.plDlg.open) return;
  if (e.key === 'ArrowUp') { e.preventDefault(); zap(-1); }
  else if (e.key === 'ArrowDown') { e.preventDefault(); zap(1); }
  else if (e.key === ' ') { e.preventDefault(); togglePlay(); }
  else if (e.key.toLowerCase() === 'f') toggleFs();
  else if (e.key.toLowerCase() === 'b') setPanel(appEl.classList.contains('panel-closed'));
  else if (e.key.toLowerCase() === 'm') els.muteBtn.onclick();
});

// ---------- boot ----------

// phones: the search bar sticks right under the pinned player, whatever its height
new ResizeObserver(([e]) => appEl.style.setProperty('--stage-h', e.target.offsetHeight + 'px')).observe($('#stage'));

els.prevBtn.innerHTML = ICONS.prev;
els.nextBtn.innerHTML = ICONS.next;
els.playBtn.innerHTML = ICONS.play;
els.stopBtn.innerHTML = ICONS.stop;
els.muteBtn.innerHTML = ICONS.vol;
els.pipBtn.innerHTML = ICONS.pip;
els.fsBtn.innerHTML = ICONS.fs;
els.nowStar.innerHTML = ICONS.star;
els.vol.value = store.get('vol', '1');
els.video.volume = Number(els.vol.value);
const touch = matchMedia(TOUCH);
const setNative = () => { els.video.controls = touch.matches; };
touch.addEventListener('change', setNative);
setNative();
setPanel(touch.matches || store.get('panel', 'open') !== 'closed'); // no panel button on touch screens
if (state.tab === 'ev') setTab('ev'); // sync tab styling with the remembered tab
renderAll();
refresh();
autoRefresh(refresh); // background refresh; scroll/filters survive via withScroll + state
