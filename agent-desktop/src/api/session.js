/**
 * Session-ended signal (F-1a D3, 0d sessions).
 *
 * The server ends a desk session when someone ends it (supervisor / admin / the agent on
 * another device), the agent is deleted, deactivated or has the PIN reset, the session is
 * idle, or it reaches its time limit: every desk API call then answers
 * 401 { code:'session_revoked', reason, endedBy? } (older backends: 'session_expired' or no
 * code), and the live socket gets 'client:revoked' { code:'session_revoked', reason } or
 * 'agent:auth-failed'.
 *
 * This module records that ONCE. Several polls failing at the same moment, or a 401 and a
 * socket event together, produce a single notification. After it fired, the API client
 * stops sending authenticated requests (no 401 loops, no phone tickets) until the agent
 * signs in again (resetSessionEnded()).
 *
 * It never touches the phone: what happens to a call in progress is decided by the desk
 * (Dashboard/Desk), which keeps any live call until it ends.
 *
 * It also holds two small pieces of session information the desk shows:
 *  - when the session reaches its time limit (X-Session-Expires-At / token exp);
 *  - whether the server could not check the sign-in just now (503 auth_unavailable): the
 *    desk keeps the session, says "retrying" and backs off its polls.
 */

export const SESSION_ENDED_MESSAGE = 'Your session has ended. Please sign in again.';
export const SESSION_ENDED_IN_CALL = 'Your session has ended — finish this call, then sign in again.';
export const AUTH_UNAVAILABLE_MESSAGE = "Can't check your sign-in — retrying";

const IN_CALL_TAIL = ' — finish this call, then sign in again. Do not refresh this page until the call ends.';

let ended = null;            // null | { code, reason?, endedBy? }
const listeners = new Set();

export function isSessionEnded() {
  return ended !== null;
}

/** Why the session ended (null while it is open). */
export function sessionEndInfo() {
  return ended;
}

/**
 * Record the end of the session (idempotent) and tell the listeners once.
 * @param {string} code    server code ('session_revoked' | 'session_expired' | 'auth_failed' …)
 * @param {{ reason?: string, endedBy?: string }} [detail]  0d: why, and who (display name)
 */
export function markSessionEnded(code = 'session_ended', detail = {}) {
  if (ended) return false;
  const reason = typeof detail?.reason === 'string' ? detail.reason : undefined;
  const endedBy = typeof detail?.endedBy === 'string' && detail.endedBy.trim() ? detail.endedBy.trim().slice(0, 120) : undefined;
  ended = { code, ...(reason && { reason }), ...(endedBy && { endedBy }) };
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

/**
 * The first part of the message: why the session ended, in plain words.
 * reason: ended | signed_out | expired | idle | revoked | no_session (0d contract §8).
 */
function endedLead(info) {
  const reason = info?.reason || (info?.code === 'session_expired' ? 'expired' : undefined);
  switch (reason) {
    case 'ended':
      return info.endedBy ? `Your session was ended by ${info.endedBy}` : 'Your session was ended by a supervisor';
    case 'expired':    return 'Your session has reached its time limit';
    case 'idle':       return 'Your session ended because the desk was not used for a while';
    case 'signed_out': return 'You were signed out of this desk from another device';
    default:           return 'Your session has ended';
  }
}

/**
 * The message the desk shows for an ended session.
 * @param {object|null} info   sessionEndInfo()
 * @param {{ inCall?: boolean }} [opts]  a call is still up on the browser phone
 */
export function sessionEndedMessage(info, { inCall = false } = {}) {
  const lead = endedLead(info);
  if (inCall) return `${lead}${IN_CALL_TAIL}`;
  if (lead === 'Your session has ended') return SESSION_ENDED_MESSAGE;
  return `${lead}. Please sign in again.`;
}

// ── Session time limit (X-Session-Expires-At) ───────────────────────────────
let expiresAt = null;        // epoch ms | null
const expiryListeners = new Set();

/** @param {string|number|null} value ISO string or epoch ms */
export function setSessionExpiresAt(value) {
  let ms = null;
  if (typeof value === 'number' && Number.isFinite(value)) ms = value;
  else if (typeof value === 'string' && value) {
    const t = Date.parse(value);
    if (Number.isFinite(t)) ms = t;
  }
  if (ms === expiresAt) return;
  expiresAt = ms;
  for (const fn of [...expiryListeners]) {
    try { fn(expiresAt); } catch { /* ignore */ }
  }
}

export function getSessionExpiresAt() {
  return expiresAt;
}

/** @returns {() => void} unsubscribe */
export function onSessionExpiryChange(fn) {
  expiryListeners.add(fn);
  return () => expiryListeners.delete(fn);
}

// ── Sign-in check unavailable (503 auth_unavailable) ────────────────────────
// Never a sign-out. Polls (GET) are held back with a growing delay: 3 s, 6 s, 12 s,
// 24 s, then every 30 s, until a request succeeds again.
const BACKOFF_MS = [3000, 6000, 12000, 24000, 30000];
let unavailable = false;
let failures = 0;
let retryAt = 0;
const unavailableListeners = new Set();

function notifyUnavailable() {
  for (const fn of [...unavailableListeners]) {
    try { fn(unavailable); } catch { /* ignore */ }
  }
}

/** The server could not check the sign-in: keep the session, wait before the next poll. */
export function noteAuthUnavailable(now = Date.now()) {
  retryAt = now + BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)];
  failures += 1;
  if (!unavailable) { unavailable = true; notifyUnavailable(); }
}

/** A request went through: back to normal. */
export function noteAuthAvailable() {
  failures = 0;
  retryAt = 0;
  if (unavailable) { unavailable = false; notifyUnavailable(); }
}

export function isAuthUnavailable() {
  return unavailable;
}

/** True while polls should wait (the back-off window after a 503). */
export function pollsHeldBack(now = Date.now()) {
  return unavailable && now < retryAt;
}

/** @returns {() => void} unsubscribe */
export function onAuthUnavailableChange(fn) {
  unavailableListeners.add(fn);
  return () => unavailableListeners.delete(fn);
}

/** Test-only reset of the expiry and back-off state. */
export function __resetSessionInfoForTests() {
  expiresAt = null;
  unavailable = false;
  failures = 0;
  retryAt = 0;
}
