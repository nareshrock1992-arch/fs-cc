// F-1a D3 — live connections: socket sign-ins re-check the database, and
// revokeSockets() ends a person's live access at once (client:revoked + every room left).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import jwt from 'jsonwebtoken';

vi.mock('../../../config/index.js', () => ({ config: { jwt: { secret: 'sock-secret' } } }));
const people = vi.hoisted(() => ({ users: {}, agents: {}, fail: false, gate: null, queries: 0 }));
vi.mock('../../../db/pool.js', () => ({
  query: async (sql, p = []) => {
    people.queries++;
    if (people.gate) await people.gate;              // hold the lookup (race tests)
    if (people.fail) throw new Error('db down');
    // 0d: the person row carries the token's session (open unless the test sets one)
    const open = { state: 'open', expiresAt: new Date(Date.now() + 3600_000).toISOString() };
    if (/FROM users WHERE id = \$1/.test(sql)) return { rows: people.users[p[0]] ? [{ session: p[1] ? open : null, ...people.users[p[0]] }] : [] };
    if (/FROM agents WHERE agent_id = \$1/.test(sql)) return { rows: people.agents[p[0]] ? [{ session: p[1] ? open : null, ...people.agents[p[0]] }] : [] };
    return { rows: [] };
  },
}));
const lapsed = vi.hoisted(() => ({ calls: [] }));
vi.mock('../../../services/loginSessionService.js', () => ({
  endLapsedSession: async (p) => { lapsed.calls.push(p); return []; },
}));
vi.mock('../../../services/eslService.js', async () => {
  const { EventEmitter: E } = await import('node:events');
  return { ccEvents: new E(), isConnected: () => true };
});

// Socket.IO stand-in: real rooms per socket, a sockets map like io.sockets.sockets.
const io = vi.hoisted(() => ({ onConnection: null, sockets: new Map() }));
vi.mock('socket.io', () => ({
  Server: class {
    constructor() { this.sockets = { sockets: io.sockets }; }
    on(ev, fn) { if (ev === 'connection') io.onConnection = fn; }
    to() { return { emit() {} }; }
  },
}));

const { initSocket, revokeSockets, SUBSCRIBERS } = await import('../../../services/socketService.js');
const { ccEvents } = await import('../../../services/eslService.js');

let n = 0;
function connect() {
  const handlers = {}; const sent = [];
  const id = `s${++n}`;
  const socket = {
    id, rooms: new Set([id]),
    on: (ev, fn) => { handlers[ev] = fn; },
    emit: (ev, p) => sent.push({ ev, p }),
    join: (r) => socket.rooms.add(r),
    leave: (r) => socket.rooms.delete(r),
  };
  io.sockets.set(id, socket);
  io.onConnection(socket);
  // 0d: the session:<sid> room is checked in loginSessions0d.test.js
  return { socket, handlers, sent, rooms: () => [...socket.rooms].filter((r) => r !== id && !r.startsWith('session:')) };
}
const SID = '11111111-1111-4111-8111-111111111111';
const tok = (p, opts) => jwt.sign({ sid: SID, ...p }, 'sock-secret', opts);   // 0d: tokens carry sid

beforeEach(() => {
  io.sockets.clear();
  ccEvents.removeAllListeners();
  people.users = {
    1: { id: 1, username: 'boss', role: 'admin', permissions: [], sessions_valid_after: null },
    2: { id: 2, username: 'sam', role: 'supervisor', permissions: [], sessions_valid_after: null },
  };
  people.agents = { a1: { agent_id: 'a1', full_name: 'Ann', active: true, sessions_valid_after: null } };
  people.fail = false; people.gate = null; people.queries = 0; lapsed.calls = [];
  initSocket({}, '*');
});

describe('socket sign-in reads the database (D3)', () => {
  it('supervisor: live role, socket.userId stored; deleted or reset user refused', async () => {
    const ok = connect();
    await ok.handlers['supervisor:authenticate']({ token: tok({ id: 2, role: 'admin' }) });   // token says admin
    expect(ok.rooms()).toEqual(['supervisors', SUBSCRIBERS, 'staff:masked']);
    expect(ok.socket.userId).toBe(2);
    expect(ok.sent.at(-1)).toEqual({ ev: 'supervisor:authenticated', p: { role: 'supervisor' } });   // database says supervisor

    delete people.users[2];
    const gone = connect();
    await gone.handlers['supervisor:authenticate']({ token: tok({ id: 2, role: 'supervisor' }) });
    expect(gone.rooms()).toEqual([]);
    expect(gone.sent.at(-1)).toEqual({ ev: 'supervisor:auth-failed', p: { code: 'session_revoked', reason: 'revoked' } });

    const now = Math.floor(Date.now() / 1000);
    people.users[1].sessions_valid_after = new Date((now - 60) * 1000);
    const reset = connect();
    await reset.handlers['supervisor:authenticate']({ token: tok({ id: 1, role: 'admin', iat: now - 3600 }) });
    expect(reset.rooms()).toEqual([]);
  });

  it('agent: deactivated, deleted or PIN-reset agent refused; active agent joins its room', async () => {
    const ok = connect();
    await ok.handlers['agent:authenticate']({ token: tok({ agentId: 'a1', role: 'agent' }) });
    expect(ok.rooms()).toEqual(['agent:a1', 'agents']);
    expect(ok.socket.agentId).toBe('a1');

    people.agents.a1.active = false;
    const off = connect();
    await off.handlers['agent:authenticate']({ token: tok({ agentId: 'a1', role: 'agent' }) });
    expect(off.rooms()).toEqual([]);
    expect(off.sent.at(-1)).toEqual({ ev: 'agent:auth-failed', p: { code: 'session_revoked', reason: 'revoked' } });
  });
});

describe('revokeSockets', () => {
  it('removes that user\'s sockets from every room, emits client:revoked, leaves others alone', async () => {
    const sup = connect(); await sup.handlers['supervisor:authenticate']({ token: tok({ id: 2, role: 'supervisor' }) });
    const adm = connect(); await adm.handlers['supervisor:authenticate']({ token: tok({ id: 1, role: 'admin' }) });
    sup.socket.join('queue:extra');   // any room, also future ones
    expect(revokeSockets({ userId: 2 }, 'permissions_changed')).toBe(1);
    expect(sup.rooms()).toEqual([]);
    expect(sup.socket.rooms.has(sup.socket.id)).toBe(true);   // own socket room kept (Socket.IO internal)
    expect(sup.sent.at(-1)).toEqual({ ev: 'client:revoked', p: { reason: 'permissions_changed' } });
    expect(sup.socket.userId).toBeUndefined();
    expect(adm.rooms()).toEqual(['supervisors', SUBSCRIBERS, 'staff:full']);
  });

  it('agent sockets by agentId; after revoke the re-sign-in is checked again (refused when deactivated)', async () => {
    const a = connect(); await a.handlers['agent:authenticate']({ token: tok({ agentId: 'a1', role: 'agent' }) });
    people.agents.a1.active = false;
    expect(revokeSockets({ agentId: 'a1' }, 'account_deactivated')).toBe(1);
    expect(a.rooms()).toEqual([]);
    await a.handlers['agent:authenticate']({ token: tok({ agentId: 'a1', role: 'agent' }) });   // the desk re-sends its token
    expect(a.rooms()).toEqual([]);
    expect(a.sent.at(-1).ev).toBe('agent:auth-failed');
  });

  it('a still-allowed person re-joins after the revoke (narrowing only)', async () => {
    const s = connect(); await s.handlers['supervisor:authenticate']({ token: tok({ id: 2, role: 'supervisor' }) });
    revokeSockets({ userId: 2 }, 'queues_changed');
    await s.handlers['supervisor:authenticate']({ token: tok({ id: 2, role: 'supervisor' }) });
    expect(s.rooms()).toEqual(['supervisors', SUBSCRIBERS, 'staff:masked']);
  });

  it('F-1b: re-authenticating after a permission change (even without a revoke) leaves the other staff room', async () => {
    const s2 = connect(); await s2.handlers['supervisor:authenticate']({ token: tok({ id: 2, role: 'supervisor' }) });
    expect(s2.rooms()).toEqual(['supervisors', SUBSCRIBERS, 'staff:masked']);
    people.users[2].permissions = ['view_caller_id'];                // e.g. changed directly in the database
    await s2.handlers['supervisor:authenticate']({ token: tok({ id: 2, role: 'supervisor' }) });
    expect(s2.rooms()).toEqual(['supervisors', SUBSCRIBERS, 'staff:full']);   // never both copies
    people.users[2].permissions = [];
    await s2.handlers['supervisor:authenticate']({ token: tok({ id: 2, role: 'supervisor' }) });
    expect(s2.rooms()).toEqual(['supervisors', SUBSCRIBERS, 'staff:masked']);
  });

  it('no target, or nobody connected → 0, no error', () => {
    expect(revokeSockets({}, 'x')).toBe(0);
    expect(revokeSockets({ userId: 77 }, 'x')).toBe(0);
  });
});

describe('socket sign-in replies: database error ≠ revoked, reqId echoed (review round 1)', () => {
  it('database error → *:auth-error {code:auth_unavailable, reqId}; no room joined', async () => {
    people.fail = true;
    const a = connect();
    await a.handlers['agent:authenticate']({ token: tok({ agentId: 'a1', role: 'agent' }), reqId: 'r1' });
    expect(a.rooms()).toEqual([]);
    expect(a.sent.at(-1)).toEqual({ ev: 'agent:auth-error', p: { code: 'auth_unavailable', reqId: 'r1' } });
    const v = connect();
    await v.handlers['supervisor:authenticate']({ token: tok({ id: 2, role: 'supervisor' }), reqId: 7 });
    expect(v.rooms()).toEqual([]);
    expect(v.sent.at(-1)).toEqual({ ev: 'supervisor:auth-error', p: { code: 'auth_unavailable', reqId: 7 } });
  });

  it('reqId is echoed on success and refusal; old clients without reqId get the old payloads', async () => {
    const a = connect();
    await a.handlers['agent:authenticate']({ token: tok({ agentId: 'a1', role: 'agent' }), reqId: 'x' });
    expect(a.sent.at(-1)).toEqual({ ev: 'agent:authenticated', p: { agentId: 'a1', reqId: 'x' } });
    const v = connect();
    await v.handlers['supervisor:authenticate']({ token: tok({ id: 9, role: 'supervisor' }), reqId: 'y' });
    expect(v.sent.at(-1)).toEqual({ ev: 'supervisor:auth-failed', p: { code: 'session_revoked', reason: 'revoked', reqId: 'y' } });
    const old = connect();
    await old.handlers['supervisor:authenticate']({ token: tok({ id: 1, role: 'admin' }) });
    expect(old.sent.at(-1)).toEqual({ ev: 'supervisor:authenticated', p: { role: 'admin' } });
    const bad = connect();
    await bad.handlers['agent:authenticate']({ token: 'forged' });
    expect(bad.sent.at(-1)).toEqual({ ev: 'agent:auth-failed', p: undefined });
  });

  it('a refused re-sign-in leaves the rooms the socket was still in', async () => {
    const a = connect();
    await a.handlers['agent:authenticate']({ token: tok({ agentId: 'a1', role: 'agent' }) });
    people.agents.a1.active = false;
    await a.handlers['agent:authenticate']({ token: tok({ agentId: 'a1', role: 'agent' }) });
    expect(a.rooms()).toEqual([]);
  });
});

describe('socket sign-in race (review round 1): only the newest attempt counts', () => {
  const hold = () => { let open; people.gate = new Promise((r) => { open = r; }); return () => { people.gate = null; open(); }; };

  it('revokeSockets while the database check is waiting → the answer is discarded (no rooms)', async () => {
    const a = connect();
    const release = hold();
    const pending = a.handlers['agent:authenticate']({ token: tok({ agentId: 'a1', role: 'agent' }) });
    expect(revokeSockets({ agentId: 'a1' }, 'account_deactivated')).toBe(1);   // found by the id set before the await
    release(); await pending;
    expect(a.rooms()).toEqual([]);
    expect(a.sent.some((m) => m.ev === 'agent:authenticated')).toBe(false);
  });

  it('0d §2a.12: a session end while the check is waiting wins (socket.sid set before the await); revoked + disconnected', async () => {
    for (const ev of ['agent:authenticate', 'supervisor:authenticate']) {
      const a = connect();
      a.socket.disconnect = vi.fn();
      const release = hold();
      const pending = a.handlers[ev]({ token: tok(ev.startsWith('agent') ? { agentId: 'a1', role: 'agent' } : { id: 1, role: 'admin' }) });
      expect(a.socket.sid).toBe(SID);
      expect(revokeSockets({ sid: SID }, 'ended', { endedBy: 'Sam' })).toBe(1);
      release(); await pending;
      expect([...a.socket.rooms].filter((r) => r !== a.socket.id)).toEqual([]);
      expect(a.sent.some((m) => /:authenticated$/.test(m.ev))).toBe(false);
      expect(a.sent.at(-1)).toEqual({ ev: 'client:revoked', p: { reason: 'ended', code: 'session_revoked', endedBy: 'Sam' } });
      expect(a.socket.disconnect).toHaveBeenCalledWith(true);
      io.sockets.delete(a.socket.id);
    }
  });

  it('0d: a signed-in socket joins session:<sid>; an ended session is refused with its reason', async () => {
    const a = connect();
    await a.handlers['agent:authenticate']({ token: tok({ agentId: 'a1', role: 'agent' }) });
    expect(a.socket.rooms.has(`session:${SID}`)).toBe(true);
    people.agents.a1.session = { state: 'ended', endKind: 'ended', endedBy: 'Sam' };
    const b = connect();
    await b.handlers['agent:authenticate']({ token: tok({ agentId: 'a1', role: 'agent' }) });
    expect(b.sent.at(-1)).toEqual({ ev: 'agent:auth-failed', p: { code: 'session_revoked', reason: 'ended', endedBy: 'Sam' } });
    const c = connect();
    await c.handlers['supervisor:authenticate']({ token: jwt.sign({ id: 1, role: 'admin' }, 'sock-secret') });   // no sid
    expect(c.sent.at(-1)).toEqual({ ev: 'supervisor:auth-failed', p: { code: 'session_revoked', reason: 'no_session' } });
  });

  it('client:deauthenticate while waiting → discarded', async () => {
    const v = connect();
    const release = hold();
    const pending = v.handlers['supervisor:authenticate']({ token: tok({ id: 2, role: 'supervisor' }) });
    v.handlers['client:deauthenticate']();
    release(); await pending;
    expect(v.rooms()).toEqual([]);
  });

  it('a newer authenticate wins over an older one still waiting', async () => {
    const v = connect();
    const release = hold();
    const first = v.handlers['supervisor:authenticate']({ token: tok({ id: 1, role: 'admin' }), reqId: 'old' });
    const second = v.handlers['supervisor:authenticate']({ token: tok({ id: 2, role: 'supervisor' }), reqId: 'new' });
    release(); await Promise.all([first, second]);
    const replies = v.sent.filter((m) => m.ev.startsWith('supervisor:auth'));
    expect(replies).toEqual([{ ev: 'supervisor:authenticated', p: { role: 'supervisor', reqId: 'new' } }]);
    expect(v.socket.userId).toBe(2);
  });
});

describe('0d fix round 2: socket sign-ins — HS256 pin and an expired session (B2)', () => {
  const flush = () => new Promise((r) => setTimeout(r, 20));

  it('HS512 token on agent:authenticate and supervisor:authenticate → auth-failed, no database query', async () => {
    const a = connect();
    await a.handlers['agent:authenticate']({ token: tok({ agentId: 'a1', role: 'agent' }, { algorithm: 'HS512' }) });
    expect(a.sent.at(-1)).toEqual({ ev: 'agent:auth-failed', p: undefined });
    const s = connect();
    await s.handlers['supervisor:authenticate']({ token: tok({ id: 1, role: 'admin' }, { algorithm: 'HS512' }) });
    expect(s.sent.at(-1)).toEqual({ ev: 'supervisor:auth-failed', p: undefined });
    expect(people.queries).toBe(0);
    expect(a.rooms()).toEqual([]);
    expect(s.rooms()).toEqual([]);
  });

  it('a token past its exp (= the session maximum) with a sid → auth-failed reason expired, and the row is ended', async () => {
    const past = Math.floor(Date.now() / 1000) - 30;
    const a = connect();
    await a.handlers['agent:authenticate']({ token: tok({ agentId: 'a1', role: 'agent', iat: past - 60, exp: past }), reqId: 'r1' });
    expect(a.sent.at(-1)).toEqual({ ev: 'agent:auth-failed', p: { code: 'session_revoked', reason: 'expired', reqId: 'r1' } });
    // (one after the other: vitest can hand two concurrent first dynamic imports different module copies)
    for (let i = 0; i < 100 && lapsed.calls.length < 1; i++) await flush();
    const s = connect();
    await s.handlers['supervisor:authenticate']({ token: tok({ id: 2, role: 'supervisor', iat: past - 60, exp: past }) });
    expect(s.sent.at(-1)).toEqual({ ev: 'supervisor:auth-failed', p: { code: 'session_revoked', reason: 'expired' } });
    for (let i = 0; i < 100 && lapsed.calls.length < 2; i++) await flush();
    expect(lapsed.calls).toEqual([
      { kind: 'agent', agentId: 'a1', sid: SID, endKind: 'expired' },
      { kind: 'staff', userId: 2, sid: SID, endKind: 'expired' },
    ]);
    expect(people.queries).toBe(0);
    // an expired token without a sid (before 0d) stays the old plain refusal
    const old = connect();
    await old.handlers['agent:authenticate']({ token: jwt.sign({ agentId: 'a1', role: 'agent', exp: past }, 'sock-secret') });
    expect(old.sent.at(-1)).toEqual({ ev: 'agent:auth-failed', p: undefined });
    await flush();
    expect(lapsed.calls).toHaveLength(2);
  });
});
