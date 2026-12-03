'use strict';
// Pure XMLTV EPG renderer: no I/O, fully testable.

const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// epoch ms -> "YYYYMMDDHHMMSS +0000" (XMLTV UTC date form)
function xmltvTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return d.getUTCFullYear() + p(d.getUTCMonth() + 1) + p(d.getUTCDate())
    + p(d.getUTCHours()) + p(d.getUTCMinutes()) + p(d.getUTCSeconds()) + ' +0000';
}

// channels: [{ tvgId, name, logo, programmes: [{ title, desc, category, start(ms), stop(ms) }] }]
function renderEpg(channels) {
  const out = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<tv generator-info-name="ppv-iptv">',
  ];
  for (const ch of channels) {
    out.push(`  <channel id="${esc(ch.tvgId)}"><display-name>${esc(ch.name)}</display-name>${ch.logo ? `<icon src="${esc(ch.logo)}"/>` : ''}</channel>`);
  }
  for (const ch of channels) {
    for (const p of ch.programmes || []) {
      out.push(`  <programme channel="${esc(ch.tvgId)}" start="${xmltvTime(p.start)}" stop="${xmltvTime(p.stop)}">`);
      out.push(`    <title lang="en">${esc(p.title)}</title>`);
      if (p.desc) out.push(`    <desc lang="en">${esc(p.desc)}</desc>`);
      if (p.category) out.push(`    <category lang="en">${esc(p.category)}</category>`);
      out.push('  </programme>');
    }
  }
  out.push('</tv>');
  return out.join('\n') + '\n';
}

module.exports = { renderEpg, xmltvTime, esc };
