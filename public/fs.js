// Fullscreen for both pages. Desktop, Android and iPad can put any element on
// screen; iPhone Safari only has webkitEnterFullscreen on the <video> itself
// (native player, and only once the stream's metadata has loaded).
// Restart a video that stopped by itself (source flap), but never one the
// viewer paused, nor one paused in the iPhone's native player.
export const shouldResume = (video, userPaused) => video.paused && !userPaused && !video.webkitDisplayingFullscreen;

export async function toggleFullscreen(el, video, onFail, doc = document) {
  try {
    if (doc.fullscreenElement) { await doc.exitFullscreen(); return; }
    if (el.requestFullscreen) {
      try { await el.requestFullscreen(); return; }
      catch (e) { if (!video.webkitEnterFullscreen) throw e; }
    }
    if (!video.webkitEnterFullscreen) throw new Error('unsupported');
    if (video.readyState < 1) { onFail('Start a channel first, then go fullscreen'); return; }
    video.webkitEnterFullscreen();
  } catch { onFail('Fullscreen is not available here'); }
}
