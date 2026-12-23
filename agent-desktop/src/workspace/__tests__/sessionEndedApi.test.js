/**
 * F-1a (D3) — desk session ended: API client 401 handling, socket re-authentication,
 * session state (useAgentAuth) and the sign-in message. Real modules; fetch and the
 * socket.io transport are fakes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

// Fake socket.io connection (socket.js connects at import time).
const fakeSocket = vi.hoisted(() => {
  const handlers = {};
  return {
    connected: true,
    handlers,
    emitted: [],
    on(ev, fn) { (handlers[ev] ||= []).push(fn); },
    off() {},
    emit(ev, payload) { this.emitted.push([ev, payload]); },
    fire(ev, payload) { (handlers[ev] || []).forEach((fn) => fn(payload)); },
  };
});
vi.mock('socket.io-client', () => ({ io: () => fakeSocket }));

const session = await import('../../api/session.js');
const { api } = await import('../../api/client.js');
const { authenticateAgent, cancelAuthRetry } = await import('../../api/socket.js');
const { useAgentAuth } = await import('../../hooks/useAgentAuth.js');
const { default: Login } = await import('../../pages/Login.jsx');

function jwt(expSecondsFromNow = 3600) {
  const b64 = (o) => btoa(JSON.stringify(o)).replace(/=+$/, '');
  return `${b64({ alg: 'none' })}.${b64({ exp: Math.floor(Date.now() / 1000) + expSecondsFromNow })}.sig`;
}
const reply = (status, body) => ({ ok: status < 400, status, statusText: 'x', json: async () => body });

beforeEach(() => {
  session.resetSessionEnded();
  localStorage.clear();
  fakeSocket.emitted.length = 0;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => { vi.unstubAllGlobals(); authenticateAgent(null); cancelAuthRetry(); vi.useRealTimers(); fakeSocket.connected = true; });

describe('API client — a 401 on a desk call ends the session once', () => {
  it('401 session_revoked → ended, the error says why, later requests are not sent', async () => {
    localStorage.setItem('agent_token', jwt());
    const fetchMock = vi.fn(async () => reply(401, { error: 'Session revoked', code: 'session_revoked' }));
    vi.stubGlobal('fetch', fetchMock);
    const seen = vi.fn();
    const off = session.onSessionEnded(seen);

    await expect(api.queues()).rejects.toMatchObject({ status: 401, message: session.SESSION_ENDED_MESSAGE });
    expect(session.isSessionEnded()).toBe(true);
    // the polls keep firing: nothing more goes to the server (no 401 loop)
    await expect(api.calls()).rejects.toMatchObject({ status: 401 });
    await expect(api.setStatus('Available')).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(seen).toHaveBeenCalledTimes(1);
    off();
  });

  it('several requests failing at the same moment are handled once', async () => {
    localStorage.setItem('agent_token', jwt());
    vi.stubGlobal('fetch', vi.fn(async () => reply(401, { error: 'Invalid or expired token' })));
    const seen = vi.fn();
    const off = session.onSessionEnded(seen);
    await Promise.allSettled([api.queues(), api.calls(), api.performance(), api.me()]);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(seen.mock.calls[0][0]).toEqual({ code: 'session_expired' }); // older backend: no code
    off();
  });

  it('a wrong PIN on the sign-in request is NOT a session end', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply(401, { error: 'Invalid agent ID or PIN' })));
    await expect(api.login('agent_1', 'bad')).rejects.toThrow('Invalid agent ID or PIN');
    expect(session.isSessionEnded()).toBe(false);
  });

  it('after the session ended, the sign-in request still goes out', async () => {
    session.markSessionEnded('session_revoked');
    const fetchMock = vi.fn(async () => reply(200, { token: 't', agent: {} }));
    vi.stubGlobal('fetch', fetchMock);
    await api.login('agent_1', '1234');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a late 401 for an older token does not end the new session', async () => {
    localStorage.setItem('agent_token', 'old.token.x');
    let release;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((r) => { release = () => r(reply(401, { code: 'session_revoked' })); })));
    const p = api.queues();
    localStorage.setItem('agent_token', 'new.token.y'); // signed in again meanwhile
    release();
    await expect(p).rejects.toMatchObject({ status: 401 });
    expect(session.isSessionEnded()).toBe(false);
  });

  it('other errors (403, 500) do not end the session', async () => {
    localStorage.setItem('agent_token', jwt());
    vi.stubGlobal('fetch', vi.fn(async () => reply(403, { error: 'Forbidden' })));
    await expect(api.queues()).rejects.toMatchObject({ status: 403 });
    expect(session.isSessionEnded()).toBe(false);
  });
});

describe('Socket — client:revoked re-authenticates; agent:auth-failed ends the session', () => {
  it('client:revoked → agent:authenticate re-sent with the current token', () => {
    authenticateAgent('tok-1');
    fakeSocket.fire('agent:authenticated', { agentId: 'a1' });
    fakeSocket.emitted.length = 0;
    fakeSocket.fire('client:revoked', { reason: 'agent_updated' });
    expect(fakeSocket.emitted).toEqual([['agent:authenticate', { token: 'tok-1', reqId: expect.any(String) }]]);
    expect(session.isSessionEnded()).toBe(false);
  });

  it('client:revoked then agent:authenticated → session continues', () => {
    authenticateAgent('tok-1');
    fakeSocket.fire('agent:authenticated', {});
    fakeSocket.fire('client:revoked', {});
    fakeSocket.fire('agent:authenticated', {});
    expect(session.isSessionEnded()).toBe(false);
  });

  it('client:revoked then agent:auth-failed → session ended (once)', () => {
    const seen = vi.fn();
    const off = session.onSessionEnded(seen);
    authenticateAgent('tok-1');
    fakeSocket.fire('agent:authenticated', {});
    fakeSocket.fire('client:revoked', {});
    fakeSocket.fire('agent:auth-failed');
    fakeSocket.fire('agent:auth-failed');
    expect(session.isSessionEnded()).toBe(true);
    expect(seen).toHaveBeenCalledTimes(1);
    off();
  });

  it('a late auth-failed for an older token does not end the new session', () => {
    authenticateAgent('old');
    authenticateAgent('new'); // signed in again before the server answered for "old"
    fakeSocket.fire('agent:auth-failed');
    expect(session.isSessionEnded()).toBe(false);
  });

  it('client:revoked after sign-out sends nothing', () => {
    authenticateAgent(null);
    fakeSocket.emitted.length = 0;
    fakeSocket.fire('client:revoked', {});
    expect(fakeSocket.emitted).toEqual([]);
  });
});

const authSends = () => fakeSocket.emitted.filter(([ev]) => ev === 'agent:authenticate');
const lastReqId = () => authSends().at(-1)[1].reqId;

describe('Socket — replies matched by reqId (F-1a backend)', () => {
  it('every agent:authenticate carries a unique reqId', () => {
    authenticateAgent('tok-1');
    fakeSocket.fire('client:revoked', {});
    const ids = authSends().map(([, p]) => p.reqId);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it('auth-failed for the current reqId ends the session', () => {
    authenticateAgent('tok-1');
    fakeSocket.fire('agent:auth-failed', { code: 'session_revoked', reqId: lastReqId() });
    expect(session.isSessionEnded()).toBe(true);
  });

  it('auth-failed for an OLDER reqId (older token) never ends the newer session — even out of order', () => {
    authenticateAgent('old');
    const oldId = lastReqId();
    authenticateAgent('new');
    const newId = lastReqId();
    fakeSocket.fire('agent:authenticated', { reqId: newId }); // newer answered first
    fakeSocket.fire('agent:auth-failed', { code: 'session_revoked', reqId: oldId });
    expect(session.isSessionEnded()).toBe(false);
  });

  it('auth-failed with an unknown reqId (older connection) is ignored', () => {
    authenticateAgent('tok-1');
    fakeSocket.fire('agent:auth-failed', { code: 'session_revoked', reqId: 'nope' });
    expect(session.isSessionEnded()).toBe(false);
  });
});

describe('Socket — agent:auth-error (server could not check) never ends the session', () => {
  it('retries after 2 s, 5 s, 10 s, then every 30 s; session kept', () => {
    vi.useFakeTimers();
    authenticateAgent('tok-1');
    const expectSendsAfter = (ms, n) => { vi.advanceTimersByTime(ms); expect(authSends()).toHaveLength(n); };
    const fail = () => fakeSocket.fire('agent:auth-error', { code: 'auth_unavailable', reqId: lastReqId() });
    expect(authSends()).toHaveLength(1);
    fail(); expectSendsAfter(1999, 1); expectSendsAfter(1, 2);
    fail(); expectSendsAfter(4999, 2); expectSendsAfter(1, 3);
    fail(); expectSendsAfter(9999, 3); expectSendsAfter(1, 4);
    fail(); expectSendsAfter(29_999, 4); expectSendsAfter(1, 5);
    fail(); expectSendsAfter(30_000, 6);
    expect(authSends().every(([, p]) => p.token === 'tok-1')).toBe(true);
    expect(session.isSessionEnded()).toBe(false);
  });

  it('older backend (no reqId) auth-error also retries, and never ends the session', () => {
    vi.useFakeTimers();
    authenticateAgent('tok-1');
    fakeSocket.fire('agent:auth-error', { code: 'auth_unavailable' });
    vi.advanceTimersByTime(2000);
    expect(authSends()).toHaveLength(2);
    expect(session.isSessionEnded()).toBe(false);
  });

  it('stops retrying on success', () => {
    vi.useFakeTimers();
    authenticateAgent('tok-1');
    fakeSocket.fire('agent:auth-error', { reqId: lastReqId() });
    vi.advanceTimersByTime(2000);
    fakeSocket.fire('agent:authenticated', { reqId: lastReqId() });
    vi.advanceTimersByTime(120_000);
    expect(authSends()).toHaveLength(2);
  });

  it('stops retrying on sign-out (deauthenticate) and on unmount', () => {
    vi.useFakeTimers();
    authenticateAgent('tok-1');
    fakeSocket.fire('agent:auth-error', { reqId: lastReqId() });
    authenticateAgent(null);
    vi.advanceTimersByTime(120_000);
    expect(authSends()).toHaveLength(1);

    authenticateAgent('tok-2');
    fakeSocket.fire('agent:auth-error', { reqId: lastReqId() });
    cancelAuthRetry(); // App effect cleanup (unmount / token change)
    vi.advanceTimersByTime(120_000);
    expect(authSends()).toHaveLength(2);
  });

  it('auth-error for an older token does not start a retry', () => {
    vi.useFakeTimers();
    authenticateAgent('old');
    const oldId = lastReqId();
    authenticateAgent('new');
    fakeSocket.fire('agent:auth-error', { reqId: oldId });
    vi.advanceTimersByTime(60_000);
    expect(authSends()).toHaveLength(2);
  });

  it('while disconnected no retry is sent (connect signs in again)', () => {
    vi.useFakeTimers();
    authenticateAgent('tok-1');
    fakeSocket.fire('agent:auth-error', { reqId: lastReqId() });
    fakeSocket.connected = false;
    fakeSocket.fire('disconnect');
    vi.advanceTimersByTime(60_000);
    expect(authSends()).toHaveLength(1);
  });
});

describe('useAgentAuth + sign-in page', () => {
  let host; let root; let auth;
  function Probe() { auth = useAgentAuth(); return null; }
  beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
  afterEach(() => { act(() => root.unmount()); host.remove(); });

  it('session end keeps the session until the desk finishes it, then sign-in with the message', () => {
    localStorage.setItem('agent_token', jwt());
    localStorage.setItem('agent_info', JSON.stringify({ agent_id: 'a1' }));
    act(() => root.render(createElement(Probe)));
    expect(auth.isAuthenticated).toBe(true);

    act(() => { session.markSessionEnded('session_revoked'); });
    expect(auth.sessionEnded).toBe(true);
    expect(auth.isAuthenticated).toBe(true); // a live call may still need the desk

    act(() => auth.finishEndedSession());
    expect(auth.isAuthenticated).toBe(false);
    expect(auth.notice).toBe('Your session has ended. Please sign in again.');
    expect(localStorage.getItem('agent_token')).toBeNull();
    expect(session.isSessionEnded()).toBe(false); // the next sign-in starts clean
  });

  it('token expiry during the session goes through the same path (not a silent clear)', () => {
    vi.useFakeTimers();
    try {
      localStorage.setItem('agent_token', jwt(30));
      localStorage.setItem('agent_info', JSON.stringify({ agent_id: 'a1' }));
      act(() => root.render(createElement(Probe)));
      act(() => { vi.advanceTimersByTime(61_000); });
      expect(auth.sessionEnded).toBe(true);
      expect(auth.isAuthenticated).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('page opened with an expired token → sign-in with the message', () => {
    localStorage.setItem('agent_token', jwt(-10));
    localStorage.setItem('agent_info', JSON.stringify({ agent_id: 'a1' }));
    act(() => root.render(createElement(Probe)));
    expect(auth.isAuthenticated).toBe(false);
    expect(auth.notice).toBe(session.SESSION_ENDED_MESSAGE);
  });

  it('Login shows the message once in a polite live region', () => {
    act(() => root.render(createElement(Login, { onLogin: () => {}, theme: { isDark: false, toggle: () => {} }, notice: session.SESSION_ENDED_MESSAGE })));
    const region = host.querySelector('[aria-live="polite"]');
    expect(region).not.toBeNull();
    expect(region.textContent).toBe('Your session has ended. Please sign in again.');
    expect(host.textContent.split('Your session has ended').length - 1).toBe(1);
  });
});
