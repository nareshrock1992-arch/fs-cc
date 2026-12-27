import { useEffect } from 'react';
import { io } from 'socket.io-client';
import { getToken } from '../hooks/useAuth.js';
import { endSession } from '../lib/session.js';

// Connect to the same origin as the page — no IP or port needed.
//
// Production: browser is at http://192.168.1.x:8000, so Socket.IO connects
//   to http://192.168.1.x:8000/socket.io, which Nginx proxies → backend:4000.
//
// Dev: browser is at http://localhost:5173, Vite proxies /socket.io → localhost:4000.
//
// Either way, no absolute URL or IP is required in this file.
export const socket = io('/', {
  path:             import.meta.env.VITE_SOCKET_PATH || '/socket.io',
  autoConnect:      true,
  reconnection:     true,
  reconnectionDelay: 2000,
  transports:       ['websocket', 'polling'],
});

// Authenticate as a supervisor so this connection joins the private
// `supervisors` room and receives pre-queue monitor events (which are NOT on the
// global broadcast). Re-sent on every (re)connect. Admin/supervisor tokens are
// accepted server-side; others are simply ignored (no room joined).
//
// F-1a P2: each attempt carries a reqId; the server echoes it in its reply, so a late
// answer to an older attempt is ignored (servers without reqId: every reply counts).
let reqSeq = 0;
let lastReqId = null;
let lastToken = null;               // the token the latest attempt carried
let revokeTimer = null;
// Own password reset: the server cuts this socket before its HTTP reply brings the new
// token. Waiting a moment lets that token arrive, so the admin is not signed out.
export const PASSWORD_RESET_REAUTH_DELAY_MS = 800;
let revokePending = false;          // 'client:revoked' seen, waiting for the server's answer
let retryTimer = null;
let retryCount = 0;
// 'supervisor:auth-error' = the server could not check (database down) — NOT a revocation.
// Try again after 2 s, 5 s, 10 s, then every 30 s, until it works or the user signs out.
export const AUTH_RETRY_DELAYS_MS = [2000, 5000, 10000, 30000];

function stopRetry() {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

function authenticateSupervisor() {
  stopRetry();
  if (revokeTimer) { clearTimeout(revokeTimer); revokeTimer = null; }
  const token = getToken();
  if (!token) return;
  lastToken = token;
  lastReqId = `sup-${Date.now().toString(36)}-${++reqSeq}`;
  socket.emit('supervisor:authenticate', { token, reqId: lastReqId });
}

const isCurrentReply = (data) => !data?.reqId || data.reqId === lastReqId;

socket.on('connect', authenticateSupervisor);
if (socket.connected) authenticateSupervisor();
// Login happens after the socket connected: authenticate as soon as a token is stored.
// Logout (token cleared) → leave the live-event rooms on this open connection (SEC-5).
// FS-CC 0d: the server disconnects a socket whose session ended; signing in again (also the
// in-place sign-in) opens it again — the 'connect' handler then authenticates.
window.addEventListener('cc-token-changed', () => {
  stopRenewWait();
  if (!getToken()) { stopRetry(); retryCount = 0; revokePending = false; reconnectAfterDrop = false; }
  if (!socket.connected) {
    if (getToken() && typeof socket.connect === 'function') socket.connect();
    return;
  }
  if (getToken()) authenticateSupervisor();
  else socket.emit('client:deauthenticate');
});

// The server dropped this connection from its rooms because the user changed (removed,
// demoted, password reset). Re-send the sign-in token: if the user may still watch, the
// server puts the connection back in the right rooms; if not, it answers
// 'supervisor:auth-failed' and the portal session ends (same flow as a 401).
//
// FS-CC 0d: `code: 'session_revoked'` = this session was ended (by someone, sign-out, time
// limit, idle, account change). The server closes the socket right after, so there is no
// point re-authenticating: end the portal session at once with the server's reason.
// Exception: a newer token was stored since this socket authenticated (own password change,
// in-place sign-in) — the revoke is for the old session; reconnect with the new token.
//
// `code: 'session_renewed'` (in-place sign-in) is NOT a session end: the old session was
// swapped for a new one. The event can arrive before the sign-in reply stores the new token,
// so the socket waits for that token ('cc-token-changed' re-authenticates / reconnects) and
// never signs the user out for it. Fallback after RENEW_WAIT_MS: re-authenticate with the
// token stored then.
export const RENEW_WAIT_MS = 5000;
let reconnectAfterDrop = false;
let dropToken = null;               // the token of the session the server is dropping
let renewTimer = null;
function stopRenewWait() { if (renewTimer) clearTimeout(renewTimer); renewTimer = null; }
socket.on('disconnect', (reason) => {
  if (reason !== 'io server disconnect' || !reconnectAfterDrop || typeof socket.connect !== 'function') return;
  // Still the dropped session's token: the new one arrives with 'cc-token-changed', which reconnects.
  if (!getToken() || getToken() === dropToken) return;
  reconnectAfterDrop = false;
  socket.connect();
});
socket.on('client:revoked', (data) => {
  if (data?.code === 'session_renewed') {
    if (!getToken()) return;
    revokePending = false;
    reconnectAfterDrop = true; dropToken = lastToken;
    if (lastToken && getToken() !== lastToken) { authenticateSupervisor(); return; }
    stopRenewWait();
    renewTimer = setTimeout(() => {
      renewTimer = null;
      if (!getToken()) return;
      if (!socket.connected) { if (typeof socket.connect === 'function') socket.connect(); }
      else authenticateSupervisor();
    }, RENEW_WAIT_MS);
    return;
  }
  if (data?.code === 'session_revoked') {
    if (!getToken()) return;
    if (lastToken && getToken() !== lastToken) {
      reconnectAfterDrop = true; dropToken = lastToken;
      authenticateSupervisor();
      return;
    }
    revokePending = false; stopRetry();
    endSession({ reason: data.reason, endedBy: data.endedBy });
    return;
  }
  revokePending = Boolean(getToken());
  if (data?.reason === 'password_reset') {
    if (revokeTimer) clearTimeout(revokeTimer);
    revokeTimer = setTimeout(() => { revokeTimer = null; authenticateSupervisor(); }, PASSWORD_RESET_REAUTH_DELAY_MS);
    return;
  }
  authenticateSupervisor();
});
socket.on('supervisor:authenticated', (data) => {
  if (!isCurrentReply(data)) return;
  revokePending = false; retryCount = 0; stopRetry();
});
socket.on('supervisor:auth-failed', (data) => {
  if (!isCurrentReply(data)) return;
  // A newer token was stored since this attempt (e.g. own password reset): try that one.
  if (getToken() && lastToken && getToken() !== lastToken) { authenticateSupervisor(); return; }
  // Without a reqId and without a code, only an answer to a revoke ends the session.
  if (!revokePending && data?.code !== 'session_revoked') return;
  revokePending = false; stopRetry();
  endSession(data?.code === 'session_revoked' ? { reason: data.reason, endedBy: data.endedBy } : {});
});
socket.on('supervisor:auth-error', (data) => {
  if (!isCurrentReply(data) || !getToken()) return;
  stopRetry();
  const delay = AUTH_RETRY_DELAYS_MS[Math.min(retryCount, AUTH_RETRY_DELAYS_MS.length - 1)];
  retryCount += 1;
  retryTimer = setTimeout(() => { retryTimer = null; if (getToken()) authenticateSupervisor(); }, delay);
});

export function useSocketEvent(eventName, handler) {
  useEffect(() => {
    socket.on(eventName, handler);
    return () => socket.off(eventName, handler);
  }, [eventName, handler]);
}
