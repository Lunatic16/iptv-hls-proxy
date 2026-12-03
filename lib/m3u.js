'use strict';
// Pure M3U renderers for the playlist engine: no I/O, fully testable.

const esc = (s) => String(s ?? '').replace(/"/g, "'");

// items: [{ tvgId, tvgName, logo, group, title, url }]
function renderM3u({ tvgUrl = '', items = [] } = {}) {
  const head = tvgUrl ? `#EXTM3U x-tvg-url="${esc(tvgUrl)}"` : '#EXTM3U';
  const lines = [head];
  for (const it of items) {
    const attrs = [
      `tvg-id="${esc(it.tvgId || '')}"`,
      `tvg-name="${esc(it.tvgName || it.title || '')}"`,
      it.logo ? `tvg-logo="${esc(it.logo)}"` : '',
      `group-title="${esc(it.group || 'Live')}"`,
    ].filter(Boolean).join(' ');
    lines.push(`#EXTINF:-1 ${attrs},${esc(it.title || '')}`);
    lines.push(it.url);
  }
  return lines.join('\n') + '\n';
}

// Keep only items whose `key` matches one of `values` (case-insensitive; empty values = keep all).
function filterBy(items, key, values) {
  const set = new Set((values || []).map((v) => String(v).trim().toLowerCase()).filter(Boolean));
  if (!set.size) return items;
  return items.filter((it) => set.has(String(it[key] || '').trim().toLowerCase()));
}

module.exports = { renderM3u, filterBy };
