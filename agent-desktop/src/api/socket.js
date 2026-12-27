import { io } from 'socket.io-client';
import { markSessionEnded } from './session.js';

// Connect to the current page origin — Nginx (prod) and Vite proxy (dev)
// both forward /socket.io to the backend.
export const socket = io('/', {
  path:              import.meta.env.VITE_SOCKET_PATH || '/socket.io',
  autoConnect:       true,
  reconnection:      true,
  reconnectionDelay: 2000,
  transports:        ['websocket', 'polling'],
});

// Authenticate the socket connection as an agent so the backend
// adds this socket to room agent:{agentId} for targeted events.
// The server only sends call/agent events to authenticated sockets, and room
// membership is lost on every reconnect, so the token is remembered (memory only)
// and re-sent on each (re)connect. Pass null on logout.
let agentToken = null;

// Every 'agent:authenticate' carries a unique reqId; F-1a backends echo it in
// 'agent:authenticated' / 'agent:auth-failed' / 'agent:auth-error', so a reply is
// matched to the token it was about. Older backends send no reqId: then replies are
// matched in send order (socket.io keeps the order on one connection). Either way a
// refusal for an OLDER token never ends a newer session.
let seq = 0;
const pending = new Map(); // reqId -> token, in send order
function newReqId() {
  seq += 1;
  return `${Date.now().toString(36)}-${seq}`;
}
// 0d Renew: the server said this socket's session was replaced by a new one
// ('session_renewed'). Until the page has the new token, nothing is sent with the old
// one (the server would refuse it and that must not end the desk).
const RENEW_WAIT_MS = 10_000;
let renewPending = false;
let renewTimer = null;
let reconnectAfterRenew = false;
function clearRenewPending() {
  renewPending = false;
  if (renewTimer) clearTimeout(renewTimer);
  renewTimer = null;
}
/** The newest token on this page (another tab may have renewed: tabs share localStorage). */
function latestStoredToken() {
  try { return localStorage.getItem('agent_token'); } catch { return null; }
}
function sendAuthenticate() {
  if (renewPending) return;
  const reqId = newReqId();
  pending.set(reqId, agentToken);
  socket.emit('agent:authenticate', { token: agentToken, reqId });
}
/** Token the reply is about: by reqId, or (no reqId) the oldest unanswered request. */
function takePending(reply) {
  const reqId = reply && reply.reqId;
  if (reqId !== undefined && reqId !== null) {
    if (!pending.has(reqId)) return { known: false };
    const token = pending.get(reqId);
    pending.delete(reqId);
    return { known: true, token };
  }
  const first = pending.keys().next();
  if (first.done) return { known: false };
  const token = pending.get(first.value);
  pending.delete(first.value);
  return { known: true, token };
}

// 'agent:auth-error' = the server could not check the token (database unavailable).
// NOT a revocation: the session is kept and the socket asks again after a bounded
// backoff — 2 s, 5 s, 10 s, then every 30 s — until an answer, sign-out or a new token.
const RETRY_DELAYS = [2000, 5000, 10000, 30000];
let retryTimer = null;
let retryAttempt = 0;
export function cancelAuthRetry() {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  retryAttempt = 0;
}
function scheduleAuthRetry() {
  if (retryTimer || !agentToken) return;
  const delay = RETRY_DELAYS[Math.min(retryAttempt, RETRY_DELAYS.length - 1)];
  retryAttempt += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (agentToken && socket.connected) sendAuthenticate();
  }, delay);
}

export function authenticateAgent(token) {
  const hadToken = agentToken;
  agentToken = token || null;
  if (agentToken !== hadToken) { clearRenewPending(); reconnectAfterRenew = false; }
  if (agentToken !== hadToken) cancelAuthRetry();
  // Signed out: answers still on the way are about a session that is over.
  if (!agentToken) pending.clear();
  if (agentToken && socket.connected) sendAuthenticate();
  // 0d: the server disconnects the socket of an ended session ('io server disconnect'
  // is never retried by socket.io). A sign-in on this page opens it again; the
  // 'connect' handler then authenticates with the new token.
  if (agentToken && agentToken !== hadToken && !socket.connected && typeof socket.connect === 'function') socket.connect();
  // SEC-5: logout → leave the live-event rooms on this open connection.
  if (!agentToken && hadToken && socket.connected) socket.emit('client:deauthenticate');
}
socket.on('connect', () => {
  pending.clear();
  cancelAuthRetry();
  if (agentToken) sendAuthenticate();
});
// A new connection signs in again on 'connect'; no retry timer across a reconnect.
socket.on('disconnect', (reason) => {
  pending.clear();
  cancelAuthRetry();
  // 0d Renew: the server closed the old session's socket — open it again for the new one.
  if (reason === 'io server disconnect' && reconnectAfterRenew && agentToken && typeof socket.connect === 'function') {
    reconnectAfterRenew = false;
    socket.connect();
  }
});
socket.on('agent:authenticated', (reply) => {
  const { known, token } = takePending(reply);
  if (!known || token === agentToken) cancelAuthRetry();
});
// F-1a (D3): the server changed something about this agent and removed the socket
// from its rooms. Sign the socket in again with the current token: the server
// decides — 'agent:authenticated' (still allowed) or 'agent:auth-failed' (ended).
// 0d: { code:'session_revoked', reason, endedBy? } = THIS session was ended and the
// server is closing the socket: no re-authenticate, the desk's session-ended path runs
// at once (a call in progress is kept — see Dashboard/Desk).
socket.on('client:revoked', (payload) => {
  // 0d Renew: NOT a session end — sign the socket in with the new token (now, if the page
  // already has it; else as soon as authenticateAgent(newToken) runs).
  if (payload && payload.code === 'session_renewed') {
    if (!agentToken) return;
    cancelAuthRetry();
    reconnectAfterRenew = true;
    const latest = latestStoredToken();
    if (latest && latest !== agentToken) {
      agentToken = latest;
      clearRenewPending();
      if (socket.connected) sendAuthenticate();
      return;
    }
    renewPending = true;
    if (renewTimer) clearTimeout(renewTimer);
    // No new token arrived: ask with whatever is newest, the server decides.
    renewTimer = setTimeout(() => {
      renewTimer = null;
      renewPending = false;
      const t = latestStoredToken();
      if (t) agentToken = t;
      if (agentToken && socket.connected) sendAuthenticate();
    }, RENEW_WAIT_MS);
    return;
  }
  if (payload && payload.code === 'session_revoked') {
    if (!agentToken) return; // already signed out on this page
    cancelAuthRetry();
    pending.clear();
    markSessionEnded('session_revoked', { reason: payload.reason, endedBy: payload.endedBy });
    return;
  }
  if (agentToken && socket.connected) sendAuthenticate();
});

/**
 * 0d in-place sign-in (session time limit): the new token belongs to a NEW session.
 * Open a fresh connection so this socket is only in the new session's rooms — when
 * the old session reaches its limit, its revoke does not reach this page.
 */
export function renewSocketSession() {
  reconnectAfterRenew = false; // this fresh connection replaces any reopen after a renew
  if (typeof socket.disconnect !== 'function' || typeof socket.connect !== 'function') return;
  if (socket.connected) socket.disconnect();
  socket.connect();
}
// The server refused the current token: the session has ended. The desk handles a
// call in progress (it is never cut) — see Dashboard/Desk.
socket.on('agent:auth-failed', (reply) => {
  const { known, token } = takePending(reply);
  // Unknown reqId: an answer for a request from an older connection — ignored.
  // Older backend with nothing pending (server-initiated refusal): the current token.
  const hasReqId = reply && reply.reqId !== undefined && reply.reqId !== null;
  const about = known ? token : (hasReqId ? null : agentToken);
  if (agentToken && about === agentToken) {
    cancelAuthRetry();
    markSessionEnded('auth_failed');
  }
});
// The server could not check the token right now: keep the session, ask again later.
socket.on('agent:auth-error', (reply) => {
  const { known, token } = takePending(reply);
  if (known && token !== agentToken) return; // about an older token
  scheduleAuthRetry();
});
