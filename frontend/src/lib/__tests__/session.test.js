/**
 * F-1a P2 — "session ended" in the portal: one redirect for many 401s, the page is remembered
 * (relative paths only), the live connection re-authenticates after 'client:revoked'.
 * Fake API and fake socket only; no backend.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ token: 'tok-zz', handlers: new Map(), emitted: [] }));

vi.mock('../../hooks/useAuth.js', () => ({
  getToken: () => h.token,
  clearToken: vi.fn(() => { h.token = null; }),
}));
vi.mock('socket.io-client', () => ({
  io: () => ({
    connected: false,
    on: (evt, fn) => { const s = h.handlers.get(evt) || []; s.push(fn); h.handlers.set(evt, s); },
    off: () => {},
    emit: (evt, data) => h.emitted.push([evt, data]),
  }),
}));

const session = await import('../session.js');
const { api } = await import('../../api/client.js');
await import('../../api/socket.js');
const { clearToken } = await import('../../hooks/useAuth.js');

const fire = (evt, data) => (h.handlers.get(evt) || []).forEach((fn) => fn(data));
const go = vi.fn();
const fail401 = (body = { error: 'Session ended', code: 'session_revoked' }) => async (cfg) => {
  const err = new Error('Request failed with status code 401');
  err.config = cfg; err.response = { status: 401, data: body, config: cfg };
  throw err;
};

beforeEach(() => {
  h.token = 'tok-zz'; h.emitted = [];
  sessionStorage.clear(); go.mockClear(); clearToken.mockClear();
  session._resetSessionForTests();
  session.sessionNav.go = go;
  window.history.replaceState(null, '', '/agents?q=zz');
});
afterEach(() => { window.history.replaceState(null, '', '/'); });

describe('safe return path', () => {
  it('accepts only relative paths inside the app', () => {
    expect(session.safeReturnPath('/agents?q=zz')).toBe('/agents?q=zz');
    expect(session.safeReturnPath('/')).toBe('/');
    for (const bad of ['//evil.example/x', '/\\evil.example', 'https://evil.example', 'javascript:alert(1)',
      'agents', '', null, undefined, '/login', '/login?x=1', '/a\nb']) {
      expect(session.safeReturnPath(bad)).toBeNull();
    }
  });
  it('takeReturnPath falls back to the dashboard and is used once', () => {
    expect(session.takeReturnPath()).toBe('/');
    sessionStorage.setItem('cc-return-to', '//evil.example');
    expect(session.takeReturnPath()).toBe('/');
    sessionStorage.setItem('cc-return-to', '/reports?from=2026-12-01');
    expect(session.takeReturnPath()).toBe('/reports?from=2026-12-01');
    expect(session.takeReturnPath()).toBe('/');
  });
});

describe('401 from the API', () => {
  it('many failing requests at once: token cleared, one redirect, page and message remembered', async () => {
    const adapter = fail401();
    const calls = await Promise.allSettled([1, 2, 3, 4].map(() => api.get('/stats/dashboard', { adapter })));
    expect(calls.every((c) => c.status === 'rejected')).toBe(true);
    expect(go).toHaveBeenCalledTimes(1);
    expect(go).toHaveBeenCalledWith('/login');
    expect(clearToken).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem('cc-return-to')).toBe('/agents?q=zz');
    expect(session.peekSessionNotice()).toBe('Your session has ended. Please sign in again.');
    session.clearSessionNotice();
    expect(session.peekSessionNotice()).toBe('');
  });
  it('an older server (401 without a code) is treated the same', async () => {
    await api.get('/agents', { adapter: fail401({ error: 'Invalid or expired token' }) }).catch(() => {});
    expect(go).toHaveBeenCalledTimes(1);
    expect(session.peekSessionNotice()).not.toBe('');
  });
  it('a request without a token (never signed in) goes to sign-in without the message', async () => {
    h.token = null;
    await api.get('/agents', { adapter: fail401() }).catch(() => {});
    expect(go).toHaveBeenCalledTimes(1);
    expect(session.peekSessionNotice()).toBe('');
  });
  it('a 401 for a request sent with an older token (own password reset stored a new one) is ignored', async () => {
    const adapter = async (cfg) => {
      h.token = 'tok-new';                       // the reset reply stored a new token meanwhile
      return fail401()(cfg);
    };
    await api.get('/stats/dashboard', { adapter }).catch(() => {});
    expect(go).not.toHaveBeenCalled();
    expect(clearToken).not.toHaveBeenCalled();
  });
  it('other errors do not end the session', async () => {
    const adapter = async (cfg) => { const e = new Error('x'); e.config = cfg; e.response = { status: 403, data: {} }; throw e; };
    await api.get('/users', { adapter }).catch(() => {});
    expect(go).not.toHaveBeenCalled();
    expect(clearToken).not.toHaveBeenCalled();
  });
  it('on the login page itself: no redirect loop', async () => {
    window.history.replaceState(null, '', '/login');
    await api.get('/agents', { adapter: fail401() }).catch(() => {});
    expect(go).not.toHaveBeenCalled();
  });
});

describe('live connection revoked', () => {
  const auths = () => h.emitted.filter(([e]) => e === 'supervisor:authenticate');
  const lastReq = () => auths().at(-1)?.[1]?.reqId;
  afterEach(() => { vi.useRealTimers(); fire('supervisor:authenticated', {}); });

  it('client:revoked → re-sends the token with a reqId; auth-failed for it → session ended', () => {
    fire('client:revoked', { reason: 'user_changed' });
    expect(auths().at(-1)[1]).toEqual({ token: 'tok-zz', reqId: expect.any(String) });
    expect(go).not.toHaveBeenCalled();
    fire('supervisor:auth-failed', { code: 'session_revoked', reqId: lastReq() });
    expect(go).toHaveBeenCalledTimes(1);
    expect(session.peekSessionNotice()).not.toBe('');
  });
  it('older server (no reqId, no code): auth-failed after a revoke still ends the session', () => {
    fire('client:revoked', {});
    fire('supervisor:auth-failed', {});
    expect(go).toHaveBeenCalledTimes(1);
  });
  it('a reply to an older attempt is ignored', () => {
    fire('client:revoked', {});
    const old = lastReq();
    fire('client:revoked', {});
    expect(lastReq()).not.toBe(old);
    fire('supervisor:auth-failed', { code: 'session_revoked', reqId: old });
    expect(go).not.toHaveBeenCalled();
  });
  it('re-authenticated after the revoke: the session stays', () => {
    fire('client:revoked', { reason: 'permissions_changed' });
    fire('supervisor:authenticated', { reqId: lastReq() });
    fire('supervisor:auth-failed', {});
    expect(go).not.toHaveBeenCalled();
  });
  it('own password reset: waits before re-authenticating, so the new token is used', () => {
    vi.useFakeTimers();
    const n = auths().length;
    fire('client:revoked', { reason: 'password_reset' });
    expect(auths().length).toBe(n);              // not yet: the HTTP reply brings the token
    h.token = 'tok-new';
    vi.advanceTimersByTime(800);
    expect(auths().at(-1)[1].token).toBe('tok-new');
    fire('supervisor:authenticated', { reqId: lastReq() });
    expect(go).not.toHaveBeenCalled();
  });
  it('refused with an old token while a newer one is stored: tries the new one, no sign-out', () => {
    fire('client:revoked', { reason: 'account_changed' });
    const old = lastReq();
    h.token = 'tok-new';
    fire('supervisor:auth-failed', { code: 'session_revoked', reqId: old });
    expect(go).not.toHaveBeenCalled();
    expect(auths().at(-1)[1].token).toBe('tok-new');
    // The new token is refused too: now the session ends.
    fire('supervisor:auth-failed', { code: 'session_revoked', reqId: lastReq() });
    expect(go).toHaveBeenCalledTimes(1);
  });
  it('auth-failed without a revoke and without a code does not sign the user out', () => {
    fire('supervisor:auth-failed', {});
    expect(go).not.toHaveBeenCalled();
  });
  it('auth-error (server cannot check) never ends the session: retries after 2 s, 5 s, 10 s, then every 30 s', () => {
    vi.useFakeTimers();
    fire('client:revoked', {});
    const waits = [2000, 5000, 10000, 30000, 30000];
    for (const ms of waits) {
      const n = auths().length;
      fire('supervisor:auth-error', { code: 'auth_unavailable', reqId: lastReq() });
      vi.advanceTimersByTime(ms - 1);
      expect(auths().length).toBe(n);
      vi.advanceTimersByTime(1);
      expect(auths().length).toBe(n + 1);
    }
    expect(go).not.toHaveBeenCalled();
    expect(clearToken).not.toHaveBeenCalled();
    // Success stops the retries.
    fire('supervisor:auth-error', { code: 'auth_unavailable', reqId: lastReq() });
    fire('supervisor:authenticated', { reqId: lastReq() });
    const n = auths().length;
    vi.advanceTimersByTime(60_000);
    expect(auths().length).toBe(n);
  });
  it('auth-error retries stop when the user signs out', () => {
    vi.useFakeTimers();
    fire('client:revoked', {});
    fire('supervisor:auth-error', { code: 'auth_unavailable', reqId: lastReq() });
    h.token = null;
    window.dispatchEvent(new Event('cc-token-changed'));
    const n = auths().length;
    vi.advanceTimersByTime(60_000);
    expect(auths().length).toBe(n);
  });
});
