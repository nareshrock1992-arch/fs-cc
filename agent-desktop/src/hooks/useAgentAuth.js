import { useState, useEffect, useCallback } from 'react';
import {
  markSessionEnded, onSessionEnded, isSessionEnded, resetSessionEnded, SESSION_ENDED_MESSAGE,
  sessionEndInfo, sessionEndedMessage, setSessionExpiresAt,
} from '../api/session.js';

const TOKEN_KEY = 'agent_token';
const INFO_KEY  = 'agent_info';

function readStored() {
  try {
    const token = localStorage.getItem(TOKEN_KEY);
    const agent = JSON.parse(localStorage.getItem(INFO_KEY) || 'null');
    if (!token || !agent) return { token: null, agent: null };

    // Check expiry (JWT exp is in seconds)
    const payload = JSON.parse(atob(token.split('.')[1]));
    if (payload.exp * 1000 < Date.now()) return { token: null, agent: null, expired: true };

    return { token, agent };
  } catch {
    return { token: null, agent: null };
  }
}

/** Token exp (ms) — the session time limit until the server's X-Session-Expires-At arrives. */
function tokenExpiryMs(token) {
  try {
    const payload = JSON.parse(atob(String(token).split('.')[1]));
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch { return null; }
}

function clearStored() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(INFO_KEY);
}

function initialAuth() {
  const stored = readStored();
  // Page opened with an expired token: no phone is running yet — clear it and say why.
  if (stored.expired) {
    clearStored();
    return { token: null, agent: null, notice: SESSION_ENDED_MESSAGE };
  }
  return { token: stored.token, agent: stored.agent, notice: null };
}

/**
 * Desk session. F-1a (D3): when the server ends the session (401 / socket
 * 'agent:auth-failed' / token expiry) `sessionEnded` becomes true but the session is
 * NOT cleared here — the desk first lets a call in progress finish, then calls
 * finishEndedSession(), which clears it and shows the sign-in page with the message.
 */
export function useAgentAuth() {
  const [{ token, agent, notice }, setAuth] = useState(initialAuth);
  const [sessionEnded, setSessionEnded] = useState(isSessionEnded);
  // 0d: why it ended (reason, endedBy) — for the messages on the desk and on sign-in.
  const [endInfo, setEndInfo] = useState(sessionEndInfo);

  useEffect(() => onSessionEnded((info) => { setEndInfo(info); setSessionEnded(true); }), []);
  // The time limit starts as the token's exp; every desk response then updates it.
  useEffect(() => { setSessionExpiresAt(token ? tokenExpiryMs(token) : null); }, [token]);

  const login = useCallback((newToken, newAgent) => {
    resetSessionEnded();
    setSessionEnded(false);
    setEndInfo(null);
    localStorage.setItem(TOKEN_KEY, newToken);
    localStorage.setItem(INFO_KEY, JSON.stringify(newAgent));
    setAuth({ token: newToken, agent: newAgent, notice: null });
  }, []);

  const logout = useCallback(() => {
    clearStored();
    resetSessionEnded();
    setSessionEnded(false);
    setEndInfo(null);
    setAuth({ token: null, agent: null, notice: null });
  }, []);

  // The ended session is over on the desk too (no call left): clear it, sign-in page + message.
  const finishEndedSession = useCallback(() => {
    const message = sessionEndedMessage(sessionEndInfo());
    clearStored();
    resetSessionEnded();
    setSessionEnded(false);
    setEndInfo(null);
    setAuth({ token: null, agent: null, notice: message });
  }, []);

  // 0d in-place sign-in before the time limit: ONLY the token is replaced. The agent
  // object, the desk and the browser phone stay as they are (no reload, no
  // finishEndedSession, no phone stop); the phone's next relay ticket uses the new token.
  const renewSession = useCallback((newToken) => {
    if (!newToken) return;
    localStorage.setItem(TOKEN_KEY, newToken);
    resetSessionEnded();
    setSessionEnded(false);
    setEndInfo(null);
    setAuth((prev) => ({ ...prev, token: newToken, notice: null }));
  }, []);

  // Update agent info (e.g. after status change comes back from server)
  const updateAgent = useCallback((patch) => {
    setAuth(prev => {
      const updated = { ...prev.agent, ...patch };
      localStorage.setItem(INFO_KEY, JSON.stringify(updated));
      return { ...prev, agent: updated };
    });
  }, []);

  // Re-check expiry once per minute. An expired token ends the session through the
  // same path as a 401, so a browser phone in a call is not left behind or cut.
  useEffect(() => {
    if (!token) return undefined;
    const id = setInterval(() => {
      const stored = readStored();
      if (stored.expired) markSessionEnded('session_expired', { reason: 'expired' });
      else if (!stored.token) markSessionEnded('session_ended');
    }, 60_000);
    return () => clearInterval(id);
  }, [token]);

  return {
    token,
    agent,
    isAuthenticated: !!token && !!agent,
    sessionEnded,
    endInfo,
    notice,
    login,
    logout,
    finishEndedSession,
    renewSession,
    updateAgent,
  };
}
