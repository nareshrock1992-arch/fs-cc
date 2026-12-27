// F-1a P2: what happens when the server ends a portal session (user deleted or demoted,
// password reset, token expired). One place for the API client, the live connection and
// the login page: clear the token once, remember where the user was, show one message on
// the login page and return there after signing in again.
import { clearToken } from '../hooks/useAuth.js';

export const SESSION_ENDED_MESSAGE = 'Your session has ended. Please sign in again.';

// FS-CC 0d: the server says why (401 / client:revoked `reason`, `endedBy` = display name).
const REASON_MESSAGES = {
  signed_out: 'You were signed out. Please sign in again.',
  expired:    'Your session reached its time limit. Please sign in again.',
  idle:       'You were signed out because the portal was not used for a while. Please sign in again.',
  revoked:    'Your account was changed, so you were signed out. Please sign in again.',
};

/** The login page's words for a reason; unknown or missing reason = the general message. */
export function sessionEndedMessage(reason, endedBy) {
  if (reason === 'ended') {
    const who = typeof endedBy === 'string' ? endedBy.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 80) : '';
    return who ? `Your session was ended by ${who}. Please sign in again.` : 'Your session was ended. Please sign in again.';
  }
  return REASON_MESSAGES[reason] || SESSION_ENDED_MESSAGE;
}

const RETURN_KEY = 'cc-return-to';
const NOTICE_KEY = 'cc-session-ended';

// Set once per page load: many requests failing together give one redirect, not many.
let ending = false;

// Full page load on purpose: it drops every in-memory state of the ended session.
// (An object so tests can watch it; jsdom's location cannot be stubbed.)
export const sessionNav = { go: (url) => window.location.assign(url) };

function basePath() {
  return (import.meta.env.BASE_URL || '/').replace(/\/+$/, '');   // '' in dev, '/cc' in prod
}

function ss() {
  try { return window.sessionStorage; } catch { return null; }
}

/** The current page as a router path (without the /cc base), with its query. */
export function currentAppPath(loc = window.location) {
  const base = basePath();
  let path = loc.pathname || '/';
  if (base && (path === base || path.startsWith(base + '/'))) path = path.slice(base.length) || '/';
  return path + (loc.search || '');
}

/**
 * A remembered path is used only if it is a relative path inside this app: it must start
 * with one "/", never "//" or "/\" (another site), never a scheme, never the login page.
 */
export function safeReturnPath(p) {
  if (typeof p !== 'string' || p.length === 0 || p.length > 2000) return null;
  if (p[0] !== '/' || p[1] === '/' || p[1] === '\\') return null;
  if (/[\u0000-\u001f\\]/.test(p)) return null;
  if (/^\/login(?:[/?#]|$)/.test(p)) return null;
  return p;
}

/** Record that the session ended (message + where the user was), without redirecting. */
export function noteSessionEnded(path = currentAppPath(), { reason, endedBy } = {}) {
  const s = ss();
  if (!s) return;
  s.setItem(NOTICE_KEY, reason ? JSON.stringify({ reason: String(reason), endedBy: endedBy ?? null }) : '1');
  const safe = safeReturnPath(path);
  if (safe) s.setItem(RETURN_KEY, safe); else s.removeItem(RETURN_KEY);
}

/**
 * The session ended: clear the token, remember the page, go to the login page — once.
 * `withNotice` = false when there was no session to end (no message then).
 * `reason` / `endedBy` (FS-CC 0d) choose the message on the login page.
 */
export function endSession({ withNotice = true, reason, endedBy } = {}) {
  if (ending) return;
  if (/^\/login(?:[/?#]|$)/.test(currentAppPath())) { clearToken(); return; }
  ending = true;
  if (withNotice) noteSessionEnded(currentAppPath(), { reason, endedBy });
  clearToken();
  sessionNav.go(basePath() + '/login');
}

/** The login page's one-time message (read on show, cleared with clearSessionNotice). */
export function peekSessionNotice() {
  const v = ss()?.getItem(NOTICE_KEY);
  if (!v) return '';
  if (v === '1') return SESSION_ENDED_MESSAGE;
  try {
    const { reason, endedBy } = JSON.parse(v) || {};
    return sessionEndedMessage(reason, endedBy);
  } catch { return SESSION_ENDED_MESSAGE; }
}

export function clearSessionNotice() {
  ss()?.removeItem(NOTICE_KEY);
}

/** Where to go after signing in: the remembered page if it is safe, else the dashboard. */
export function takeReturnPath() {
  const s = ss();
  const p = s?.getItem(RETURN_KEY);
  s?.removeItem(RETURN_KEY);
  return safeReturnPath(p) || '/';
}

// Tests only.
export function _resetSessionForTests() { ending = false; }
