/**
 * Real user activity (0d sessions, §8). The desk sends `X-User-Active: 1` only on
 * requests made within 60 s of a real key press, click, pointer press or window focus.
 * Polls alone never keep a session "active". Nothing is stored or sent except that flag.
 */
export const ACTIVE_WINDOW_MS = 60_000;

let lastActivity = 0;
let started = false;

export function noteActivity(now = Date.now()) {
  lastActivity = now;
}

/** True when the agent did something real in the last 60 s. */
export function recentlyActive(now = Date.now()) {
  return lastActivity > 0 && now - lastActivity < ACTIVE_WINDOW_MS;
}

/** Listen for real activity once per page (idempotent; no-op outside a browser). */
export function startActivityTracking(win = typeof window !== 'undefined' ? window : null) {
  if (started || !win?.addEventListener) return;
  started = true;
  const mark = () => noteActivity();
  const opts = { capture: true, passive: true };
  for (const ev of ['keydown', 'pointerdown', 'mousedown', 'click', 'touchstart']) win.addEventListener(ev, mark, opts);
  win.addEventListener('focus', mark, opts); // the agent came back to this window
}

/** Test-only. */
export function __resetActivityForTests() {
  lastActivity = 0;
}
