/**
 * Session-ended signal (F-1a, owner decision D3).
 *
 * The server ends a desk session when the agent is deleted, deactivated, has the PIN
 * reset, or the 12 h token expires: every desk API call then answers 401
 * (code 'session_revoked' | 'session_expired'; older backends: no code), and the live
 * socket answers 'agent:auth-failed'.
 *
 * This module records that ONCE. Several polls failing at the same moment, or a
 * 401 and a socket failure together, produce a single notification. After it fired,
 * the API client stops sending authenticated requests (no 401 loops) until the agent
 * signs in again (resetSessionEnded()).
 *
 * It never touches the phone: what happens to a call in progress is decided by the
 * desk (Dashboard/Desk), which keeps any live call until it ends.
 */

export const SESSION_ENDED_MESSAGE = 'Your session has ended. Please sign in again.';
export const SESSION_ENDED_IN_CALL = 'Your session has ended — finish this call, then sign in again.';

let ended = null;            // null | { code }
const listeners = new Set();

export function isSessionEnded() {
  return ended !== null;
}

/** Record the end of the session (idempotent) and tell the listeners once. */
export function markSessionEnded(code = 'session_ended') {
  if (ended) return false;
  ended = { code };
  for (const fn of [...listeners]) {
    try { fn(ended); } catch { /* one listener must not stop the others */ }
  }
  return true;
}

/** Signed in again (or signed out normally): a later 401 counts as a new end. */
export function resetSessionEnded() {
  ended = null;
}

/** @returns {() => void} unsubscribe */
export function onSessionEnded(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Error thrown for desk requests after the session ended (no request is sent). */
export function sessionEndedError() {
  const err = new Error(SESSION_ENDED_MESSAGE);
  err.status = 401;
  err.code = 'session_ended';
  return err;
}
