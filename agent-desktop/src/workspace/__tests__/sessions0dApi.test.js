/**
 * 0d sessions (PR 1, §8 contract) — API client, socket and session state on the desk.
 * Real modules; fetch and the socket.io transport are fakes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const fakeSocket = vi.hoisted(() => {
  const handlers = {};
  return {
    connected: true,
    handlers,
    emitted: [],
    connect: null,
    disconnect: null,
    on(ev, fn) { (handlers[ev] ||= []).push(fn); },
    off() {},
    emit(ev, payload) { this.emitted.push([ev, payload]); },
    fire(ev, payload) { (handlers[ev] || []).forEach((fn) => fn(payload)); },
  };
});
vi.mock('socket.io-client', () => ({ io: () => fakeSocket }));

const session = await import('../../api/session.js');
const activity = await import('../../api/activity.js');
const { api } = await import('../../api/client.js');
const { authenticateAgent, cancelAuthRetry, renewSocketSession } = await import('../../api/socket.js');
const { useAgentAuth } = await import('../../hooks/useAgentAuth.js');

function jwt(expSecondsFromNow = 3600) {
  const b64 = (o) => btoa(JSON.stringify(o)).replace(/=+$/, '');
  return `${b64({ alg: 'none' })}.${b64({ exp: Math.floor(Date.now() / 1000) + expSecondsFromNow })}.sig`;
}
const reply = (status, body, headers = {}) => ({
  ok: status < 400, status, statusText: 'x', json: async () => body,
  headers: { get: (k) => headers[k] ?? null },
});
const sentHeaders = (fetchMock, i) => fetchMock.mock.calls[i][1].headers;

beforeEach(() => {
  session.resetSessionEnded();
  session.__resetSessionInfoForTests();
  activity.__resetActivityForTests();
  localStorage.clear();
  fakeSocket.emitted.length = 0;
  fakeSocket.connected = true;
  fakeSocket.connect = vi.fn();
  fakeSocket.disconnect = vi.fn();
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => { vi.unstubAllGlobals(); authenticateAgent(null); cancelAuthRetry(); vi.useRealTimers(); });

describe('X-User-Active — only after real activity', () => {
  it('not sent for polls alone; sent within 60 s of a key press, then no more', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-26T10:00:00Z'));
    localStorage.setItem('agent_token', jwt());
    const fetchMock = vi.fn(async () => reply(200, []));
    vi.stubGlobal('fetch', fetchMock);

    await api.queues();
    expect(sentHeaders(fetchMock, 0)['X-User-Active']).toBeUndefined();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    await api.queues();
    expect(sentHeaders(fetchMock, 1)['X-User-Active']).toBe('1');

    vi.setSystemTime(new Date('2026-12-26T10:00:59Z'));
    await api.queues();
    expect(sentHeaders(fetchMock, 2)['X-User-Active']).toBe('1');

    vi.setSystemTime(new Date('2026-12-26T10:01:01Z'));
    await api.queues();
    expect(sentHeaders(fetchMock, 3)['X-User-Active']).toBeUndefined();
  });

  it.each(['pointerdown', 'click', 'focus'])('%s counts as activity', async (ev) => {
    localStorage.setItem('agent_token', jwt());
    const fetchMock = vi.fn(async () => reply(200, []));
    vi.stubGlobal('fetch', fetchMock);
    window.dispatchEvent(new Event(ev));
    await api.queues();
    expect(sentHeaders(fetchMock, 0)['X-User-Active']).toBe('1');
  });
});

describe('401 session_revoked — reason and who are kept', () => {
  it('ended by a supervisor: message names them, in-call variant says do not refresh', async () => {
    localStorage.setItem('agent_token', jwt());
    vi.stubGlobal('fetch', vi.fn(async () => reply(401, { error: 'Session ended', code: 'session_revoked', reason: 'ended', endedBy: 'Sam Supervisor' })));
    await expect(api.queues()).rejects.toMatchObject({ status: 401 });
    const info = session.sessionEndInfo();
    expect(info).toEqual({ code: 'session_revoked', reason: 'ended', endedBy: 'Sam Supervisor' });
    expect(session.sessionEndedMessage(info, { inCall: true })).toBe(
      'Your session was ended by Sam Supervisor — finish this call, then sign in again. Do not refresh this page until the call ends.');
    expect(session.sessionEndedMessage(info)).toBe('Your session was ended by Sam Supervisor. Please sign in again.');
  });

  it.each([
    ['expired', 'Your session has reached its time limit — finish this call'],
    ['idle', 'Your session ended because the desk was not used for a while'],
    ['signed_out', 'You were signed out of this desk from another device'],
    ['revoked', 'Your session has ended — finish this call'],
    ['no_session', 'Your session has ended — finish this call'],
  ])('reason %s → plain message', (reason, text) => {
    expect(session.sessionEndedMessage({ code: 'session_revoked', reason }, { inCall: true })).toContain(text);
  });
});

describe('503 auth_unavailable — never a sign-out, polls back off', () => {
  it('keeps the session, says retrying, holds polls back, lets actions through, recovers', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-26T10:00:00Z'));
    localStorage.setItem('agent_token', jwt());
    let down = true;
    const fetchMock = vi.fn(async () => (down ? reply(503, { error: 'x', code: 'auth_unavailable' }) : reply(200, [])));
    vi.stubGlobal('fetch', fetchMock);
    const seen = vi.fn();
    const off = session.onAuthUnavailableChange(seen);

    await expect(api.queues()).rejects.toMatchObject({ status: 503 });
    expect(session.isSessionEnded()).toBe(false);
    expect(session.isAuthUnavailable()).toBe(true);
    expect(seen).toHaveBeenCalledWith(true);
    expect(localStorage.getItem('agent_token')).not.toBeNull();

    // the next 3 s poll is not sent (back-off 3 s)
    vi.setSystemTime(new Date('2026-12-26T10:00:02Z'));
    await expect(api.queues()).rejects.toMatchObject({ code: 'auth_unavailable' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // an action the agent takes still goes out
    await expect(api.setStatus('On Break')).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // each 503 lengthens the wait (3 s, 6 s, 12 s …): the POST's 503 at :02 → next poll after :08
    vi.setSystemTime(new Date('2026-12-26T10:00:07Z'));
    await expect(api.queues()).rejects.toMatchObject({ code: 'auth_unavailable' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.setSystemTime(new Date('2026-12-26T10:00:09Z'));
    await expect(api.queues()).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    vi.setSystemTime(new Date('2026-12-26T10:00:20Z'));
    await expect(api.queues()).rejects.toMatchObject({ code: 'auth_unavailable' });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // back up: the session simply continues
    down = false;
    vi.setSystemTime(new Date('2026-12-26T10:01:00Z'));
    await api.queues();
    expect(session.isAuthUnavailable()).toBe(false);
    expect(seen).toHaveBeenLastCalledWith(false);
    expect(session.isSessionEnded()).toBe(false);
    off();
  });

  it('500 from one endpoint: not signed out, no back-off', async () => {
    localStorage.setItem('agent_token', jwt());
    vi.stubGlobal('fetch', vi.fn(async () => reply(500, { error: 'boom' })));
    await expect(api.callerHistory('1')).rejects.toMatchObject({ status: 500 });
    expect(session.isSessionEnded()).toBe(false);
    expect(session.isAuthUnavailable()).toBe(false);
  });
});

describe('X-Session-Expires-At', () => {
  it('is read from desk responses and from the sign-in response', async () => {
    localStorage.setItem('agent_token', jwt());
    vi.stubGlobal('fetch', vi.fn(async () => reply(200, [], { 'X-Session-Expires-At': '2026-12-26T17:40:00.000Z' })));
    await api.queues();
    expect(session.getSessionExpiresAt()).toBe(Date.parse('2026-12-26T17:40:00.000Z'));
    vi.stubGlobal('fetch', vi.fn(async () => reply(200, { token: 't', agent: {}, session: { sid: 's', expiresAt: '2026-12-27T05:40:00.000Z' } })));
    await api.login('a1', '1234');
    expect(session.getSessionExpiresAt()).toBe(Date.parse('2026-12-27T05:40:00.000Z'));
  });
});

describe('Socket — client:revoked session_revoked ends the session directly', () => {
  const authSends = () => fakeSocket.emitted.filter(([ev]) => ev === 'agent:authenticate');

  it('session_revoked → ended with reason and who, no re-authenticate', () => {
    authenticateAgent('tok-1');
    fakeSocket.emitted.length = 0;
    fakeSocket.fire('client:revoked', { code: 'session_revoked', reason: 'ended', endedBy: 'Sam' });
    expect(session.sessionEndInfo()).toEqual({ code: 'session_revoked', reason: 'ended', endedBy: 'Sam' });
    expect(authSends()).toHaveLength(0);
  });

  it('client:revoked without a code (permissions_changed) keeps re-authenticating', () => {
    authenticateAgent('tok-1');
    fakeSocket.emitted.length = 0;
    fakeSocket.fire('client:revoked', { reason: 'permissions_changed' });
    expect(authSends()).toHaveLength(1);
    expect(session.isSessionEnded()).toBe(false);
  });

  it('after sign-out a session_revoked does nothing', () => {
    authenticateAgent(null);
    fakeSocket.fire('client:revoked', { code: 'session_revoked', reason: 'ended' });
    expect(session.isSessionEnded()).toBe(false);
  });

  it('sign-in with a disconnected socket (server closed it) opens it again', () => {
    fakeSocket.connected = false;
    authenticateAgent('tok-new');
    expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
  });

  it('agent:auth-error still retries with back-off (no sign-out)', () => {
    vi.useFakeTimers();
    authenticateAgent('tok-1');
    const [, first] = authSends()[0];
    fakeSocket.emitted.length = 0;
    fakeSocket.fire('agent:auth-error', { reqId: first.reqId, code: 'auth_unavailable' });
    vi.advanceTimersByTime(2000);
    expect(authSends()).toHaveLength(1);
    expect(session.isSessionEnded()).toBe(false);
  });

  it('renewSocketSession opens a fresh connection (only the new session’s rooms)', () => {
    renewSocketSession();
    expect(fakeSocket.disconnect).toHaveBeenCalledTimes(1);
    expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
  });
});

describe('0d Renew — in-place sign-in keeps the desk and the phone', () => {
  const authSends = () => fakeSocket.emitted.filter(([ev]) => ev === 'agent:authenticate');

  it('renewLogin sends the current token; the normal sign-in sends none', async () => {
    localStorage.setItem('agent_token', 'old.token.x');
    const fetchMock = vi.fn(async () => reply(200, { token: 'new.token.y', agent: {}, session: { sid: 's2', expiresAt: '2030-01-01T00:00:00Z' } }));
    vi.stubGlobal('fetch', fetchMock);
    await api.renewLogin('alice', '1234');
    expect(sentHeaders(fetchMock, 0).Authorization).toBe('Bearer old.token.x');
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/agent-desk\/login$/);
    await api.login('alice', '1234');
    expect(sentHeaders(fetchMock, 1).Authorization).toBeUndefined();
  });

  it('wrong PIN on the in-place sign-in is not a session end', async () => {
    localStorage.setItem('agent_token', 'old.token.x');
    vi.stubGlobal('fetch', vi.fn(async () => reply(401, { error: 'Invalid credentials' })));
    await expect(api.renewLogin('alice', 'bad')).rejects.toThrow('Invalid credentials');
    expect(session.isSessionEnded()).toBe(false);
  });

  it('a 401 for a request sent with the old token after the swap is ignored', async () => {
    localStorage.setItem('agent_token', 'old.token.x');
    let release;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((r) => { release = () => r(reply(401, { code: 'session_revoked', reason: 'ended' })); })));
    const p = api.queues();
    localStorage.setItem('agent_token', 'new.token.y'); // renewed in place meanwhile
    release();
    await expect(p).rejects.toMatchObject({ status: 401 });
    expect(session.isSessionEnded()).toBe(false);
  });

  it('session_renewed, new token already on the page → re-authenticate with it, never an end', () => {
    authenticateAgent('old.token.x');
    localStorage.setItem('agent_token', 'new.token.y');
    fakeSocket.emitted.length = 0;
    fakeSocket.fire('client:revoked', { code: 'session_renewed' });
    expect(authSends()).toHaveLength(1);
    expect(authSends()[0][1].token).toBe('new.token.y');
    expect(session.isSessionEnded()).toBe(false);
  });

  it('session_renewed before the sign-in answer arrived → nothing sent with the old token, then the new one', () => {
    authenticateAgent('old.token.x');
    localStorage.setItem('agent_token', 'old.token.x');
    fakeSocket.emitted.length = 0;
    fakeSocket.fire('client:revoked', { code: 'session_renewed' });
    expect(authSends()).toHaveLength(0);
    fakeSocket.fire('connect'); // even a reconnect meanwhile sends nothing with the old token
    expect(authSends()).toHaveLength(0);
    authenticateAgent('new.token.y');
    expect(authSends()).toHaveLength(1);
    expect(authSends()[0][1].token).toBe('new.token.y');
    expect(session.isSessionEnded()).toBe(false);
  });

  it('session_renewed then the server closes the socket → it is opened again', () => {
    authenticateAgent('old.token.x');
    localStorage.setItem('agent_token', 'new.token.y');
    fakeSocket.fire('client:revoked', { code: 'session_renewed' });
    fakeSocket.connect.mockClear();
    fakeSocket.connected = false;
    fakeSocket.fire('disconnect', 'io server disconnect');
    expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
    expect(session.isSessionEnded()).toBe(false);
  });

  it('a server disconnect without a renew is not reopened by this path', () => {
    authenticateAgent('tok-1');
    fakeSocket.connect.mockClear();
    fakeSocket.fire('disconnect', 'io server disconnect');
    expect(fakeSocket.connect).not.toHaveBeenCalled();
  });

  it('renew race: a poll with the old token gets 401 while the renew is in flight → not an end; later old-token 401s ignored', async () => {
    localStorage.setItem('agent_token', 'old.token.x');
    let releaseLogin;
    vi.stubGlobal('fetch', vi.fn((url) => (String(url).endsWith('/agent-desk/login')
      ? new Promise((r) => { releaseLogin = () => r(reply(200, { token: 'new.token.y', agent: {}, session: { sid: 's2', expiresAt: '2030-01-01T00:00:00Z' } })); })
      : Promise.resolve(reply(401, { code: 'session_revoked', reason: 'no_session' })))));
    const renew = api.renewLogin('alice', '1234');
    await expect(api.queues()).rejects.toMatchObject({ status: 401 });
    expect(session.isSessionEnded()).toBe(false);
    releaseLogin();
    await renew;
    expect(session.isSessionEnded()).toBe(false);
    // the desk has not stored the new token yet: another late poll with the old one
    await expect(api.calls()).rejects.toMatchObject({ status: 401 });
    expect(session.isSessionEnded()).toBe(false);
    localStorage.setItem('agent_token', 'new.token.y');
    expect(session.isSessionEnded()).toBe(false);
  });

  it('renew race: the renew fails (wrong PIN) → the held 401 is handled normally', async () => {
    localStorage.setItem('agent_token', 'other.token.q'); // a token that was never renewed
    let releaseLogin;
    vi.stubGlobal('fetch', vi.fn((url) => (String(url).endsWith('/agent-desk/login')
      ? new Promise((r) => { releaseLogin = () => r(reply(401, { error: 'Invalid credentials' })); })
      : Promise.resolve(reply(401, { code: 'session_revoked', reason: 'ended', endedBy: 'Sam' })))));
    const renew = api.renewLogin('alice', 'bad');
    await expect(api.queues()).rejects.toMatchObject({ status: 401 });
    expect(session.isSessionEnded()).toBe(false);
    releaseLogin();
    await expect(renew).rejects.toThrow('Invalid credentials');
    expect(session.sessionEndInfo()).toEqual({ code: 'session_revoked', reason: 'ended', endedBy: 'Sam' });
  });

  it('renew race: the renew fails with no 401 held → nothing ends', async () => {
    localStorage.setItem('agent_token', 'old.token.x');
    vi.stubGlobal('fetch', vi.fn(async () => reply(401, { error: 'Invalid credentials' })));
    await expect(api.renewLogin('alice', 'bad')).rejects.toThrow();
    expect(session.isSessionEnded()).toBe(false);
  });

  it('D3: after authenticateAgent(newToken) a server disconnect is not reopened by the renew path', () => {
    authenticateAgent('old.token.x');
    localStorage.setItem('agent_token', 'old.token.x');
    fakeSocket.fire('client:revoked', { code: 'session_renewed' });
    authenticateAgent('new.token.y');
    fakeSocket.connect.mockClear();
    fakeSocket.connected = false;
    fakeSocket.fire('disconnect', 'io server disconnect');
    expect(fakeSocket.connect).not.toHaveBeenCalled();
  });

  it('D3: renewSocketSession clears the reopen flag (only its own connect)', () => {
    authenticateAgent('old.token.x');
    localStorage.setItem('agent_token', 'new.token.y');
    fakeSocket.fire('client:revoked', { code: 'session_renewed' });
    fakeSocket.connect.mockClear();
    renewSocketSession();
    expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
    fakeSocket.connected = false;
    fakeSocket.fire('disconnect', 'io server disconnect');
    expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
  });

  it('no new token within 10 s → asks with the newest token, the server decides', () => {
    vi.useFakeTimers();
    authenticateAgent('old.token.x');
    localStorage.setItem('agent_token', 'old.token.x');
    fakeSocket.emitted.length = 0;
    fakeSocket.fire('client:revoked', { code: 'session_renewed' });
    vi.advanceTimersByTime(10_000);
    expect(authSends()).toHaveLength(1);
    expect(session.isSessionEnded()).toBe(false);
  });
});

describe('useAgentAuth — messages and in-place sign-in', () => {
  let host; let root; let auth;
  function Probe() { auth = useAgentAuth(); return null; }
  beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
  afterEach(() => { act(() => root.unmount()); host.remove(); });

  it('desk-phone agent: the sign-in page says who ended the session', () => {
    localStorage.setItem('agent_token', jwt());
    localStorage.setItem('agent_info', JSON.stringify({ agent_id: 'a1' }));
    act(() => root.render(createElement(Probe)));
    act(() => { session.markSessionEnded('session_revoked', { reason: 'ended', endedBy: 'Sam' }); });
    expect(auth.endInfo).toMatchObject({ reason: 'ended', endedBy: 'Sam' });
    act(() => auth.finishEndedSession());
    expect(auth.isAuthenticated).toBe(false);
    expect(auth.notice).toBe('Your session was ended by Sam. Please sign in again.');
  });

  it('renewSession replaces only the token: agent kept, still signed in, expiry from the new token', () => {
    const oldTok = jwt(300);
    localStorage.setItem('agent_token', oldTok);
    localStorage.setItem('agent_info', JSON.stringify({ agent_id: 'a1', status: 'Available' }));
    act(() => root.render(createElement(Probe)));
    const agentBefore = auth.agent;
    const newTok = jwt(12 * 3600);
    act(() => auth.renewSession(newTok));
    expect(auth.isAuthenticated).toBe(true);
    expect(auth.token).toBe(newTok);
    expect(auth.agent).toBe(agentBefore);
    expect(localStorage.getItem('agent_token')).toBe(newTok);
    expect(session.getSessionExpiresAt()).toBeGreaterThan(Date.now() + 11 * 3600_000);
  });
});
