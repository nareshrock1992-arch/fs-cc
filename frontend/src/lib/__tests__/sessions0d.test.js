/**
 * FS-CC 0d PR 1 — portal side of the session contract (brief §8): `X-User-Active` only after
 * real input, the login page's words per reason, 5xx / 503 never sign out and slow the polls,
 * `X-Session-Expires-At` is remembered, Sign out calls the server, and the live connection
 * ends the session on `client:revoked {code:'session_revoked'}`. Fake API / fake socket only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';

const h = vi.hoisted(() => ({ token: 'tok-zz', handlers: new Map(), emitted: [], connected: true, connect: null }));

vi.mock('../../hooks/useAuth.js', () => ({
  getToken: () => h.token,
  clearToken: vi.fn(() => { h.token = null; }),
  setToken: vi.fn((t) => { h.token = t; window.dispatchEvent(new Event('cc-token-changed')); }),
}));
vi.mock('socket.io-client', () => ({
  io: () => ({
    get connected() { return h.connected; },
    on: (evt, fn) => { const s = h.handlers.get(evt) || []; s.push(fn); h.handlers.set(evt, s); },
    off: () => {},
    emit: (evt, data) => h.emitted.push([evt, data]),
    connect: (...a) => h.connect(...a),
  }),
}));

const session = await import('../session.js');
const { api, Auth, renewSession } = await import('../../api/client.js');
await import('../../api/socket.js');
const { clearToken } = await import('../../hooks/useAuth.js');
const activity = await import('../userActivity.js');
const health = await import('../authHealth.js');
const expiry = await import('../sessionExpiry.js');

const fire = (evt, data) => (h.handlers.get(evt) || []).forEach((fn) => fn(data));
const go = vi.fn();
const ok = (headers = {}) => async (cfg) => ({ status: 200, statusText: 'OK', data: {}, headers, config: cfg });
const fail = (status, body = {}) => async (cfg) => {
  const err = new Error(`Request failed with status code ${status}`);
  err.config = cfg; err.response = { status, data: body, config: cfg, headers: {} };
  throw err;
};
const auths = () => h.emitted.filter(([e]) => e === 'supervisor:authenticate');

beforeEach(() => {
  h.token = 'tok-zz'; h.emitted = []; h.connected = true; h.connect = vi.fn();
  sessionStorage.clear(); go.mockClear(); clearToken.mockClear();
  session._resetSessionForTests();
  session.sessionNav.go = go;
  activity._resetActivityForTests();
  health._resetAuthHealthForTests();
  expiry.clearSessionExpiry();
  window.history.replaceState(null, '', '/live-ops');
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); window.history.replaceState(null, '', '/'); });

describe('X-User-Active', () => {
  const sentHeader = async () => {
    let seen;
    await api.get('/stats/queues', { adapter: async (cfg) => { seen = cfg.headers['X-User-Active']; return ok()(cfg); } });
    return seen;
  };

  it('is not sent before any real input (background polls alone do not count)', async () => {
    expect(await sentHeader()).toBeUndefined();
  });
  it('is sent within 60 s of a key, click/pointer or focus, then stops', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-26T10:00:00Z'));
    for (const evt of [new KeyboardEvent('keydown'), new Event('pointerdown'), new MouseEvent('click'), new FocusEvent('focus')]) {
      activity._resetActivityForTests();
      window.dispatchEvent(evt);
      expect(await sentHeader()).toBe('1');
    }
    vi.setSystemTime(new Date('2026-12-26T10:00:59Z'));
    expect(await sentHeader()).toBe('1');
    vi.setSystemTime(new Date('2026-12-26T10:01:01Z'));
    expect(await sentHeader()).toBeUndefined();
  });
  it('focus moved by code to a field does not count', async () => {
    const input = document.createElement('input'); document.body.appendChild(input);
    input.focus();
    input.dispatchEvent(new FocusEvent('focus'));
    expect(await sentHeader()).toBeUndefined();
    input.remove();
  });
  it('is never sent without a sign-in token', async () => {
    window.dispatchEvent(new KeyboardEvent('keydown'));
    h.token = null;
    expect(await sentHeader()).toBeUndefined();
  });
});

describe('401 session_revoked: the login page says why', () => {
  const cases = [
    [{ reason: 'ended', endedBy: 'Ann Lee' }, 'Your session was ended by Ann Lee. Please sign in again.'],
    [{ reason: 'ended' },                     'Your session was ended. Please sign in again.'],
    [{ reason: 'signed_out' },                'You were signed out. Please sign in again.'],
    [{ reason: 'expired' },                   'Your session reached its time limit. Please sign in again.'],
    [{ reason: 'idle' },                      'You were signed out because the portal was not used for a while. Please sign in again.'],
    [{ reason: 'revoked' },                   'Your account was changed, so you were signed out. Please sign in again.'],
    [{ reason: 'no_session' },                'Your session has ended. Please sign in again.'],
    [{ reason: 'something_new' },             'Your session has ended. Please sign in again.'],
  ];
  for (const [extra, words] of cases) {
    it(`${extra.reason}${extra.endedBy ? ' by a name' : ''}`, async () => {
      await api.get('/agents', { adapter: fail(401, { error: 'x', code: 'session_revoked', ...extra }) }).catch(() => {});
      expect(go).toHaveBeenCalledTimes(1);
      expect(clearToken).toHaveBeenCalledTimes(1);
      expect(session.peekSessionNotice()).toBe(words);
    });
  }
  it('endedBy is ignored for other reasons and trimmed of control characters', () => {
    expect(session.sessionEndedMessage('idle', 'Ann')).not.toContain('Ann');
    expect(session.sessionEndedMessage('ended', ' Ann\nLee ')).toBe('Your session was ended by AnnLee. Please sign in again.');
  });
  it('the old `session_expired` code keeps the general message', async () => {
    await api.get('/agents', { adapter: fail(401, { error: 'x', code: 'session_expired', reason: 'idle' }) }).catch(() => {});
    expect(session.peekSessionNotice()).toBe('Your session has ended. Please sign in again.');
  });
});

describe('server cannot check the sign-in (503 auth_unavailable) and other 5xx', () => {
  it('503 auth_unavailable: token kept, note on, polls paused with growing pauses; a good answer clears it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-26T10:00:00Z'));
    const poll = vi.fn();
    const gated = health.pollGate(poll);
    await api.get('/calls/live', { adapter: fail(503, { error: 'x', code: 'auth_unavailable' }) }).catch(() => {});
    expect(go).not.toHaveBeenCalled();
    expect(clearToken).not.toHaveBeenCalled();
    expect(health.isAuthUnavailable()).toBe(true);
    gated(); expect(poll).not.toHaveBeenCalled();
    vi.setSystemTime(new Date('2026-12-26T10:00:05Z'));          // first pause: 5 s
    gated(); expect(poll).toHaveBeenCalledTimes(1);
    await api.get('/calls/live', { adapter: fail(503, { error: 'x', code: 'auth_unavailable' }) }).catch(() => {});
    vi.setSystemTime(new Date('2026-12-26T10:00:14Z'));          // second pause: 10 s
    gated(); expect(poll).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date('2026-12-26T10:00:15Z'));
    gated(); expect(poll).toHaveBeenCalledTimes(2);
    await api.get('/calls/live', { adapter: ok() });
    expect(health.isAuthUnavailable()).toBe(false);
    expect(health.pollsPaused()).toBe(false);
  });
  it('502 / 504 / no answer: no sign-out, polls paused, no sign-in note', async () => {
    for (const adapter of [fail(502), fail(504), async (cfg) => { const e = new Error('Network Error'); e.config = cfg; throw e; }]) {
      health._resetAuthHealthForTests();
      await api.get('/stats/queues', { adapter }).catch(() => {});
      expect(health.pollsPaused()).toBe(true);
      expect(health.isAuthUnavailable()).toBe(false);
    }
    expect(go).not.toHaveBeenCalled();
    expect(clearToken).not.toHaveBeenCalled();
  });
  it('a plain 500 from one request: no sign-out and the other polls keep their pace', async () => {
    await api.get('/reports/cdr', { adapter: fail(500, { error: 'boom' }) }).catch(() => {});
    expect(go).not.toHaveBeenCalled();
    expect(health.pollsPaused()).toBe(false);
  });
});

describe('X-Session-Expires-At', () => {
  it('is remembered from an answer', async () => {
    await api.get('/stats/queues', { adapter: ok({ 'x-session-expires-at': '2026-12-26T18:00:00.000Z' }) });
    expect(expiry.getSessionExpiry()).toBe(Date.parse('2026-12-26T18:00:00.000Z'));
  });
  it('an answer to a request sent with an older token does not move it', async () => {
    await api.get('/stats/queues', { adapter: ok({ 'x-session-expires-at': '2026-12-26T18:00:00.000Z' }) });
    await api.get('/stats/queues', { adapter: async (cfg) => { h.token = 'tok-new'; return ok({ 'x-session-expires-at': '2026-12-26T17:00:00.000Z' })(cfg); } });
    expect(expiry.getSessionExpiry()).toBe(Date.parse('2026-12-26T18:00:00.000Z'));
  });
  it('is forgotten on sign-out', async () => {
    expiry.setSessionExpiry('2026-12-26T18:00:00.000Z');
    h.token = null;
    window.dispatchEvent(new Event('cc-token-changed'));
    expect(expiry.getSessionExpiry()).toBeNull();
  });
});

describe('Sign out calls the server', () => {
  it('POST /auth/logout with this token', async () => {
    const post = vi.spyOn(axios, 'post').mockResolvedValue({ status: 200, data: { ok: true } });
    await expect(Auth.logout()).resolves.toBe(true);
    expect(post).toHaveBeenCalledTimes(1);
    const [url, body, cfg] = post.mock.calls[0];
    expect(url).toMatch(/\/auth\/logout$/);
    expect(body).toBeNull();
    expect(cfg.headers.Authorization).toBe('Bearer tok-zz');
  });
  it('a failed call never throws and never starts the "session ended" flow', async () => {
    vi.spyOn(axios, 'post').mockRejectedValue(Object.assign(new Error('x'), { response: { status: 401, data: {} } }));
    await expect(Auth.logout()).resolves.toBe(false);
    expect(go).not.toHaveBeenCalled();
  });
  it('no token: nothing sent', async () => {
    const post = vi.spyOn(axios, 'post');
    h.token = null;
    await expect(Auth.logout()).resolves.toBe(false);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('live connection: client:revoked with code session_revoked', () => {
  afterEach(() => { fire('supervisor:authenticated', {}); });

  it('ends the session at once with the reason and name, without re-authenticating', () => {
    fire('connect');                                   // authenticated with tok-zz
    const n = auths().length;
    fire('client:revoked', { reason: 'ended', code: 'session_revoked', endedBy: 'Sam Ortiz' });
    expect(auths().length).toBe(n);
    expect(go).toHaveBeenCalledTimes(1);
    expect(clearToken).toHaveBeenCalledTimes(1);
    expect(session.peekSessionNotice()).toBe('Your session was ended by Sam Ortiz. Please sign in again.');
  });
  it('a revoke for the older session after a new token was stored: reconnects with the new token, no sign-out', () => {
    fire('connect');
    h.token = 'tok-new';
    fire('client:revoked', { reason: 'revoked', code: 'session_revoked' });
    expect(go).not.toHaveBeenCalled();
    expect(auths().at(-1)[1].token).toBe('tok-new');
    h.connected = false;
    fire('disconnect', 'io server disconnect');
    expect(h.connect).toHaveBeenCalledTimes(1);
  });
  it('a revoke without a code keeps today\'s re-authenticate behaviour', () => {
    fire('client:revoked', { reason: 'permissions_changed' });
    expect(go).not.toHaveBeenCalled();
    expect(auths().at(-1)[1].token).toBe('tok-zz');
  });
  it('a server disconnect without a pending reconnect does not reconnect by itself', () => {
    h.connected = false;
    fire('disconnect', 'io server disconnect');
    expect(h.connect).not.toHaveBeenCalled();
  });
  it('signing in while the connection is closed opens it again', () => {
    h.connected = false;
    window.dispatchEvent(new Event('cc-token-changed'));
    expect(h.connect).toHaveBeenCalledTimes(1);
    h.token = null;
    window.dispatchEvent(new Event('cc-token-changed'));
    expect(h.connect).toHaveBeenCalledTimes(1);
  });
  it('supervisor:auth-error still retries and never signs out', () => {
    vi.useFakeTimers();
    fire('connect');
    const req = auths().at(-1)[1].reqId;
    const n = auths().length;
    fire('supervisor:auth-error', { code: 'auth_unavailable', reqId: req });
    vi.advanceTimersByTime(2000);
    expect(auths().length).toBe(n + 1);
    expect(go).not.toHaveBeenCalled();
  });
});

describe('Renew (in-place sign-in)', () => {
  afterEach(() => { fire('supervisor:authenticated', {}); });

  it('login with a renew token sends it as Authorization; the Login page call sends none', async () => {
    const post = vi.spyOn(axios, 'post').mockResolvedValue({ status: 200, data: { token: 't' } });
    await Auth.login('zz-test-admin', 'zz-secret', 'tok-zz');
    expect(post.mock.calls[0][2].headers.Authorization).toBe('Bearer tok-zz');
    await Auth.login('zz-test-admin', 'zz-secret');
    expect(post.mock.calls[1][2]).toBeUndefined();
  });

  it('session_renewed before the new token arrived: no sign-out, waits, then uses the new token', () => {
    fire('connect');
    const n = auths().length;
    fire('client:revoked', { code: 'session_renewed', reason: 'renewed' });
    expect(go).not.toHaveBeenCalled();
    expect(clearToken).not.toHaveBeenCalled();
    expect(auths().length).toBe(n);                       // not with the old token
    h.connected = false;
    fire('disconnect', 'io server disconnect');           // server drops the old session's socket
    expect(h.connect).not.toHaveBeenCalled();             // still the old token: wait for the new one
    h.token = 'tok-new';
    window.dispatchEvent(new Event('cc-token-changed'));  // the sign-in reply stored it
    expect(h.connect).toHaveBeenCalledTimes(1);
    h.connected = true;
    fire('connect');
    expect(auths().at(-1)[1].token).toBe('tok-new');
    expect(go).not.toHaveBeenCalled();
  });

  it('session_renewed after the new token was stored: re-authenticates at once, reconnects after the drop', () => {
    fire('connect');
    h.token = 'tok-new';
    fire('client:revoked', { code: 'session_renewed' });
    expect(auths().at(-1)[1].token).toBe('tok-new');
    h.connected = false;
    fire('disconnect', 'io server disconnect');
    expect(h.connect).toHaveBeenCalledTimes(1);
    expect(go).not.toHaveBeenCalled();
  });

  it('connected and the new token arrives: authenticates with it on the same connection', () => {
    fire('connect');
    fire('client:revoked', { code: 'session_renewed' });
    h.token = 'tok-new';
    window.dispatchEvent(new Event('cc-token-changed'));
    expect(auths().at(-1)[1].token).toBe('tok-new');
    expect(go).not.toHaveBeenCalled();
  });

  it('fallback: no new token after the wait → re-authenticates with the stored token, never ends the session itself', () => {
    vi.useFakeTimers();
    fire('connect');
    const n = auths().length;
    fire('client:revoked', { code: 'session_renewed' });
    vi.advanceTimersByTime(4999);
    expect(auths().length).toBe(n);
    vi.advanceTimersByTime(1);
    expect(auths().length).toBe(n + 1);
    expect(go).not.toHaveBeenCalled();
  });

  it('a late 401 for the old token after the swap is ignored', async () => {
    const adapter = async (cfg) => { h.token = 'tok-new'; return fail(401, { error: 'x', code: 'session_revoked', reason: 'signed_out' })(cfg); };
    await api.get('/stats/queues', { adapter }).catch(() => {});
    expect(go).not.toHaveBeenCalled();
    expect(clearToken).not.toHaveBeenCalled();
  });
});

describe('Renew race: 401 for the token being renewed', () => {
  const deferred = () => { let r, j; const p = new Promise((a, b) => { r = a; j = b; }); return { p, r, j }; };
  const later = '2026-12-27T02:00:00.000Z';

  it('stores the new token and limit, sends the old token with the sign-in', async () => {
    const post = vi.spyOn(axios, 'post').mockResolvedValue({ status: 200, data: { token: 'tok-new', session: { expiresAt: later } } });
    await renewSession('zz-test-admin', 'zz-secret');
    expect(post.mock.calls[0][2].headers.Authorization).toBe('Bearer tok-zz');
    expect(h.token).toBe('tok-new');
    expect(expiry.getSessionExpiry()).toBe(Date.parse(later));
  });
  it('a poll with the old token gets 401 while the renew is in flight: no sign-out, dropped after the new token', async () => {
    const d = deferred();
    vi.spyOn(axios, 'post').mockReturnValue(d.p);
    const renewing = renewSession('zz-test-admin', 'zz-secret');
    await api.get('/stats/queues', { adapter: fail(401, { error: 'x', code: 'session_revoked', reason: 'no_session' }) }).catch(() => {});
    expect(go).not.toHaveBeenCalled();
    expect(clearToken).not.toHaveBeenCalled();
    d.r({ status: 200, data: { token: 'tok-new', session: { expiresAt: later } } });
    await renewing;
    expect(go).not.toHaveBeenCalled();
    expect(h.token).toBe('tok-new');
  });
  it('renew failed (wrong password) and the old session really ended: the held 401 ends it then', async () => {
    const d = deferred();
    vi.spyOn(axios, 'post').mockReturnValue(d.p);
    const renewing = renewSession('zz-test-admin', 'wrong');
    await api.get('/stats/queues', { adapter: fail(401, { error: 'x', code: 'session_revoked', reason: 'expired' }) }).catch(() => {});
    expect(go).not.toHaveBeenCalled();
    d.j(Object.assign(new Error('x'), { response: { status: 401, data: { error: 'Invalid credentials' } } }));
    await expect(renewing).rejects.toBeTruthy();
    expect(go).toHaveBeenCalledTimes(1);
    expect(session.peekSessionNotice()).toBe('Your session reached its time limit. Please sign in again.');
  });
  it('renew failed and no 401 came: the session stays', async () => {
    vi.spyOn(axios, 'post').mockRejectedValue(Object.assign(new Error('x'), { response: { status: 401, data: {} } }));
    await expect(renewSession('zz-test-admin', 'wrong')).rejects.toBeTruthy();
    expect(go).not.toHaveBeenCalled();
    expect(h.token).toBe('tok-zz');
  });
});
