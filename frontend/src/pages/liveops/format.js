// Live Operations — shared formatting helpers (one copy for the page, its panels and the model).

/** Queue name without the FreeSWITCH domain: "support@default" → "support". */
export const qn = (name) => (name ? String(name).split('@')[0] : '');

/** Milliseconds since epoch for an ISO string / Date / number, or null when missing or invalid. */
export function timeOf(value) {
  if (value == null || value === '') return null;
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? null : t;
}

/** Whole seconds from `since` to `nowMs` (never negative), or null when `since` is missing/invalid. */
export function secsSince(since, nowMs) {
  const t = timeOf(since);
  if (t == null) return null;
  return Math.max(0, Math.floor((nowMs - t) / 1000));
}

/** Duration as m:ss or h:mm:ss; "—" for null / negative. One copy in lib/format.js (re-exported here). */
export { fmtDur } from '../../lib/format.js';
