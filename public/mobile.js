// Phone/tablet behaviour shared by the player and the wall. The query is the
// same one the stylesheets use for their small-screen layout.
export const MOBILE = '(max-width: 900px), (max-height: 500px) and (pointer: coarse)';
export const isMobile = () => matchMedia(MOBILE).matches;

// How many rows of a long list to draw: everything on desktop, batches on
// phones. A new filter starts over; a background refresh keeps what is shown.
export const BATCH = 100;
export function rowsToShow(prev, key, mobile) {
  if (!mobile) return { key, n: Infinity };
  return prev.key === key && prev.n !== Infinity ? prev : { key, n: BATCH };
}
