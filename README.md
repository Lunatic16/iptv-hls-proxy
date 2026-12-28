<h1 align="center">📺 Live IPTV</h1>

<p align="center">
  <strong>ppv.st · StreamSports99 · HUHU.TO — one server, three ways to watch</strong><br>
  A modern web viewer, M3U/XMLTV playlists for IPTV apps, and a Stremio addon,<br>
  all backed by a local HLS proxy that makes every source just work.
</p>

<p align="center">
  <img alt="Node" src="https://img.shields.io/badge/node-24%2B-339933?logo=node.js&logoColor=white">
  <img alt="Docker" src="https://img.shields.io/badge/docker-ready-2496ED?logo=docker&logoColor=white">
  <img alt="tests" src="https://img.shields.io/badge/tests-61%20passing-brightgreen">
  <img alt="npm audit" src="https://img.shields.io/badge/npm%20audit-0%20vulnerabilities-brightgreen">
  <img alt="no build step" src="https://img.shields.io/badge/build%20step-none-orange">
</p>

---

## Screenshots

| Web viewer — 24/7 channels | Events with live badges |
|---|---|
| ![Web viewer](docs/screenshots/viewer.png) | ![Events](docs/screenshots/events.png) |
| **Multiview wall** — 4 live tiles | **Playlists & EPG** with QR codes |
| ![Multiview wall](docs/screenshots/wall-grid.png) | ![Playlists dialog](docs/screenshots/playlists.png) |

## Why

Live sources like ppv.st, StreamSports99 and huhu.to each come with their own quirks: token-locked playlists, referer checks, WebP-wrapped segments, plain-http upstreams, CDN origins that throttle or serve junk mid-stream. This project wraps all three behind **one Express server** that speaks to players and viewers in three standard dialects:

1. **Web viewer** (`/`) — a dark app-style interface with a pinned player, a browsing sidebar and a multiview wall (`/wall`).
2. **M3U playlists + XMLTV EPG** (`/playlist.m3u8`, `/epg.xml`) — plug the lineup into TiviMate, OTT Navigator, VLC, ...
3. **Stremio addon** (`/manifest.json` + catalog / meta / stream) — the classic protocol.

Everything is proxied locally (`/p`, `/ss`, `/hu`) so the headers each CDN wants are added and the odd segment formats are unwrapped before they reach your player.

## Quick start

```bash
git clone <this-repo> && cd <repo>
npm install
npm start            # → http://127.0.0.1:7000
npm test             # 61 tests, no network needed
```

### Docker

```bash
docker build -t ppv-iptv .
docker run --rm -p 7000:7000 ppv-iptv

# or with Compose (adds restart policy + healthcheck):
docker compose up -d --build
```

The image is `node:24-alpine`, production dependencies only (~94 packages), runs as the non-root `node` user, ships a built-in `HEALTHCHECK` against `/healthz` and shuts down cleanly on `SIGTERM`. Behind a reverse proxy, set `BASE_URL` so playlist and stream URLs use the public origin:

```bash
docker run -d -p 7000:7000 -e BASE_URL=https://tv.example.com ppv-iptv
```

## What you get

### Web viewer

![Collapsed panel — full-width video](docs/screenshots/viewer-collapsed.png)

Dark, responsive app shell with a single accent color: player on the left, browsing sidebar on the right; on phones the player stays pinned on top while the list scrolls beneath it.

- **24/7 and Events tabs** with live counts; your last tab and filters are remembered. The idle player offers a **Resume** button — nothing autoplays on load.
- **Source gate** on 24/7: pick **ppv.st**, **StreamSports99** or **HUHU Live TV** first (cards show channel/multi-source counts), then browse with a "change source" row to switch. Search spans all providers at once so it never dead-ends.
- **Multi-source everywhere**: rows with several feeds show an inline "N ▾" expander listing each feed as a chip (HD/SD, camera feeds, variants) — tune straight into any feed; the same chips live in the player's Sources bar.
- **Channel browsing**: numbered rows, group chips with counts, ★ favorites, live search (Enter plays the first match), the playing row is highlighted and scrolled into view.
- **Event browsing**: thumbnails, categories, LIVE badges or in-place countdowns, sticky Live Now / Starting Soon / Later Today / Tomorrow / Upcoming sections, Live-only toggle.
- **Player**: previous/next, play/pause, stop, volume, quality, picture-in-picture, fullscreen; click to pause, double-click for fullscreen; controls float and auto-hide.
- **Collapsible panel**: the chevron button (or `B`) hides the whole sidebar for full-width video — the choice is remembered.
- **Resilient playback**: auto-retry with exponential backoff, automatic hop to the next failing feed, error overlay; playback never fast-forwards to catch the live edge; fatal decode errors recover via one position-preserving restart, then a feed hop.
- **Keyboard**: `↑`/`↓` zap, Space play/pause, `F` fullscreen, `M` mute; scroll position survives background refreshes.

### Multiview wall (`/wall`)

- **2 / 4 / 6 tiles**, **Grid** or **Featured** layout, per-tile mute + volume so several streams can play sound at once, "Mute all" in one click.
- **Drag-and-drop** from the picker onto tiles; tile-to-tile drag swaps; click-to-fill advances so a burst of clicks builds the wall in order.
- **Presets** saved under a name; your current wall is remembered across visits; **shareable URLs** (`/wall?l=featured&t=6&c=ch:...,ev:...`) restore the exact wall anywhere.
- Parallel streams use a lean HLS config (small buffers, no live-edge catch-up) so six streams don't fight each other.

### Playlist & EPG engine

- **M3U**, regenerated on every request: `/playlist-247.m3u8`, `/playlist-events.m3u8`, `/playlist.m3u8` — each entry carries `tvg-id` / `tvg-logo` / `group-title`, the header points at the EPG, and entries ride the proxy so players get the same treatment as the viewer.
- **Filters**: `?group=Turkey&group=Germany` (24/7), `?cat=Football` (events). The viewer's **Playlists dialog** builds these URLs with copy buttons and **QR codes** for phone setup.
- **XMLTV EPG** at `/epg.xml`: real start/end times for events, real guide data for huhu channels, placeholder programmes otherwise.
- **Event lifecycle is computed at request time, never stored**: `upcoming → live → ended`; ended events linger only in the EPG and are pruned by a background sweep.

### StreamSports99 stability

The cdnlivetv origin intermittently answers **HTTP 200 with junk bodies**, **re-signs its whole segment window** after hiccups, and holds only ~6×10 s of playlist. Four `/ss/`-only fixes (ppv.st and huhu paths untouched):

1. **Playlist validation + stale bridging** — junk bodies are treated as failures; the route retries, then serves the last good playlist for up to 30 s (a repeat playlist is legal HLS).
2. **Sequence-stable URLs** — the first URL served per `MEDIA-SEQUENCE` is reused for that sequence, so hls.js never sees the URL change that triggers a fatal reload.
3. **Junk-segment guard** (`lib/segcache.js`) — HTML/error pages are never cached or served; failed fetches retry once; the 3 newest segments are prefetched.
4. **Player-side** — `/ss/` uses a 3-segment sync target so it never rides the sliding edge with zero cushion; backoff retries clear the media element's sticky error state.

The same cache also **prefetches the newest two segments** for `/hu/` and `/ss/` on every playlist poll: those origins throttle each connection to ~2 MB/s while a segment weighs 10–16 MB — sequential downloads would starve. Not applied to ppv.st (one concurrent stream per IP).

## Stremio addon

- App: `stremio://<host>/manifest.json`
- Web: `https://web.stremio.com/#/addons?addon=<url-encoded manifest URL>`
- Local: paste `http://127.0.0.1:7000/manifest.json` into the addon search box.

The protocol (`/manifest.json`, `/catalog/...`, `/meta/...`, `/stream/...`) is hand-written in `lib/router.js` — no `stremio-addon-sdk`, whose old bundled router pulled vulnerable transitive deps. Extras ride in the path per the Stremio convention. Stremio fetches streams itself, so the addon must be reachable from your device — put it behind an HTTPS tunnel for remote use.

## Sources

| Source | What it provides | Notes |
|---|---|---|
| **ppv.st** (default) | live + upcoming events, 24/7 channels, categories | wasm embed-bridge resolver, `/p/` proxy, 1080p verified; multi-feed events (main/SD, Home/Away, SkyCast); `ENABLE_PPV=0` if the CDN blocks your IP |
| **StreamSports99** | events with channels, online 24/7 channels | public cdnlivetv API; tokenised m3u8 decoded by `lib/ss99.js`, `/ss/` proxy; `ENABLE_SS99=0` if its servers are down |
| **HUHU.TO Live TV** | ~10k channels, 17 countries, full EPG | public mhub addon; variants grouped into one entry with switchable sources; `/hu/` re-resolves on token expiry |

## Endpoints

| Path | What |
|---|---|
| `/` · `/wall` | web viewer · multiview wall |
| `/playlist.m3u8` · `/playlist-247.m3u8` · `/playlist-events.m3u8` · `/epg.xml` | M3U + XMLTV feeds |
| `/api/channels.json` · `/api/events.json` | JSON feeds behind the viewer |
| `/api/why?src=<playlist path>` | why that stream just failed, if its source said so |
| `/manifest.json` · `/catalog/...` · `/meta/...` · `/stream/...` | Stremio protocol |
| `/p/...` · `/ss/...` · `/hu/...` | HLS proxies (ppv.st / ss99 / huhu) |
| `/qr?u=<url>` · `/healthz` | QR codes · health/lifecycle report |

## Configuration

| var | default | meaning |
|---|---|---|
| `PORT` | `7000` | listen port |
| `BASE_URL` | derived from request `Host` / `X-Forwarded-*` | public origin used in playlist/stream URLs |
| `ENABLE_PPV` | `1` | set to `0` to hide the ppv.st catalogs/sources |
| `ENABLE_SS99` | `1` | set to `0` to leave StreamSports99 out everywhere (viewer, wall, playlists, EPG, Stremio) and make no requests to its servers |
| `HUHU_CHECK` | `1` | HUHU channels are checked in the background, popular ones first; sources that fail twice, at least 10 minutes apart, are hidden until they work again. Set to `0` to check nothing and show every channel |
| `PRE_START_MINUTES` | `15` | events go "live" this many minutes before their listed start |
| `POST_END_GRACE_MINUTES` | `30` | events stay "live" this long after their listed end |
| `RETENTION_HOURS` | `24` | ended events linger in the EPG this long, then a sweep prunes them |
| `STUB_RESOLVE` | unset | if set, the resolver returns a fixed fake URL (smoke testing) |

## Project layout

```
server.js          Express app: routes, proxies, playlist/EPG endpoints, static viewer
lib/
  api.js           ppv.st catalogue client (cached)
  resolve.js/.mjs  ppv.st stream resolver (drives the site's own wasm bridge)
  ss99.js          StreamSports99 API + token decode + /ss/ proxy router
  huhu.js          HUHU catalog + EPG + /hu/ proxy router
  proxy.js         /p/ proxy: header fixing, WebP-wrapper strip, one-stream-per-IP retry
  segcache.js      bounded segment cache + prefetch (/hu/, /ss/)
  keep.js          last complete list per source: served (6 h at most) while a source fails, stalls or returns under half
  why.js           remembers why a stream failed, for the viewer and the wall
  engine.js        playlist & EPG generation, event lifecycle, retention sweep
  m3u.js / epg.js  M3U / XMLTV writers
  addon.js         catalog/meta/stream handlers for the Stremio protocol
  router.js        hand-written Stremio HTTP protocol layer
public/            no-build ES-module web viewer + multiview wall (hls.js from CDN)
test/              61 tests, run offline (`npm test`)
docs/              design/research notes (see below)
spike/             resolver reverse-engineering captures (not part of the runtime)
```

## Design & research notes

- [docs/BRIEF.md](docs/BRIEF.md) — the original recon brief: ppv.st catalogue API, playback chain, segment quirks
- [docs/PROXY_NOTES.md](docs/PROXY_NOTES.md) — the proxy design constraints (streaming pipe, wrapper strip, expiry handling)
- [docs/FINDINGS.md](docs/FINDINGS.md) — how the ppv.st /fetch bridge was reverse-engineered (wasm protocol, TLS fingerprint gotcha)

## Known limitation

The ppv.st resolver depends on the site's embed bridge (`/fetch` on the host in the API's `iframe` URLs, now `streamer.st`); the wire format is reverse-engineered and may change — if it does, ppv.st streams fail while catalogs keep working. Some huhu/ss99 upstreams are simply dead at any given moment; pick another source of the same channel.

**Disclaimer**: this is a personal-use client for publicly advertised APIs. Respect the terms of service (and the law) of your jurisdiction and of every upstream provider.
