// Phone/tablet behaviour shared by the player and the wall. The query is the
// same one the stylesheets use for their small-screen layout.
export const MOBILE = '(max-width: 900px), (max-height: 500px) and (pointer: coarse)';
export const isMobile = () => matchMedia(MOBILE).matches;

// Phones and tablets play with the browser's own video controls. Decided by
// touch, not width: a narrow desktop window keeps the desktop controls.
export const TOUCH = '(pointer: coarse)';

// Native controls only tell us about a pause through the video's event. These
// are not the viewer's: end of stream, page in the background, source torn down.
export const isUserPause = (video, hidden) => !video.ended && !hidden && video.readyState > 0;

// Remembers the viewer's own pauses (get/set hold the flag) and keeps the video
// going when the iPhone's full screen player closes. iOS pauses it then, just
// before or just after webkitendfullscreen: a pause that close to the event is
// iOS's and is undone, an older one was the viewer's and stays.
export const FS_PAUSE_MS = 1000;
export const PLAY_RETRY_MS = 300;
export function trackPauses(video, get, set, doc = document) {
  let pausedAt = -Infinity;
  let fsClosedAt = -Infinity;
  let retry = null;
  const canPlay = () => video.paused && !video.ended && video.readyState > 0;
  const resume = () => {
    set(false);
    clearTimeout(retry);
    video.play().catch(() => {
      clearTimeout(retry);
      retry = setTimeout(() => { if (canPlay() && !get()) video.play().catch(() => {}); }, PLAY_RETRY_MS);
    });
  };
  video.addEventListener('play', () => set(false));
  video.addEventListener('pause', () => {
    if (!video.controls || !isUserPause(video, doc.hidden)) return;
    if (Date.now() - fsClosedAt < FS_PAUSE_MS) { if (canPlay()) resume(); return; }
    pausedAt = Date.now();
    set(true);
  });
  video.addEventListener('webkitendfullscreen', () => {
    if (!video.controls) return;
    if (get() && Date.now() - pausedAt >= FS_PAUSE_MS) return; // paused in full screen: leave it
    fsClosedAt = Date.now();
    if (canPlay()) resume();
  });
}

// AirPlay (iPhone and iPad). hls.js feeds the video through ManagedMediaSource,
// which cannot be sent to a TV, so it switches AirPlay off. Safari offers it
// again once the plain playlist is listed as a second source: the TV plays that.
export function offerAirplay(video, src) {
  if (!video.controls || !('webkitCurrentPlaybackTargetIsWireless' in video)) return;
  if (!video.querySelector('source')) return; // hls.js only adds one for ManagedMediaSource
  const alt = video.ownerDocument.createElement('source');
  alt.type = 'application/vnd.apple.mpegurl';
  alt.src = src;
  video.appendChild(alt);
  video.disableRemotePlayback = false;
}
export const onAirplay = (video) => !!video.webkitCurrentPlaybackTargetIsWireless;

// Calls back when playback has really returned from the TV: changing channel
// can drop the connection for a moment.
export const AIRPLAY_END_MS = 1000;
export function watchAirplay(video, onEnd) {
  let was = false;
  let timer = null;
  video.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', () => {
    clearTimeout(timer);
    if (onAirplay(video)) { was = true; return; }
    if (was) timer = setTimeout(() => { was = false; onEnd(); }, AIRPLAY_END_MS);
  });
}

// Restart a video that stopped by itself (source flap), never a paused one.
export const shouldResume = (video, userPaused) => video.paused && !userPaused;

// How many rows of a long list to draw: everything on desktop, batches on
// phones. A new filter starts over; a background refresh keeps what is shown.
export const BATCH = 100;
export function rowsToShow(prev, key, mobile) {
  if (!mobile) return { key, n: Infinity };
  return prev.key === key && prev.n !== Infinity ? prev : { key, n: BATCH };
}

// Lineup refresh (about 2.7 MB): every 45 s on desktop; on phones every 3 min
// and not at all while the page is in the background.
export const REFRESH_MS = 45000;
export const MOBILE_REFRESH_MS = 180000;
export const refreshDue = ({ mobile, hidden, age }) => !mobile || (!hidden && age >= MOBILE_REFRESH_MS);

export function autoRefresh(refresh) {
  let last = Date.now();
  const tick = () => {
    if (!refreshDue({ mobile: isMobile(), hidden: document.hidden, age: Date.now() - last })) return;
    last = Date.now();
    refresh();
  };
  setInterval(tick, REFRESH_MS);
  // back in the foreground: catch up straight away if the lineup is old
  document.addEventListener('visibilitychange', () => { if (isMobile()) tick(); });
}
