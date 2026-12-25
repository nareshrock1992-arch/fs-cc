// F-1a D3 — live connections: socket sign-ins re-check the database, and
// revokeSockets() ends a person's live access at once (client:revoked + every room left).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import jwt from 'jsonwebtoken';

vi.mock('../../../config/index.js', () => ({ config: { jwt: { secret: 'sock-secret' } } }));
const people = vi.hoisted(() => ({ users: {}, agents: {}, fail: false, gate: null }));
vi.mock('../../../db/pool.js', () => ({
  query: async (sql, p = []) => {
    if (people.gate) await people.gate;              // hold the lookup (race tests)
    if (people.fail) throw new Error('db down');
    if (/FROM users WHERE id = \$1/.test(sql)) return { rows: people.users[p[0]] ? [people.users[p[0]]] : [] };
    if (/FROM agents WHERE agent_id = \$1/.test(sql)) return { rows: people.agents[p[0]] ? [people.agents[p[0]]] : [] };
    return { rows: [] };
  },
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
  return { socket, handlers, sent, rooms: () => [...socket.rooms].filter((r) => r !== id) };
}
const tok = (p, opts) => jwt.sign(p, 'sock-secret', opts);

beforeEach(() => {
  io.sockets.clear();
  ccEvents.removeAllListeners();
  people.users = {
    1: { id: 1, username: 'boss', role: 'admin', permissions: [], sessions_valid_after: null },
    2: { id: 2, username: 'sam', role: 'supervisor', permissions: [], sessions_valid_after: null },
  };
  people.agents = { a1: { agent_id: 'a1', full_name: 'Ann', active: true, sessions_valid_after: null } };
  people.fail = false; people.gate = null;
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
    expect(gone.sent.at(-1)).toEqual({ ev: 'supervisor:auth-failed', p: { code: 'session_revoked' } });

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
    expect(off.sent.at(-1)).toEqual({ ev: 'agent:auth-failed', p: { code: 'session_revoked' } });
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
    expect(v.sent.at(-1)).toEqual({ ev: 'supervisor:auth-failed', p: { code: 'session_revoked', reqId: 'y' } });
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
