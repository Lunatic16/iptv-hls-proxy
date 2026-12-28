// Says why a channel does not play, for the player and the wall. Only what is
// known: the event's start time, or what the source answered to our server.
const TEXT = {
  refused: 'The source refused to play this stream.',
  silent: 'The source is not answering.',
  notfound: 'The source could not find this stream.',
};

// start time in the viewer's own time zone (tz and locale only for tests)
export function startText(startSec, now = Date.now(), tz, locale) {
  const d = new Date(startSec * 1000);
  const day = (t) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(t);
  const time = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone: tz }).format(d);
  if (day(d) === day(now)) return `today at ${time}`;
  const date = new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short', timeZone: tz }).format(d);
  return `${date} at ${time}`;
}

// '' when the reason is not known
export function whyText(start, why, now = Date.now(), tz, locale) {
  if (start && start * 1000 > now) return `Not started yet. It starts ${startText(start, now, tz, locale)}.`;
  if (why?.reason === 'error') return `The source answered with an error (${why.status}).`;
  return TEXT[why?.reason] || '';
}

// our server gives a source 15 s; a silent one would otherwise be a spinner for minutes
export const EARLY_MS = 17000;
export const AGAIN_MS = 5000;

export async function askWhy(src, start) {
  if (start && start * 1000 > Date.now()) return whyText(start);
  try {
    const r = await fetch('/api/why?src=' + encodeURIComponent(src), { signal: AbortSignal.timeout(4000) });
    return whyText(0, await r.json());
  } catch { return ''; }
}
