// FS-CC 0d: "is someone using this portal right now?" — for the server's idle sign-out.
// Only real input counts: a key, a click / pointer press, or the window getting focus.
// Background polls alone never keep a session alive. The API client sends
// `X-User-Active: 1` on requests made within 60 s of such input.

export const ACTIVE_WINDOW_MS = 60_000;

let lastActivityAt = 0;            // 0 = no input since the page loaded

export function markUserActive(now = Date.now()) {
  lastActivityAt = now;
}

export function isUserActive(now = Date.now()) {
  return lastActivityAt > 0 && now - lastActivityAt < ACTIVE_WINDOW_MS;
}

let installed = false;
export function installActivityTracker(target = typeof window !== 'undefined' ? window : null) {
  if (installed || !target) return;
  installed = true;
  const mark = () => markUserActive();
  const opts = { capture: true, passive: true };
  for (const evt of ['keydown', 'pointerdown', 'mousedown', 'touchstart', 'click']) target.addEventListener(evt, mark, opts);
  // The window getting focus (the user came back to this tab). A field focused by code
  // (autofocus, a dialog moving focus) is not the user and does not count.
  target.addEventListener('focus', (e) => { if (e.target === target) mark(); }, opts);
}

// Tests only.
export function _resetActivityForTests() { lastActivityAt = 0; }
