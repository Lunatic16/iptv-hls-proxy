// Multiview wall: 2/4/6 live tiles in grid or featured layout, drag-and-drop
// assignment, swap-by-drag, named presets, shareable URLs and per-tile audio
// (every tile is its own <video> + hls.js instance, muted independently, so
// several streams can play sound at once).

import { autoRefresh, isMobile, shouldResume, TOUCH, trackPauses } from './mobile.js';
import { AGAIN_MS, askWhy, EARLY_MS } from './why.js';

const $ = (sel) => document.querySelector(sel);

const store = {
  get(k, def) { try { const v = localStorage.getItem('iptv.' + k); return v == null ? def : JSON.parse(v); } catch { return def; } },
  set(k, v) { try { localStorage.setItem('iptv.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

const els = {
  grid: $('#grid'), presets: $('#presets'),
  countSeg: $('#countSeg'), layoutSeg: $('#layoutSeg'),
  muteAllBtn: $('#muteAllBtn'), shareBtn: $('#shareBtn'), saveBtn: $('#saveBtn'),
  wallMain: $('#wallMain'), pickToggle: $('#pickToggle'),
  pickSearch: $('#pickSearch'), pickChips: $('#pickChips'), pickList: $('#pickList'),
  toasts: $('#toasts'),
};

const ICONS = {
  vol: '<svg viewBox="0 0 24 24"><path d="M4 9v6h4l5 4V5L8 9H4z"/></svg>',
  mute: '<svg viewBox="0 0 24 24"><path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16 9l5 6m0-6l-5 6" stroke="currentColor" stroke-width="2" fill="none"/></svg>',
  fs: '<svg viewBox="0 0 24 24"><path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>',
  x: '<svg viewBox="0 0 24 24"><path d="M6.4 5 12 10.6 17.6 5 19 6.4 13.4 12 19 17.6 17.6 19 12 13.4 6.4 19 5 17.6 10.6 12 5 6.4z"/></svg>',
  star: '<svg viewBox="0 0 24 24"><path d="M12 3.6l2.5 5.4 5.9.7-4.4 4 1.2 5.7L12 16.6 6.8 19.4 8 13.7 3.6 9.7l5.9-.7z"/></svg>',
};

const PROVIDERS = {
  ppv: { label: 'ppv.st', tag: 'PPV' },
  ss99: { label: 'StreamSports99', tag: 'SS99' },
  huhu: { label: 'HUHU Live TV', tag: 'HUHU' },
};

const state = {
  count: 4,
  layout: 'grid',
  ids: [],          // per-slot ref: 'ch:<id>' | 'ev:<id>' | ''
  active: 0,        // tile the picker fills
  presets: store.get('wallPresets', {}),
  favs: new Set(store.get('favs', [])),
  pickFilter: '',   // '' | 'ev' | 'fav' | provider key
  query: '',
  channels: [],
  sources: [],      // providers the server has switched on
  events: [],
};

// lean HLS config: six parallel streams share bandwidth and decode budget.
// maxBufferLength/maxBufferSize are ceilings, not targets — ppv.st and huhu
// play exactly as before, they just may buffer a little deeper under load.
const HLS_OPTS = {
  liveSyncDurationCount: 6,
  maxLiveSyncPlaybackRate: 1, // never fast-forward to the live edge
  maxBufferLength: 12,
  backBufferLength: 20,
  maxBufferSize: 40 * 1000 * 1000,
};

// StreamSports99 needs more room than the base config: its segments weigh
// 10-16 MB (above a tight size cap) and its ~60 s playlist window calls for
// the shorter 3-segment sync target (see app.js). Other sources are untouched.
const hlsOptsFor = (src) => src.startsWith('/ss/')
  ? { ...HLS_OPTS, liveSyncDurationCount: 3, maxBufferLength: 16, maxBufferSize: 56 * 1000 * 1000 }
  : HLS_OPTS;

const tiles = [];   // per-slot runtime objects (elements + hls + item)
const touch = matchMedia(TOUCH); // phones and tablets: native controls in each tile
let dragTile = -1;  // index of the tile being dragged (swap mode)

// test hook for browser E2E
window.__wall = state;

// ---------- state / URL ----------

function applyParams() {
  const p = new URLSearchParams(location.search);
  const saved = store.get('wall', null) || {};
  const l = p.get('l');
  if (l === 'featured' || l === 'grid') state.layout = l;
  else if (saved.layout === 'featured' || saved.layout === 'grid') state.layout = saved.layout;
  const t = Number(p.get('t'));
  if ([2, 4, 6].includes(t)) state.count = t;
  else if ([2, 4, 6].includes(saved.count)) state.count = saved.count;
  let ids = null;
  if (p.get('c') != null) ids = p.get('c').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 6);
  else if (Array.isArray(saved.ids)) ids = saved.ids;
  state.ids = Array.from({ length: state.count }, (_, i) => (ids && ids[i]) || '');
}

const persist = () => store.set('wall', { count: state.count, layout: state.layout, ids: state.ids });

function findRef(ref) {
  const [kind, ...rest] = String(ref).split(':');
  const id = rest.join(':');
  return kind === 'ev'
    ? state.events.find((e) => e.id === id)
    : state.channels.find((c) => c.id === id);
}

// ---------- grid & tiles ----------

function buildGrid() {
  // stop everything before tearing the tiles down
  for (const t of tiles) destroyTileHls(t);
  tiles.length = 0;

  const keep = state.ids.slice(0, state.count);
  state.ids = Array.from({ length: state.count }, (_, i) => keep[i] || '');
  if (state.active >= state.count) state.active = 0;

  els.grid.dataset.count = state.count;
  els.grid.classList.toggle('featured', state.layout === 'featured');
  els.grid.replaceChildren(...Array.from({ length: state.count }, (_, i) => makeTile(i)));
  syncSegs();
  renderSel();
  persist();
  hydrate();
}

function makeTile(i) {
  const tile = document.createElement('div');
  tile.className = 'tile empty';
  tile.dataset.i = i;
  tile.tabIndex = 0;

  const video = document.createElement('video');
  video.muted = true;               // autoplay policy: start silent, unmuting is a gesture
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  tile.append(video);

  const hint = document.createElement('div');
  hint.className = 'tile-empty-msg';
  hint.innerHTML = `<b>Tile ${i + 1}</b><span>${isMobile() ? 'Tap here, then tap a channel' : 'Drag a channel or event here'}</span>`;
  tile.append(hint);

  const label = document.createElement('div');
  label.className = 'tile-label';
  const nm = document.createElement('span');
  nm.className = 'nm';
  label.append(nm);
  tile.append(label);

  const ctl = document.createElement('div');
  ctl.className = 'tile-ctl';
  const audio = document.createElement('div');
  audio.className = 'tile-audio';
  const muteBtn = document.createElement('button');
  muteBtn.type = 'button';
  muteBtn.innerHTML = ICONS.mute;
  muteBtn.title = 'Unmute this tile';
  muteBtn.setAttribute('aria-label', muteBtn.title);
  const vol = document.createElement('input');
  vol.type = 'range';
  vol.min = '0'; vol.max = '1'; vol.step = '0.01'; vol.value = '1';
  vol.title = 'Volume';
  vol.setAttribute('aria-label', 'Tile volume');
  audio.append(muteBtn, vol);
  const fsBtn = document.createElement('button');
  fsBtn.type = 'button';
  fsBtn.innerHTML = ICONS.fs;
  fsBtn.title = 'Fullscreen tile';
  fsBtn.setAttribute('aria-label', fsBtn.title);
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.innerHTML = ICONS.x;
  closeBtn.title = 'Clear tile';
  closeBtn.setAttribute('aria-label', closeBtn.title);
  ctl.append(audio, fsBtn, closeBtn);
  tile.append(ctl);

  const statusEl = document.createElement('div');
  statusEl.className = 'tile-status';
  statusEl.dataset.kind = 'loading';
  statusEl.hidden = true;
  statusEl.innerHTML = `
    <div class="tile-spin"></div>
    <div class="tile-err">
      <p class="tile-err-msg">Stream unavailable.</p>
      <div class="err-actions">
        <button class="btn tile-retry" type="button">Retry</button>
        <button class="btn ghost tile-drop" type="button">Clear</button>
      </div>
    </div>`;
  tile.append(statusEl);

  const t = { tile, video, hint, nm, muteBtn, vol, fsBtn, closeBtn, statusEl,
    hls: null, ref: null, item: null, backoff: 0, retryTimer: null, userPaused: false };
  tiles.push(t);

  // selection: the picker fills the selected tile
  tile.addEventListener('click', () => { state.active = i; renderSel(); });
  tile.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); state.active = i; renderSel(); }
  });
  video.addEventListener('dblclick', () => { if (!video.controls) toggleTileFs(t); });
  trackPauses(video, () => t.userPaused, (v) => { t.userPaused = v; });

  // per-tile audio
  muteBtn.onclick = (e) => { e.stopPropagation(); setTileMuted(t, !t.video.muted); };
  vol.addEventListener('input', (e) => {
    e.stopPropagation();
    t.video.volume = Number(vol.value);
    if (t.video.muted && Number(vol.value) > 0) setTileMuted(t, false);
  });
  vol.addEventListener('click', (e) => e.stopPropagation());
  fsBtn.onclick = (e) => { e.stopPropagation(); toggleTileFs(t); };
  closeBtn.onclick = (e) => { e.stopPropagation(); clearTile(i); };

  t.retryBtn = statusEl.querySelector('.tile-retry');
  t.dropBtn = statusEl.querySelector('.tile-drop');
  t.retryBtn.onclick = (e) => { e.stopPropagation(); t.backoff = 0; startTile(i); };
  t.dropBtn.onclick = (e) => { e.stopPropagation(); clearTile(i); };

  // drag & drop: picker rows drop in, tiles swap with each other
  tile.draggable = !touch.matches; // a drag would fight the native controls
  tile.addEventListener('dragstart', (e) => {
    if (!t.ref) { e.preventDefault(); return; }
    dragTile = i;
    e.dataTransfer.setData('text/plain', t.ref);
    e.dataTransfer.effectAllowed = 'move';
  });
  tile.addEventListener('dragend', () => { dragTile = -1; tile.classList.remove('dragover'); });
  tile.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = dragTile < 0 ? 'copy' : dragTile === i ? 'none' : 'move';
    tile.classList.add('dragover');
  });
  tile.addEventListener('dragleave', () => tile.classList.remove('dragover'));
  tile.addEventListener('drop', (e) => {
    e.preventDefault();
    tile.classList.remove('dragover');
    const ref = e.dataTransfer.getData('text/plain');
    if (!ref) return;
    if (dragTile >= 0 && dragTile !== i) swapTiles(dragTile, i);
    else if (dragTile < 0) assign(i, ref);
    dragTile = -1;
  });

  return tile;
}

function setTileMuted(t, m) {
  t.video.muted = m;
  t.muteBtn.innerHTML = m ? ICONS.mute : ICONS.vol;
  t.muteBtn.title = m ? 'Unmute this tile' : 'Mute this tile';
}

function renderSel() {
  for (const t of tiles) t.tile.classList.toggle('sel', Number(t.tile.dataset.i) === state.active);
}

function toggleTileFs(t) {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else t.tile.requestFullscreen?.().catch(() => toast('Fullscreen is not available here', true));
}

function setStatus(i, kind, msg) {
  const t = tiles[i];
  if (!t) return;
  t.video.controls = touch.matches && !!t.item && kind !== 'error'; // no player under a message
  t.statusEl.hidden = !kind;
  if (kind) t.statusEl.dataset.kind = kind;
  if (kind === 'error') t.statusEl.querySelector('.tile-err-msg').textContent = msg || 'Stream unavailable.';
}

// ---------- playback per tile ----------

function assign(i, ref, { select = true, silent = false } = {}) {
  const t = tiles[i];
  if (!t || !ref) return;
  const item = findRef(ref);
  state.ids[i] = ref;
  persist();
  if (select) { state.active = i; renderSel(); }
  if (!item) {
    // not (yet) in the lineup: keep the ref so a later refresh can fill it
    stopTile(i);
    t.ref = ref; t.item = null;
    t.hint.hidden = true;
    const off = state.sources.length && !state.sources.includes(String(ref).split(':')[1]);
    t.nm.textContent = off ? 'Source switched off' : 'Waiting for lineup…';
    if (!silent) toast('That stream is not in the lineup yet — it will start when it appears', true);
    setStatus(i, 'error', off ? 'This source is switched off.' : 'Not in the lineup right now.');
    return;
  }
  stopTile(i);
  t.ref = ref;
  t.item = item;
  t.hint.hidden = true;
  t.nm.textContent = item.name;
  t.backoff = 0;
  t.userPaused = false;
  startTile(i);
}

function startTile(i) {
  const t = tiles[i];
  if (!t?.item?.sources?.length) return;
  clearTimeout(t.retryTimer);
  destroyTileHls(t);
  setStatus(i, 'loading');
  const src = t.item.sources[0]?.url;
  clearTimeout(t.earlyTimer);
  t.earlyTimer = setTimeout(() => tileWhy(i, 'loading', ' Still trying…'), EARLY_MS);
  const hls = new Hls(hlsOptsFor(src));
  t.hls = hls;
  hls.loadSource(src);
  hls.attachMedia(t.video);
  hls.on(Hls.Events.FRAG_BUFFERED, () => {
    t.backoff = 0;
    setStatus(i, null);
    if (shouldResume(t.video, t.userPaused)) t.video.play().catch(() => {});
  });
  hls.on(Hls.Events.ERROR, (_e, d) => { if (d.fatal) tileFatal(i); });
  if (!t.userPaused) t.video.play().catch(() => {});
}

// put the reason on a tile that is still in the given state when the answer comes
async function tileWhy(i, kind, more = '') {
  const t = tiles[i], item = t?.item;
  if (!item) return;
  const text = await askWhy(item.sources[0].url, item.kind === 'event' ? item.start : 0);
  if (tiles[i] !== t || t.item !== item || t.statusEl.hidden || t.statusEl.dataset.kind !== kind) return;
  if (text) setStatus(i, 'error', text + more);
  else if (more) { clearTimeout(t.earlyTimer); t.earlyTimer = setTimeout(() => tileWhy(i, kind, more), AGAIN_MS); }
}

// per-tile resilience: two spaced retries, then a visible error + retry button
function tileFatal(i) {
  const t = tiles[i];
  if (!t) return;
  if (t.backoff >= 2) {
    setStatus(i, 'error', 'Stream unavailable. The source may have ended.');
    clearTimeout(t.earlyTimer);
    tileWhy(i, 'error');
    return;
  }
  const delay = 1200 * 2 ** t.backoff++;
  setStatus(i, 'loading');
  t.retryTimer = setTimeout(() => startTile(i), delay);
}

function stopTile(i) {
  const t = tiles[i];
  if (!t) return;
  clearTimeout(t.retryTimer);
  clearTimeout(t.earlyTimer);
  destroyTileHls(t);
  setStatus(i, null);
}

function clearTile(i) {
  const t = tiles[i];
  if (!t) return;
  stopTile(i);
  t.ref = null;
  t.item = null;
  state.ids[i] = '';
  persist();
  t.hint.hidden = false;
  t.video.controls = false;
  t.nm.textContent = '';
  try { t.video.pause(); t.video.removeAttribute('src'); t.video.load(); } catch { /* detached */ }
}

function swapTiles(a, b) {
  const refA = state.ids[a], refB = state.ids[b];
  if (!refA && !refB) return;
  if (!refB) { // move a into the empty b
    clearTile(a);
    assign(b, refA, { select: false });
    return;
  }
  if (!refA) { clearTile(b); assign(a, refB, { select: false }); return; }
  clearTile(a);
  clearTile(b);
  assign(a, refB, { select: false });
  assign(b, refA, { select: false });
}

function destroyTileHls(t) {
  if (t.hls) { try { t.hls.destroy(); } catch { /* already gone */ } t.hls = null; }
}

// fill tiles whose ref exists in state.ids but whose data has not resolved yet
function hydrate() {
  state.ids.forEach((ref, i) => {
    if (ref && tiles[i] && !tiles[i].item) assign(i, ref, { select: false, silent: true });
  });
}

// ---------- toolbar ----------

function syncSegs() {
  for (const b of els.countSeg.querySelectorAll('button')) b.classList.toggle('on', Number(b.dataset.count) === state.count);
  for (const b of els.layoutSeg.querySelectorAll('button')) b.classList.toggle('on', b.dataset.layout === state.layout);
}

els.countSeg.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-count]');
  if (!b) return;
  state.count = Number(b.dataset.count);
  buildGrid();
});
els.layoutSeg.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-layout]');
  if (!b || b.dataset.layout === state.layout) return;
  state.layout = b.dataset.layout;
  buildGrid();
});

els.muteAllBtn.onclick = () => {
  const anyOpen = tiles.some((t) => t.ref && !t.video.muted);
  for (const t of tiles) if (t.ref) setTileMuted(t, true);
  toast(anyOpen ? 'All tiles muted' : 'All tiles are already muted');
};

els.shareBtn.onclick = () => {
  const u = new URL('/wall', location.origin);
  u.searchParams.set('l', state.layout);
  u.searchParams.set('t', String(state.count));
  const c = state.ids.filter(Boolean).join(',');
  if (c) u.searchParams.set('c', c);
  navigator.clipboard?.writeText(u.href).then(() => toast('Wall link copied'), () => toast('Copy failed', true));
};

els.saveBtn.onclick = () => {
  const name = (prompt('Preset name', 'My wall') || '').trim().slice(0, 24);
  if (!name) return;
  state.presets[name] = { count: state.count, layout: state.layout, ids: state.ids.filter(Boolean) };
  store.set('wallPresets', state.presets);
  renderPresets();
  toast(`Preset “${name}” saved`);
};

function renderPresets() {
  const names = Object.keys(state.presets).sort((a, b) => a.localeCompare(b));
  if (!names.length) {
    els.presets.replaceChildren();
    const hint = document.createElement('span');
    hint.className = 'presets-empty';
    hint.textContent = 'None saved yet — arrange tiles, then “Save preset”.';
    els.presets.append(hint);
    return;
  }
  els.presets.replaceChildren(...names.map((n) => {
    const chip = document.createElement('span');
    chip.className = 'preset-chip';
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = n;
    b.title = `Apply “${n}”`;
    b.onclick = () => applyPreset(n);
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'x';
    x.textContent = '×';
    x.title = `Delete “${n}”`;
    x.setAttribute('aria-label', x.title);
    x.onclick = () => { delete state.presets[n]; store.set('wallPresets', state.presets); renderPresets(); };
    chip.append(b, x);
    return chip;
  }));
}

function applyPreset(name) {
  const p = state.presets[name];
  if (!p) return;
  state.count = [2, 4, 6].includes(p.count) ? p.count : 4;
  state.layout = p.layout === 'featured' ? 'featured' : 'grid';
  state.ids = Array.isArray(p.ids) ? [...p.ids] : [];
  buildGrid();
  toast(`Preset “${name}” applied`);
}

// ---------- picker panel ----------

const PICK_FILTERS = [
  ['', 'All'], ['ev', 'Events'], ['fav', '★ Favorites'],
  ['ppv', 'ppv.st'], ['ss99', 'StreamSports99'], ['huhu', 'HUHU'],
];
const PICK_CAP = 400;

function renderPickChips() {
  els.pickChips.replaceChildren(...PICK_FILTERS.filter(([key]) => !PROVIDERS[key] || state.sources.includes(key)).map(([key, label]) => {
    const b = document.createElement('button');
    b.className = 'chip' + (state.pickFilter === key ? ' on' : '');
    b.textContent = label;
    b.onclick = () => { state.pickFilter = key; renderPickChips(); renderPickList(); };
    return b;
  }));
}

function pickRows() {
  const q = state.query.toLowerCase();
  const match = (it) => !q || it.name.toLowerCase().includes(q);
  const rows = [];
  const favChannels = () => state.channels.filter((c) => state.favs.has(c.id));
  const provChannels = (key) => state.channels.filter((c) => c.src === key);

  if (state.pickFilter === 'fav') {
    rows.push(...favChannels().map((c) => ({ item: c, kind: 'ch' })));
  } else if (PICK_FILTERS.some(([k]) => k === state.pickFilter && k && k !== 'ev')) {
    rows.push(...provChannels(state.pickFilter).map((c) => ({ item: c, kind: 'ch' })));
  } else {
    // '' and 'ev': live/soon events first, then the rest of the lineup
    const t = Date.now() / 1000;
    const evs = state.events.filter(match).sort((a, b) => {
      const la = a.state === 'live' || t >= a.start ? 0 : 1;
      const lb = b.state === 'live' || t >= b.start ? 0 : 1;
      return la - lb || (a.start || 0) - (b.start || 0);
    });
    rows.push(...evs.map((e) => ({ item: e, kind: 'ev' })));
    if (state.pickFilter === '') {
      rows.push(...(state.query ? state.channels.filter(match) : favChannels()).map((c) => ({ item: c, kind: 'ch' })));
    }
  }
  return rows;
}

function renderPickList() {
  const rows = pickRows();
  const frag = document.createDocumentFragment();

  if (!state.channels.length && !state.events.length) {
    const d = document.createElement('div');
    d.className = 'empty';
    d.innerHTML = '<b>Loading lineup…</b>';
    frag.append(d);
    els.pickList.replaceChildren(frag);
    return;
  }
  if (!rows.length) {
    const d = document.createElement('div');
    d.className = 'empty';
    d.innerHTML = '<b>Nothing matches</b>';
    frag.append(d);
  } else {
    const cap = Math.min(rows.length, PICK_CAP);
    for (const { item, kind } of rows.slice(0, cap)) frag.append(pickRow(item, kind));
    if (rows.length > cap) {
      const d = document.createElement('div');
      d.className = 'pick-cap';
      d.textContent = `Showing ${cap} of ${rows.length} — type to narrow it down`;
      frag.append(d);
    }
  }
  els.pickList.replaceChildren(frag);
}

function pickRow(item, kind) {
  const ref = (kind === 'ev' ? 'ev:' : 'ch:') + item.id;
  const row = document.createElement('div');
  row.className = 'row';
  row.dataset.ref = ref;
  row.tabIndex = 0;
  row.setAttribute('role', 'button');
  row.draggable = true;

  const line = document.createElement('div');
  line.className = 'row-line';
  row.append(line);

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
  const provLabel = PROVIDERS[item.src]?.label || '';
  const g = item.group || '';
  const base = provLabel && !g.toLowerCase().includes(provLabel.toLowerCase())
    ? provLabel + ' · ' + g
    : g;
  const t = Date.now() / 1000;
  sub.textContent = kind === 'ev'
    ? [item.category, item.state === 'live' || t >= item.start ? 'live now' : 'upcoming'].filter(Boolean).join(' · ')
    : [base, item.sources.length > 1 ? `${item.sources.length} sources` : ''].filter(Boolean).join(' · ');
  meta.append(name, sub);
  line.append(meta);

  if (kind === 'ev' && (item.state === 'live' || t >= item.start)) {
    const b = document.createElement('span');
    b.className = 'badge-live';
    b.textContent = 'LIVE';
    line.append(b);
  }

  const star = document.createElement('button');
  const isFav = state.favs.has(item.id);
  star.className = 'row-star' + (isFav ? ' on' : '');
  star.innerHTML = ICONS.star;
  star.title = isFav ? 'Remove from favorites' : 'Add to favorites';
  star.setAttribute('aria-label', star.title);
  star.onclick = (e) => {
    e.stopPropagation();
    if (state.favs.has(item.id)) state.favs.delete(item.id); else state.favs.add(item.id);
    store.set('favs', [...state.favs]);
    renderPickList();
  };
  line.append(star);

  row.ondragstart = (e) => {
    e.dataTransfer.setData('text/plain', ref);
    e.dataTransfer.effectAllowed = 'copy';
  };
  row.onclick = () => {
    assign(state.active, ref);
    // advance so a burst of clicks fills the wall in order
    state.active = (state.active + 1) % state.count;
    renderSel();
  };
  row.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); row.click(); } };
  return row;
}

function setPickerOpen(open) {
  els.wallMain.classList.toggle('panel-closed', !open);
  els.pickToggle.textContent = open ? '\u203A' : '\u2039';
  els.pickToggle.title = open ? 'Hide channel picker' : 'Show channel picker';
  store.set('wallPanel', open ? 'open' : 'closed');
}
els.pickToggle.onclick = () => setPickerOpen(els.wallMain.classList.contains('panel-closed'));

els.pickSearch.addEventListener('input', () => { state.query = els.pickSearch.value.trim(); renderPickList(); });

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
    if (PROVIDERS[state.pickFilter] && !state.sources.includes(state.pickFilter)) state.pickFilter = '';
    renderPickChips();
  }
  if (e.status === 'fulfilled') state.events = e.value.events || [];
  hydrate();       // resolve any tiles that were waiting for the lineup
  renderPickList();
}

function toast(msg, isErr = false) {
  const t = document.createElement('div');
  t.className = 'toast' + (isErr ? ' err' : '');
  t.textContent = msg;
  els.toasts.append(t);
  setTimeout(() => t.remove(), 3200);
}

// ---------- boot ----------

if (isMobile()) $('.picker-hint').textContent = 'Tap a tile, then tap a channel to play it there. Each tile has its own sound.';
applyParams();
buildGrid();
renderPresets();
renderPickChips();
renderPickList();
setPickerOpen(store.get('wallPanel', 'open') !== 'closed');
refresh();
autoRefresh(refresh);
