import {
  isSessionEnded, markSessionEnded, sessionEndedError,
  noteAuthUnavailable, noteAuthAvailable, pollsHeldBack, setSessionExpiresAt, AUTH_UNAVAILABLE_MESSAGE,
} from './session.js';
import { recentlyActive, startActivityTracking } from './activity.js';

startActivityTracking();

/** Thrown for a poll held back while the sign-in cannot be checked (nothing is sent). */
function authUnavailableError() {
  const err = new Error(AUTH_UNAVAILABLE_MESSAGE);
  err.status = 503;
  err.code = 'auth_unavailable';
  return err;
}

const API_BASE = import.meta.env.VITE_API_URL || '/api';
const LOGIN_PATH = '/agent-desk/login';

function authHeaders() {
  const token = localStorage.getItem('agent_token');
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// 0d Renew race: the server commits the renew (old session ends as 'renewed') a moment
// before the desk has stored the new token. A poll sent with the old token in that
// window gets 401 — that is NOT the end of the desk session.
//  - while a renew is in flight, a 401 for the token being renewed is held (not acted on);
//  - when it settles: success → the held 401s are ignored (that token was replaced);
//    failure → the old token is still the desk's token, so the first held 401 is handled
//    normally (if that token is still current);
//  - a 401 for a token that was renewed away from is always ignored.
let renewInFlight = null;            // { auth, held: [{ code, reason, endedBy }] } | null
const renewedAway = [];              // Authorization values replaced by a successful renew (last 3)
function isRenewedAway(auth) { return renewedAway.includes(auth); }

async function request(method, path, body, { renew = false } = {}) {
  const isLogin = path === LOGIN_PATH;
  // F-1a (D3): once the session has ended, desk requests are not sent any more —
  // no 401 loops from the polls. Only the sign-in request goes out.
  if (!isLogin && isSessionEnded()) throw sessionEndedError();
  // 0d: while the server cannot check the sign-in (503), polls (GET) wait out the
  // back-off instead of asking every 3 s. Actions the agent takes (POST) still go out.
  if (!isLogin && method === 'GET' && pollsHeldBack()) throw authUnavailableError();
  // The sign-in page sends no token. 0d Renew (§8): the in-place sign-in sends the CURRENT
  // token, so the server ends the old session as 'renewed' and moves the browser phone's
  // relay to the new session (no phone drop).
  const headers = { 'Content-Type': 'application/json', ...(!isLogin || renew ? authHeaders() : {}) };
  // 0d: real activity in the last 60 s (key, click, pointer, focus) — never for polls alone.
  if (recentlyActive()) headers['X-User-Active'] = '1';
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const data = await res.json().catch(() => ({ error: res.statusText }));
  const current = headers.Authorization === authHeaders().Authorization;
  // F-1a (D3): a 401 on an authenticated desk call (never the sign-in itself) means
  // the server ended this session. 0d: the body says why (reason) and, when someone
  // ended it, who (endedBy). Older backends answer {error:'Invalid or expired token'}
  // without a code — same meaning. A late answer for a token that is no longer the
  // current one (the agent already signed in again) does not end the new session.
  if (res.status === 401 && !isLogin && headers.Authorization) {
    const detail = { code: data.code || 'session_expired', reason: data.reason, endedBy: data.endedBy };
    if (isRenewedAway(headers.Authorization)) { /* old token after a renew: ignored */ }
    else if (renewInFlight && renewInFlight.auth === headers.Authorization) renewInFlight.held.push(detail);
    else if (current) markSessionEnded(detail.code, { reason: detail.reason, endedBy: detail.endedBy });
    throw sessionEndedError();
  }
  // 0d: a 5xx never signs the agent out. 503 (sign-in could not be checked) and a
  // gateway error (backend not reachable) show "retrying" and back the polls off.
  if (!isLogin && headers.Authorization && (res.status === 503 || res.status === 502 || res.status === 504)) {
    if (current) noteAuthUnavailable();
  } else if (res.ok && !isLogin && headers.Authorization && current) {
    noteAuthAvailable();
    const exp = res.headers?.get?.('X-Session-Expires-At');
    if (exp) setSessionExpiresAt(exp);
  }
  if (res.ok && isLogin && data?.session?.expiresAt) setSessionExpiresAt(data.session.expiresAt);
  if (!res.ok) {
    // Same message as before; status and server error code are attached so callers
    // can tell e.g. "browser phone not allowed" (403) from "too many requests" (429).
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data.code;
    throw err;
  }
  return data;
}

/** 0d Renew: in-place sign-in with the current token; see the renew-race notes above. */
async function renewLogin(agent_id, pin) {
  const auth = authHeaders().Authorization;
  const mine = auth ? { auth, held: [] } : null;
  if (mine) renewInFlight = mine;
  let ok = false;
  try {
    const data = await request('POST', LOGIN_PATH, { agent_id, pin }, { renew: true });
    ok = Boolean(data?.token);
    return data;
  } finally {
    if (mine && renewInFlight === mine) renewInFlight = null;
    if (mine) {
      if (ok) {
        renewedAway.push(mine.auth);
        if (renewedAway.length > 3) renewedAway.shift();
      } else if (mine.held.length && authHeaders().Authorization === mine.auth) {
        const d = mine.held[0];
        markSessionEnded(d.code, { reason: d.reason, endedBy: d.endedBy });
      }
    }
  }
}

/** The API base (e.g. "/api" or "/cc/api"); the SIP relay lives next to it. */
export function apiBase() {
  return API_BASE;
}

/**
 * Tell the backend this page is reloading so a browser refresh does not count as
 * a lost browser phone (CP3-E). Fire-and-forget during 'pagehide'; keepalive lets
 * the request outlive the page. Uses the same agent JWT header as every call.
 */
export function notifyPageReload() {
  try {
    fetch(`${API_BASE}/agent-desk/webrtc/page-reload`, {
      method: 'POST', keepalive: true,
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: '{}',
    }).catch(() => {});
  } catch { /* page is going away */ }
}

// Build a query string from a params object, skipping empty/undefined values.
function qs(params = {}) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') p.append(k, v);
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

export const api = {
  login:       (agent_id, pin) => request('POST', '/agent-desk/login', { agent_id, pin }),
  // 0d Renew: in-place sign-in before the time limit (sends the current token, see request()).
  renewLogin:  (agent_id, pin) => renewLogin(agent_id, pin),
  // 0d: ends THIS desk session on the server. 409 call_in_progress (F-1b) when it is the
  // last desk session and a call is up; with other desks open only this one ends.
  logout:      ()              => request('POST', '/agent-desk/logout', {}),
  me:          ()              => request('GET',  '/agent-desk/me'),
  // setStatus keeps backward compatibility: with no breakCode it sends only
  // { status }. A break code is included only when explicitly provided.
  setStatus:   (status, breakCode) =>
    request('POST', '/agent-desk/status',
      breakCode ? { status, break_code: breakCode } : { status }),
  queues:      ()              => request('GET',  '/agent-desk/queues'),
  calls:       ()              => request('GET',  '/agent-desk/calls'),
  performance: ()              => request('GET',  '/agent-desk/performance'),
  eslStatus:   ()              => request('GET',  '/agent-desk/esl-status'),
  // Colleagues directory with live presence (M8): { colleagues: [{ agent_id, full_name, extension, presence }] }
  colleagues:  ()              => request('GET',  '/agent-desk/colleagues'),
  // Caller history (M8 part 2): { calls_30d, calls: [{ started_at, queue, agent, talk_seconds, answered, outcome, notes }] }
  callerHistory: (number)      => request('GET',  `/agent-desk/caller-history${qs({ number })}`),
  // QM1 "My evaluations": own scores and comments only (no recordings on the desk)
  myEvaluations:         (params)     => request('GET',  `/agent-desk/evaluations${qs(params)}`),
  myEvaluation:          (id)         => request('GET',  `/agent-desk/evaluations/${encodeURIComponent(id)}`),
  newEvaluationCount:    ()           => request('GET',  '/agent-desk/evaluations/new-count'),
  acknowledgeEvaluation: (id)         => request('POST', `/agent-desk/evaluations/${encodeURIComponent(id)}/acknowledge`, {}),
  disputeEvaluation:     (id, reason) => request('POST', `/agent-desk/evaluations/${encodeURIComponent(id)}/dispute`, { reason }),
  // Callbacks (M8 part 3a)
  callbacks:       ()                 => request('GET',  '/agent-desk/callbacks'),
  createCallback:  (body)             => request('POST', '/agent-desk/callbacks', body),
  claimCallback:   (id)               => request('POST', `/agent-desk/callbacks/${encodeURIComponent(id)}/claim`, {}),
  callbackAttempt: (id, result, note) => request('POST', `/agent-desk/callbacks/${encodeURIComponent(id)}/attempt`, { result, note: note || undefined }),
  cancelCallback:  (id)               => request('POST', `/agent-desk/callbacks/${encodeURIComponent(id)}/cancel`, {}),
  // Browser phone (CP3): single-use SIP relay ticket. Never stored anywhere.
  webrtcTicket: (kind = 'connect') => request('POST', '/agent-desk/webrtc/ticket', { kind }),

  // ── Break management ──────────────────────────────────────────────────────
  breakCodes:   ()        => request('GET', '/agent-desk/break-codes'),
  breakHistory: (params)  => request('GET', `/agent-desk/break-history${qs(params)}`),

  // ── Call history ──────────────────────────────────────────────────────────
  callHistory:  (params)  => request('GET', `/agent-desk/call-history${qs(params)}`),
  callDetail:   (uuid)    => request('GET', `/agent-desk/call-history/${encodeURIComponent(uuid)}`),
  // Caller context on ring (M8 S1): { call_uuid, queue, choices: [{ category, value, menu }], queue_enter_time, answered_at, waited_seconds }
  callContext:  (uuid)    => request('GET', `/agent-desk/calls/${encodeURIComponent(uuid)}/context`),

  // ── Wrap-up outcome + notes (M1) ──────────────────────────────────────────
  wrapups:      ()        => request('GET', '/agent-desk/wrapup'),
  saveWrapup:   (uuid, code, notes) =>
    request('POST', `/agent-desk/calls/${encodeURIComponent(uuid)}/wrapup`, { code, notes: notes || null }),
  readyNow:     ()        => request('POST', '/agent-desk/wrapup/ready'),
};
