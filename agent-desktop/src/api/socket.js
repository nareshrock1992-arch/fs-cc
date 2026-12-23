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
function sendAuthenticate() {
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
  if (agentToken !== hadToken) cancelAuthRetry();
  // Signed out: answers still on the way are about a session that is over.
  if (!agentToken) pending.clear();
  if (agentToken && socket.connected) sendAuthenticate();
  // SEC-5: logout → leave the live-event rooms on this open connection.
  if (!agentToken && hadToken && socket.connected) socket.emit('client:deauthenticate');
}
socket.on('connect', () => {
  pending.clear();
  cancelAuthRetry();
  if (agentToken) sendAuthenticate();
});
// A new connection signs in again on 'connect'; no retry timer across a reconnect.
socket.on('disconnect', () => { pending.clear(); cancelAuthRetry(); });
socket.on('agent:authenticated', (reply) => {
  const { known, token } = takePending(reply);
  if (!known || token === agentToken) cancelAuthRetry();
});
// F-1a (D3): the server changed something about this agent and removed the socket
// from its rooms. Sign the socket in again with the current token: the server
// decides — 'agent:authenticated' (still allowed) or 'agent:auth-failed' (ended).
socket.on('client:revoked', () => {
  if (agentToken && socket.connected) sendAuthenticate();
});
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
