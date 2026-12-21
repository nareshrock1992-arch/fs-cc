// One place for showing times in the BUSINESS time zone (BUSINESS_TIMEZONE on the server,
// e.g. Asia/Riyadh), not in the zone of whatever computer opens the portal.
//
// The zone is read once from GET /stats/business-date ({ business_timezone, business_date })
// and cached for the whole page. Until it arrives, or when it cannot be loaded, times use the
// browser's own zone and the zone note says so — never a silent guess.
import { useEffect, useState } from 'react';
import { Stats } from '../api/client.js';

/** The browser's own IANA zone (e.g. "Asia/Kolkata"). */
export function browserZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

function validZone(z) {
  if (!z || typeof z !== 'string') return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: z }); return true; } catch { return false; }
}

// zone: resolved business zone (null until loaded); failed: the last load did not give a zone.
const store = { zone: null, failed: false, promise: null };
const subs = new Set();
const notify = () => subs.forEach((f) => f());

/**
 * Load the business time zone once (shared by every caller). A failed load is not cached,
 * so the next page that mounts tries again; meanwhile times use the browser zone.
 * @returns {Promise<string|null>} the business zone, or null when not available
 */
export function loadBusinessZone() {
  if (store.zone) return Promise.resolve(store.zone);
  if (!store.promise) {
    store.promise = (async () => {
      try {
        const r = await Stats.businessDate();
        if (!validZone(r?.business_timezone)) throw new Error('no business time zone');
        store.zone = r.business_timezone; store.failed = false;
      } catch {
        store.failed = true;
      } finally {
        store.promise = null;
        notify();
      }
      return store.zone;
    })();
  }
  return store.promise;
}

/** Tests only: forget the cached zone. */
export function resetBusinessZone(zone = null) {
  store.zone = zone; store.failed = false; store.promise = null; notify();
}

function snapshot() {
  return {
    tz: store.zone || undefined,            // pass to the formatters (undefined = browser zone)
    zone: store.zone || browserZone(),      // the zone times are shown in right now
    business: !!store.zone,                 // true once the business zone is known
    failed: !store.zone && store.failed,    // the business zone could not be loaded
  };
}

/** React hook: the zone to show times in; re-renders once the business zone is known. */
export function useBusinessZone() {
  const [snap, setSnap] = useState(snapshot);
  useEffect(() => {
    const f = () => setSnap(snapshot());
    subs.add(f);
    f();
    loadBusinessZone();
    return () => { subs.delete(f); };
  }, []);
  return snap;
}

/** Plain words for the zone note shown once in a report header. */
export function zoneNote({ zone, business, failed }) {
  if (business) return `Times in ${zone}`;
  if (failed) return `Times in ${zone} (this computer's time zone — the business time zone is not available)`;
  return `Times in ${zone}`;
}

function toDate(v) {
  if (v == null || v === '') return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Date and time in the zone `tz` (undefined = browser zone); "—" when missing or invalid. */
export function formatDateTime(value, tz, opts = { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) {
  const d = toDate(value);
  return d ? d.toLocaleString([], { ...opts, timeZone: tz }) : '—';
}

/** Time of day in the zone `tz`; "—" when missing or invalid. */
export function formatTime(value, tz, opts = { hour: '2-digit', minute: '2-digit' }) {
  const d = toDate(value);
  return d ? d.toLocaleTimeString([], { ...opts, timeZone: tz }) : '—';
}

/** Calendar date in the zone `tz`; "—" when missing or invalid. */
export function formatDate(value, tz, opts = { day: 'numeric', month: 'short', year: 'numeric' }) {
  const d = toDate(value);
  return d ? d.toLocaleDateString([], { ...opts, timeZone: tz }) : '—';
}

/** "YYYY-MM-DD" of the instant in the zone `tz` (for same-day checks). */
export function dayKey(value, tz) {
  const d = toDate(value);
  if (!d) return null;
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

/** Hour of day (0–23) of the instant in the zone `tz`. */
export function hourIn(value, tz) {
  const d = toDate(value);
  if (!d) return null;
  const h = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }).format(d);
  return Number(h) % 24;
}

/** "YYYY-MM-DD HH:mm:ss" in the zone `tz` — a spreadsheet-friendly time for CSV files. */
export function csvDateTime(value, tz) {
  const d = toDate(value);
  if (!d) return '';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

// ── Durations and percentages ─────────────────────────────────────────────────────────────────
// One copy of each helper the pages used to define for themselves (UI Phase 1A). Each keeps the
// exact output of the copies it replaced — the pages used three different duration styles, so
// there are three duration helpers; merging the styles is a later, visible decision.

/** Duration as m:ss or h:mm:ss ("0:45", "1:02:03"); "—" for null / negative. Live Ops, Queue Stats. */
export function fmtDur(sec) {
  if (sec == null || sec < 0) return '—';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** Duration as mm:ss or h:mm:ss ("00:45", "1:02:03"); "—" for null. Call History, Break History. */
export function fmtDurPadded(s) {
  if (s == null) return '—';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const p = n => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(sec)}` : `${p(m)}:${p(sec)}`;
}

/** Duration in short words below an hour ("45s", "12m 34s"), h:mm:ss above; "—" for null / negative. Live Agents. */
export function fmtDurShort(sec) {
  if (sec == null || sec < 0) return '—';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

/** Percentage with one decimal ("81.4%", "0.0%"); "—" for null / undefined. Wallboard, Agent Performance. */
export function fmtPct1(v) {
  return v == null ? '—' : `${Number(v).toFixed(1)}%`;
}
