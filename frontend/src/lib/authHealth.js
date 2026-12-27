// FS-CC 0d: the server could not check the sign-in (503 `auth_unavailable`) or is not
// reachable (502/503/504, no answer). The portal never signs anyone out for that: it keeps
// the token, shows a short "Can't check your sign-in — retrying" note and slows its
// background polls (Live Ops, Live Calls, Queue Stats, Dashboard, Wallboard) until a
// request succeeds again. A plain 500 from one page's request does not slow the others.
import { useSyncExternalStore } from 'react';

// Pause after the 1st, 2nd, 3rd, 4th+ failure in a row.
export const POLL_BACKOFF_MS = [5000, 10000, 30000, 60000];
export const AUTH_TROUBLE_MESSAGE = 'Can\u2019t check your sign-in \u2014 retrying';

let failures = 0;
let pausedUntil = 0;
let authUnavailable = false;
const subs = new Set();
const emit = () => subs.forEach((f) => f());

/** Is this failed request a reason to slow down (server down / cannot check sign-in)? */
export function isServerTrouble(err) {
  if (!err || err.__CANCEL__ || err.code === 'ERR_CANCELED') return false;
  const status = err.response?.status;
  if (!err.response) return true;                       // no answer (network, timeout)
  if (err.response.data?.code === 'auth_unavailable') return true;
  return status === 502 || status === 503 || status === 504;
}

export function noteServerTrouble(err, now = Date.now()) {
  failures += 1;
  pausedUntil = now + POLL_BACKOFF_MS[Math.min(failures - 1, POLL_BACKOFF_MS.length - 1)];
  const a = err?.response?.data?.code === 'auth_unavailable';
  if (a && !authUnavailable) { authUnavailable = true; emit(); }
}

export function noteServerOk() {
  if (!failures && !authUnavailable) return;
  failures = 0; pausedUntil = 0;
  const was = authUnavailable;
  authUnavailable = false;
  if (was) emit();
}

export function pollsPaused(now = Date.now()) { return now < pausedUntil; }

/** Wrap a background poll: while the server is in trouble, ticks inside the pause are skipped. */
export function pollGate(fn) {
  return (...args) => (pollsPaused() ? undefined : fn(...args));
}

export function isAuthUnavailable() { return authUnavailable; }

function subscribe(f) { subs.add(f); return () => subs.delete(f); }
export function useAuthUnavailable() {
  return useSyncExternalStore(subscribe, isAuthUnavailable, isAuthUnavailable);
}

// Tests only.
export function _resetAuthHealthForTests() { failures = 0; pausedUntil = 0; authUnavailable = false; emit(); }
