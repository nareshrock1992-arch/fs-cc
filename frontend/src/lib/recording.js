// M5 call recording — small pure helpers shared by Call History, the player and the settings page.

const API_BASE = import.meta.env.VITE_API_URL || '/api';

/**
 * A URL from the API (e.g. a recording ticket) → a URL the browser can open.
 * The backend answers with paths under "/api/..."; in production the portal reaches the
 * API under VITE_API_URL (e.g. "/cc/api"), so that prefix is swapped in.
 */
export function apiPathToUrl(url, base = API_BASE) {
  if (!url) return url;
  if (/^https?:\/\//i.test(url)) return url;
  const b = base.replace(/\/+$/, '');
  if (url.startsWith(b + '/')) return url;
  if (url === '/api' || url.startsWith('/api/')) return b + url.slice(4);
  return url.startsWith('/') ? b + url : `${b}/${url}`;
}

/** Seconds → m:ss (or h:mm:ss). Unknown → "—". */
export function clock(sec) {
  if (sec == null || !Number.isFinite(Number(sec))) return '—';
  const s = Math.max(0, Math.floor(Number(sec)));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(r)}` : `${m}:${p(r)}`;
}

/** Bytes → "6.2 GB" / "830 MB" / "12 KB". */
export function sizeText(bytes) {
  if (bytes == null || !Number.isFinite(Number(bytes))) return '—';
  const b = Number(bytes);
  const units = [['TB', 1024 ** 4], ['GB', 1024 ** 3], ['MB', 1024 ** 2], ['KB', 1024]];
  for (const [u, n] of units) {
    if (b >= n) { const v = b / n; return `${v >= 10 ? Math.round(v) : Math.round(v * 10) / 10} ${u}`; }
  }
  return `${b} bytes`;
}

/** Can this Call History row be played? */
export const canPlay = (row) => Boolean(row?.recording && !row.recording.deleted);

/** Why there is no play button (tooltip for the "—"). */
export function noRecordingReason(row) {
  if (row?.recording?.deleted) return 'Deleted: older than the keep period.';
  return 'No recording: the queue does not record, nobody answered, or you cannot listen to this queue.';
}

export const KEEP_DAYS_MIN = 1;
export const KEEP_DAYS_MAX = 3650;

/** Plain-words check of the keep period; null when fine. The server checks again. */
export function keepDaysError({ keepDays, keepForever }) {
  if (keepForever) return null;
  const n = Number(keepDays);
  if (keepDays === '' || keepDays == null || !Number.isInteger(n) || n < KEEP_DAYS_MIN || n > KEEP_DAYS_MAX) {
    return `Keep recordings for ${KEEP_DAYS_MIN} to ${KEEP_DAYS_MAX} days, or turn on “Keep forever”.`;
  }
  return null;
}
