// F-1a "Access & audit" (brief fscc-f1-trust-safety.md): P4 last admin, D3 immediate
// revocation (middleware + resets), P7 activity-log gaps, 409 on duplicates and the
// server-side password minimum. Database, FreeSWITCH and sockets are stand-ins; the
// real-database race of the last-admin guard is in integration/migrations.realdb.test.js.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import jwt from 'jsonwebtoken';

const h = vi.hoisted(() => ({ impl: null }));
vi.mock('../../../db/pool.js', () => ({
  query: vi.fn(async (sql, p) => (h.impl ? h.impl(String(sql), p ?? []) : { rows: [], rowCount: 0 })),
  // 0d: transactions (sign-in session, ending sessions) run on a client that answers like query.
  pool: { connect: vi.fn(async () => ({ query: async (sql, p) => (h.impl ? h.impl(String(sql), p ?? []) : { rows: [], rowCount: 0 }), release() {} })) },
}));
vi.mock('../../../services/eslService.js', () => ({
  cc: {
    agentAdd: vi.fn(), agentSetParam: vi.fn(), agentDel: vi.fn(), agentSetStatus: vi.fn(), agentSetState: vi.fn(),
    queueAdd: vi.fn(),
  },
  isConnected: () => true, eslApi: vi.fn(), checkQueueDrift: vi.fn(),
}));
vi.mock('../../../services/auditService.js', () => ({
  writeAudit: vi.fn(async () => 1),
  // 0d: SIGN_IN / AGENT_SIGN_IN are written inside the sign-in transaction; recorded with the others.
  writeAuditStrict: vi.fn(async (_c, e) => { (globalThis.__strictAudits ||= []).push(e); }),
  staffActor: (req) => ({ actor: req.user?.username, actorRole: req.user?.role }),
}));
vi.mock('../../../services/socketRegistry.js', () => ({ revokeSockets: vi.fn(() => 1), registerIO: vi.fn() }));
vi.mock('../../../services/agentSessionService.js', () => ({ startLoginSession: vi.fn(), handleStatusTransition: vi.fn(), closeLoginPeriodTx: vi.fn() }));
import { SID, OPEN, withSid } from '../helpers/sessions.js';
const presence = vi.hoisted(() => ({ agentLoggedOut: vi.fn(), permissionChanged: vi.fn(async () => {}), isTracked: vi.fn(() => true) }));
vi.mock('../../../services/phonePresenceService.js', () => ({ getPhonePresence: () => presence, phoneStatusOf: () => 'none' }));
vi.mock('../../../utils/queueXml.js', () => ({ writeAndReloadXml: vi.fn(), generateCallcenterXml: vi.fn() }));
vi.mock('bcryptjs', () => ({ default: { hash: vi.fn(async () => '$2a$10$hashedvalue'), compare: vi.fn(async (a) => a === 'right-pin' || a === 'correct horse battery') } }));

const { query } = await import('../../../db/pool.js');
const { cc } = await import('../../../services/eslService.js');
const { writeAudit } = await import('../../../services/auditService.js');
const { revokeSockets } = await import('../../../services/socketRegistry.js');
const { writeAndReloadXml } = await import('../../../utils/queueXml.js');
const { handleStatusTransition } = await import('../../../services/agentSessionService.js');
const auth = await import('../../../middleware/auth.js');
const users = await import('../../../controllers/usersController.js');
const agents = await import('../../../controllers/agentsController.js');
const desk = await import('../../../controllers/agentDeskController.js');
const authCtl = await import('../../../controllers/authController.js');
const queues = await import('../../../controllers/queuesController.js');
const reports = await import('../../../controllers/reportsController.js');
const queuesRouter = (await import('../../../routes/queues.js')).default;
const { configAppliedSummary } = await import('../../../routes/queues.js');

const { JWT_SECRET } = auth;
const res = () => {
  const r = { statusCode: 200, body: undefined, headers: {} };
  r.status = vi.fn((c) => { r.statusCode = c; return r; });
  r.json = vi.fn((b) => { r.body = b; return r; });
  r.end = vi.fn(() => r);
  r.send = vi.fn((b) => { r.body = b; return r; });
  r.setHeader = vi.fn((k, v) => { r.headers[k] = v; });
  return r;
};
const admin = { id: 1, username: 'admin', role: 'admin', permissions: [], iat: 1_700_000_000 };
const audits = () => [...writeAudit.mock.calls.map(([a]) => a), ...(globalThis.__strictAudits || [])];
beforeEach(() => { globalThis.__strictAudits = []; });
const sqlCalls = () => query.mock.calls.map(([s, p]) => ({ sql: String(s), p }));
const dup = () => Object.assign(new Error('duplicate key'), { code: '23505' });

beforeEach(() => {
  h.impl = null;
  query.mockClear(); writeAudit.mockClear(); revokeSockets.mockClear();
  Object.values(cc).forEach((f) => f.mockClear());
  presence.agentLoggedOut.mockClear(); handleStatusTransition.mockClear();
});

// ─────────────────────────────────────────────────────────────────────────────
describe('P4 last administrator', () => {
  it('the demote statement carries the guard and locks the admin rows (one statement, no read-then-write)', () => {
    const s = users.UPDATE_USER_SQL;
    expect(s).toMatch(/WITH admins AS \(SELECT id FROM users WHERE role='admin' ORDER BY id FOR UPDATE\)/);
    expect(s).toMatch(/UPDATE users SET username=\$1, role=\$2 WHERE id=\$3\s+AND \(role <> 'admin' OR \$2::text = 'admin' OR \(SELECT count\(\*\) FROM admins\) > 1\)/);
    expect(users.DELETE_USER_SQL).toMatch(/FOR UPDATE[\s\S]*DELETE FROM users WHERE id=\$1\s+AND \(role <> 'admin' OR \(SELECT count\(\*\) FROM admins\) > 1\)/);
  });

  it('demoting the only admin → 400 "Cannot remove the last admin"; nothing logged or revoked', async () => {
    // The guarded UPDATE matches 0 rows (what PostgreSQL returns when the guard refuses).
    h.impl = (sql) => (/^SELECT role FROM users/.test(sql) ? { rows: [{ role: 'admin' }] } : { rows: [] });
    const r = res();
    await users.updateUser({ params: { id: '1' }, body: { username: 'admin', role: 'supervisor' }, user: admin }, r);
    expect(r.statusCode).toBe(400);
    expect(r.body).toEqual({ error: 'Cannot remove the last admin' });
    expect(sqlCalls()[0].sql).toBe(users.UPDATE_USER_SQL);
    expect(sqlCalls()[0].p).toEqual(['admin', 'supervisor', 1]);
    expect(writeAudit).not.toHaveBeenCalled();
    expect(revokeSockets).not.toHaveBeenCalled();
  });

  it('simulated race: two parallel demotions of the two admins → exactly one passes', async () => {
    // Model of the statement under PostgreSQL row locks: the second statement waits for
    // the first (FOR UPDATE on every admin row), then re-counts the admins.
    const db = { 1: 'admin', 2: 'admin' };
    let chain = Promise.resolve();
    h.impl = (sql, p) => {
      if (sql === users.UPDATE_USER_SQL) {
        const run = chain.then(() => {
          const admins = Object.values(db).filter((r) => r === 'admin').length;
          const id = p[2];
          if (!db[id]) return { rows: [] };
          if (!(db[id] !== 'admin' || p[1] === 'admin' || admins > 1)) return { rows: [] };
          const prev = db[id]; db[id] = p[1];
          return { rows: [{ id, username: p[0], role: p[1], previous_username: p[0], previous_role: prev }] };
        });
        chain = run;
        return run;
      }
      if (/^SELECT role FROM users/.test(sql)) return { rows: db[p[0]] ? [{ role: db[p[0]] }] : [] };
      return { rows: [] };
    };
    const [a, b] = [res(), res()];
    await Promise.all([
      users.updateUser({ params: { id: '1' }, body: { username: 'a1', role: 'supervisor' }, user: admin }, a),
      users.updateUser({ params: { id: '2' }, body: { username: 'a2', role: 'supervisor' }, user: admin }, b),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 400]);
    expect(Object.values(db).filter((r) => r === 'admin')).toHaveLength(1);
  });

  it('with two admins a demotion works, is logged, and the person\'s live connection re-checks', async () => {
    h.impl = (sql) => (sql === users.UPDATE_USER_SQL
      ? { rows: [{ id: 2, username: 'a2', role: 'supervisor', previous_username: 'a2', previous_role: 'admin' }] } : { rows: [] });
    const r = res();
    await users.updateUser({ params: { id: '2' }, body: { username: 'a2', role: 'supervisor' }, user: admin }, r);
    expect(r.statusCode).toBe(200);
    expect(r.body).toEqual({ id: 2, username: 'a2', role: 'supervisor' });
    expect(audits()[0]).toMatchObject({ action: 'USER_UPDATED', oldValue: { role: 'admin' }, newValue: { role: 'supervisor' } });
    expect(revokeSockets).toHaveBeenCalledWith({ userId: 2 }, 'account_changed');
  });

  it('unknown user on update → 404; on delete → 204 as before', async () => {
    h.impl = () => ({ rows: [] });
    const r = res();
    await users.updateUser({ params: { id: '9' }, body: { username: 'x', role: 'supervisor' }, user: admin }, r);
    expect(r.statusCode).toBe(404);
    const d = res();
    await users.deleteUser({ params: { id: '9' }, user: admin }, d);
    expect(d.statusCode).toBe(204); expect(d.end).toHaveBeenCalled();
  });

  it('deleting the only admin → 400; deleting another user → logged + sockets revoked', async () => {
    h.impl = (sql) => (/^SELECT role FROM users/.test(sql) ? { rows: [{ role: 'admin' }] } : { rows: [] });
    const r = res();
    await users.deleteUser({ params: { id: '1' }, user: admin }, r);
    expect(r.statusCode).toBe(400);
    expect(r.body).toEqual({ error: 'Cannot remove the last admin' });
    expect(sqlCalls()[0].sql).toBe(users.DELETE_USER_SQL);

    h.impl = (sql) => (sql === users.DELETE_USER_SQL ? { rows: [{ id: 5, username: 'sup', role: 'supervisor' }] } : { rows: [] });
    const ok = res();
    await users.deleteUser({ params: { id: '5' }, user: admin }, ok);
    expect(ok.status).toHaveBeenCalledWith(204);
    expect(audits().at(-1)).toMatchObject({ action: 'USER_DELETED', entityId: 'sup' });
    expect(revokeSockets).toHaveBeenCalledWith({ userId: 5 }, 'account_removed');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('D3 immediate revocation — middleware reads the person on every request', () => {
  const people = { users: {}, agents: {} };
  const useDb = () => {
    h.impl = (sql, p) => {
      if (/FROM users WHERE id = \$1/.test(sql)) return { rows: people.users[p[0]] ? [{ ...people.users[p[0]], session: OPEN() }] : [] };
      if (/FROM agents WHERE agent_id = \$1/.test(sql)) return { rows: people.agents[p[0]] ? [{ ...people.agents[p[0]], session: OPEN() }] : [] };
      return { rows: [] };
    };
  };
  const bearer = (payload, opts = {}) => ({ headers: { authorization: `Bearer ${jwt.sign(withSid(payload), JWT_SECRET, opts)}` } });
  const run = async (mw, req) => { const r = res(); const next = vi.fn(); await mw(req, r, next); return { r, next, req }; };
  const NOW = Math.floor(Date.now() / 1000);

  beforeEach(() => {
    people.users = {
      1: { id: 1, username: 'boss', role: 'admin', permissions: [], sessions_valid_after: null },
      2: { id: 2, username: 'sam', role: 'supervisor', permissions: ['view_reports'], sessions_valid_after: null },
    };
    people.agents = { a1: { agent_id: 'a1', full_name: 'Ann', active: true, sessions_valid_after: null } };
    useDb();
  });

  it('req.user = live database values in the old token shape (id, username, role, permissions, iat, exp)', async () => {
    people.users[2].permissions = ['view_reports', 'evaluate_calls'];
    const { next, req } = await run(auth.requireAuth, bearer({ id: 2, username: 'sam', role: 'supervisor', permissions: [] }));
    expect(next).toHaveBeenCalledOnce();
    expect(Object.keys(req.user).sort()).toEqual(['exp', 'iat', 'id', 'permissions', 'role', 'sid', 'username']);   // 0d: + sid
    expect(req.user.permissions).toEqual(['view_reports', 'evaluate_calls']);
  });

  it('deleted user → 401 session_revoked on the next request', async () => {
    delete people.users[2];
    const { r, next } = await run(auth.requireAuth, bearer({ id: 2, username: 'sam', role: 'supervisor', permissions: [] }));
    expect(next).not.toHaveBeenCalled();
    expect(r.statusCode).toBe(401);
    expect(r.body).toEqual({ error: 'Your session has ended. Please sign in again.', code: 'session_revoked', reason: 'revoked' });
  });

  it('demoted admin → admin route 403 on the next request', async () => {
    people.users[1].role = 'supervisor';
    const { req, next } = await run(auth.requireAuth, bearer({ id: 1, username: 'boss', role: 'admin', permissions: [] }));
    expect(next).toHaveBeenCalledOnce();
    const a = res(); const n = vi.fn();
    auth.requireAdmin(req, a, n);
    expect(n).not.toHaveBeenCalled();
    expect(a.statusCode).toBe(403);
  });

  it('permission removed → 403 on the next request', async () => {
    people.users[2].permissions = [];
    const { req } = await run(auth.requireAuth, bearer({ id: 2, username: 'sam', role: 'supervisor', permissions: ['view_reports'] }));
    const a = res(); const n = vi.fn();
    auth.requirePermission('view_reports')(req, a, n);
    expect(n).not.toHaveBeenCalled();
    expect(a.statusCode).toBe(403);
  });

  it('expired (no sid) or forged token → 401 with the old text and code session_expired; no token → 401 as before', async () => {
    const old = jwt.sign({ id: 1, role: 'admin', exp: NOW - 10 }, JWT_SECRET);
    const e = await run(auth.requireAuth, { headers: { authorization: `Bearer ${old}` } });
    expect(e.r.statusCode).toBe(401);
    expect(e.r.body).toEqual({ error: 'Invalid or expired token', code: 'session_expired' });
    // 0d B2: an expired token WITH a sid is a session past its maximum
    const x = await run(auth.requireAuth, bearer({ id: 1, role: 'admin', exp: NOW - 10 }));
    expect(x.r.statusCode).toBe(401);
    expect(x.r.body).toMatchObject({ code: 'session_revoked', reason: 'expired' });
    const f = await run(auth.requireAgentAuth, { headers: { authorization: 'Bearer forged' } });
    expect(f.r.body).toEqual({ error: 'Invalid or expired token', code: 'session_expired' });
    const n = await run(auth.requireAuth, { headers: {} });
    expect(n.r.body).toEqual({ error: 'No token provided' });
  });

  it('the database being down fails closed (0d: 503 auth_unavailable, no access)', async () => {
    h.impl = () => { throw new Error('db down'); };
    const { next, req, r } = await run(auth.requireAuth, bearer({ id: 1, username: 'boss', role: 'admin' }));
    expect(next).not.toHaveBeenCalled();
    expect(r.statusCode).toBe(503);
    expect(r.body.code).toBe('auth_unavailable');
    expect(req.user).toBeUndefined();
  });

  it('a second requireAuth in the same request (users router) does not read the database again', async () => {
    const req = bearer({ id: 1, username: 'boss', role: 'admin' });
    await run(auth.requireAuth, req);
    const before = query.mock.calls.length;
    const { next } = await run(auth.requireAuth, req);
    expect(next).toHaveBeenCalledOnce();
    expect(query.mock.calls.length).toBe(before);
  });

  it('deactivated or deleted agent → desk 401 session_revoked; active agent passes with the live name', async () => {
    const tok = bearer({ agentId: 'a1', fullName: 'Old name', role: 'agent' });
    people.agents.a1.full_name = 'Ann New';
    const ok = await run(auth.requireAgentAuth, tok);
    expect(ok.next).toHaveBeenCalledOnce();
    expect([ok.req.agentId, ok.req.agentFullName]).toEqual(['a1', 'Ann New']);
    people.agents.a1.active = false;
    const off = await run(auth.requireAgentAuth, bearer({ agentId: 'a1', fullName: 'Ann', role: 'agent' }));
    expect(off.r.statusCode).toBe(401);
    expect(off.r.body.code).toBe('session_revoked');
    delete people.agents.a1;
    const gone = await run(auth.requireAgentAuth, bearer({ agentId: 'a1', fullName: 'Ann', role: 'agent' }));
    expect(gone.r.body.code).toBe('session_revoked');
  });

  it('password reset → the old token 401, a token issued after it works', async () => {
    people.users[2].sessions_valid_after = new Date((NOW - 60) * 1000);
    const old = await run(auth.requireAuth, bearer({ id: 2, username: 'sam', role: 'supervisor', iat: NOW - 3600 }));
    expect(old.r.statusCode).toBe(401);
    expect(old.r.body.code).toBe('session_revoked');
    const fresh = await run(auth.requireAuth, bearer({ id: 2, username: 'sam', role: 'supervisor' }));
    expect(fresh.next).toHaveBeenCalledOnce();
    // a sign-in in the same second as the reset still works (cut-off in whole seconds)
    people.users[2].sessions_valid_after = new Date(NOW * 1000);
    const same = await run(auth.requireAuth, bearer({ id: 2, username: 'sam', role: 'supervisor', iat: NOW }));
    expect(same.next).toHaveBeenCalledOnce();
  });

  it('PIN reset → the old desk token 401, a new one works', async () => {
    people.agents.a1.sessions_valid_after = new Date((NOW - 60) * 1000);
    const old = await run(auth.requireAgentAuth, bearer({ agentId: 'a1', role: 'agent', iat: NOW - 3600 }));
    expect(old.r.body.code).toBe('session_revoked');
    const fresh = await run(auth.requireAgentAuth, bearer({ agentId: 'a1', role: 'agent' }));
    expect(fresh.next).toHaveBeenCalledOnce();
  });

  it('agent tokens are still refused on the admin API before any database read', async () => {
    const { r } = await run(auth.requireAuth, bearer({ agentId: 'a1', role: 'agent' }));
    expect(r.statusCode).toBe(403);
    expect(query).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('D3 resets end older sessions; P2 sockets re-check on every change', () => {
  it('reset-password of another user: cut-off = Node clock in whole seconds, sockets revoked, no token', async () => {
    h.impl = (sql) => (/^UPDATE users SET password_hash/.test(sql) ? { rows: [{ id: 5, username: 'sup' }] } : { rows: [] });
    const r = res();
    const before = Math.floor(Date.now() / 1000);
    await users.resetPassword({ params: { id: '5' }, body: { password: 'a-long-password' }, user: admin }, r);
    expect(r.body).toEqual({ ok: true });
    const { sql, p } = sqlCalls()[0];
    expect(sql).toMatch(/sessions_valid_after = to_timestamp\(\$3::bigint\)/);
    expect(p.slice(0, 2)).toEqual(['$2a$10$hashedvalue', 5]);
    expect(p[2]).toBeGreaterThanOrEqual(before);
    expect(p[2]).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    expect(revokeSockets).toHaveBeenCalledWith({ userId: 5 }, 'password_reset');
    expect(JSON.stringify(audits())).not.toContain('a-long-password');
  });

  it('own password reset: every older session ends (also one newer than the admin\'s), a fresh token is returned', async () => {
    const NOW = Math.floor(Date.now() / 1000);
    const me = { id: 1, username: 'admin', role: 'admin', permissions: [], iat: NOW - 3600, sid: SID, exp: NOW + 3600 };
    h.impl = (sql) => (/^UPDATE users SET password_hash/.test(sql)
      ? { rows: [{ id: 1, username: 'admin', role: 'admin', permissions: [] }] } : { rows: [] });
    const r = res();
    await users.resetPassword({ params: { id: '1' }, body: { password: 'a-long-password' }, user: me }, r);
    const cutoff = sqlCalls()[0].p[2];
    expect(cutoff).toBeGreaterThanOrEqual(NOW);           // now, not the admin's own iat
    expect(r.body.ok).toBe(true);
    const fresh = jwt.verify(r.body.token, JWT_SECRET);
    expect(fresh).toMatchObject({ id: 1, username: 'admin', role: 'admin', permissions: [], iat: cutoff, sid: SID, exp: NOW + 3600 });   // 0d §2a.10: same session
    // the database now says: cut-off = cutoff
    const db = { 1: { id: 1, username: 'admin', role: 'admin', permissions: [], sessions_valid_after: new Date(cutoff * 1000), session: OPEN() } };
    h.impl = (sql, p) => (/FROM users WHERE id = \$1/.test(sql) ? { rows: db[p[0]] ? [db[p[0]]] : [] } : { rows: [] });
    const tryTok = async (t) => { const x = res(); const n = vi.fn(); await auth.requireAuth({ headers: { authorization: `Bearer ${t}` } }, x, n); return n.mock.calls.length ? 'ok' : x.statusCode; };
    // a session opened AFTER the admin's own one but BEFORE the reset (e.g. with a stolen password)
    const stolen = jwt.sign({ id: 1, username: 'admin', role: 'admin', iat: cutoff - 5, sid: SID }, JWT_SECRET);
    const own = jwt.sign({ id: 1, username: 'admin', role: 'admin', iat: me.iat, sid: SID }, JWT_SECRET);
    expect(await tryTok(stolen)).toBe(401);
    expect(await tryTok(own)).toBe(401);
    expect(await tryTok(r.body.token)).toBe('ok');
  });

  it('set-pin: cut-off = Node clock (to_timestamp), the PIN is never logged, desk sockets revoked', async () => {
    h.impl = () => ({ rowCount: 1, rows: [] });
    const r = res();
    const before = Math.floor(Date.now() / 1000);
    await desk.setAgentPin({ params: { agentId: 'a1' }, body: { pin: '4711' }, user: admin }, r);
    const { sql, p } = sqlCalls()[0];
    expect(sql).toMatch(/UPDATE agents SET pin_hash = \$2, sessions_valid_after = to_timestamp\(\$3::bigint\) WHERE agent_id = \$1/);
    expect(p[2]).toBeGreaterThanOrEqual(before);
    expect(audits()).toEqual([{ actor: 'admin', actorRole: 'admin', action: 'AGENT_PIN_SET', entityType: 'agent', entityId: 'a1' }]);
    expect(JSON.stringify(audits())).not.toContain('4711');
    expect(revokeSockets).toHaveBeenCalledWith({ agentId: 'a1' }, 'pin_reset');
  });

  it('permissions change revokes the user\'s sockets; a save without a change does not', async () => {
    h.impl = () => ({ rows: [{ id: 2, username: 'sam', permissions: [], previous_permissions: ['view_reports'] }] });
    await users.updatePermissions({ params: { id: '2' }, body: { permissions: [] }, user: admin }, res());
    expect(revokeSockets).toHaveBeenCalledWith({ userId: 2 }, 'permissions_changed');
    revokeSockets.mockClear();
    h.impl = () => ({ rows: [{ id: 2, username: 'sam', permissions: ['b', 'a'], previous_permissions: ['a', 'b'] }] });
    await users.updatePermissions({ params: { id: '2' }, body: { permissions: [] }, user: admin }, res());
    expect(revokeSockets).not.toHaveBeenCalled();
  });

  it('user save without a change of name or role → no socket revoke', async () => {
    h.impl = (sql) => (sql === users.UPDATE_USER_SQL
      ? { rows: [{ id: 2, username: 'sam', role: 'supervisor', previous_username: 'sam', previous_role: 'supervisor' }] } : { rows: [] });
    await users.updateUser({ params: { id: '2' }, body: { username: 'sam', role: 'supervisor' }, user: admin }, res());
    expect(revokeSockets).not.toHaveBeenCalled();
  });

  it('agent responses never carry the PIN hash or the session cut-off (create, update, get)', async () => {
    const row = { agent_id: 'a1', full_name: 'Ann', pin_hash: '$2a$secret', sessions_valid_after: new Date() };
    h.impl = (sql) => (/UPDATE agents SET/.test(sql) ? { rows: [{ ...row, previous_values: { ...row, full_name: 'X' } }] }
      : /INSERT INTO agents/.test(sql) || /SELECT \* FROM agents/.test(sql) ? { rows: [row] } : { rows: [] });
    const out = [];
    for (const [fn, req] of [
      [agents.updateAgent, { params: { agentId: 'a1' }, body: { fullName: 'Ann' }, user: admin }],
      [agents.createAgent, { body: { agentId: 'a1', fullName: 'Ann', avayaExtension: '1001', contact: 'sofia/gateway/gw/1001' }, user: admin }],
      [agents.getAgent, { params: { agentId: 'a1' }, user: admin }],
    ]) { const r = res(); await fn(req, r); out.push(r.body); }
    for (const b of out) {
      expect(b.pin_hash).toBe(true);
      expect(b).not.toHaveProperty('sessions_valid_after');
      expect(JSON.stringify(b)).not.toContain('$2a$');
    }
  });

  it('agent deactivated during a call: set Logged Out (the supervisor command), the call and the browser phone are not touched', async () => {
    h.impl = (sql) => (/UPDATE agents SET\s+full_name|COALESCE\(\$10/.test(sql) || /RETURNING agents\.\*/.test(sql)
      ? { rows: [{ agent_id: 'a1', full_name: 'Ann', active: false, status: 'Available', state: 'In a queue call', previous_values: { agent_id: 'a1', full_name: 'Ann', active: true, pin_hash: '$2a$x' } }] }
      : { rows: [] });
    const r = res();
    await agents.updateAgent({ params: { agentId: 'a1' }, body: { active: false }, user: admin }, r);
    expect(r.statusCode).toBe(200);
    // The only FreeSWITCH command: the existing status command. No hangup, no agent del, no state change.
    expect(cc.agentSetStatus).toHaveBeenCalledTimes(1);
    expect(cc.agentSetStatus).toHaveBeenCalledWith('a1', 'Logged Out');
    for (const [name, f] of Object.entries(cc)) if (name !== 'agentSetStatus') expect(f).not.toHaveBeenCalled();
    // The relay (browser call) is never closed here; presence closes it after the call.
    expect(presence.agentLoggedOut).not.toHaveBeenCalled();
    const sqls = query.mock.calls.map(([q]) => String(q));
    expect(sqls.some((q) => /UPDATE agents SET status = 'Logged Out'/.test(q))).toBe(true);
    expect(query.mock.calls.some(([q, p]) => /INSERT INTO agent_state_log/.test(q) && p?.[1] === 'deactivated')).toBe(true);
    expect(handleStatusTransition).toHaveBeenCalledWith('a1', 'Logged Out', 'deactivated');
    expect(revokeSockets).toHaveBeenCalledWith({ agentId: 'a1' }, 'account_deactivated');
    expect(r.body.status).toBe('Logged Out');
    expect(r.body).not.toHaveProperty('previous_values');
  });

  it('0d: deactivate ends every desk session row (revoked, reason deactivated) without a second Logged Out', async () => {
    const SID2 = '22222222-2222-4222-8222-222222222222';
    const ends = [];
    const all = [];   // every statement, pool and transaction client
    h.impl = (sql, p) => {
      all.push({ sql, p });
      if (/RETURNING agents\.\*/.test(sql)) return { rows: [{ agent_id: 'a1', full_name: 'Ann', active: false, status: 'Available', previous_values: { agent_id: 'a1', active: true } }] };
      if (/FROM agents WHERE agent_id = \$1 FOR UPDATE/.test(sql)) return { rows: [{ id: 7, agent_id: 'a1', status: 'Available', state: null }] };
      if (/SELECT sid FROM login_sessions WHERE agent_pk/.test(sql)) return { rows: [{ sid: SID }, { sid: SID2 }] };
      if (/^\s*UPDATE login_sessions SET ended_at/.test(sql)) { ends.push({ sql, p }); return { rows: [{ sid: SID }, { sid: SID2 }] }; }
      return { rows: [] };
    };
    const r = res();
    await agents.updateAgent({ params: { agentId: 'a1' }, body: { active: false }, user: admin }, r);
    expect(r.statusCode).toBe(200);
    expect(ends).toHaveLength(1);
    expect(ends[0].p[0]).toBe(7);                     // all open rows of this agent (no sid filter)
    expect(ends[0].sql).not.toMatch(/sid = ANY|sid <>/);
    expect(ends[0].p[1]).toBe('revoked');             // end_kind
    expect(ends[0].p[2]).toBe(admin.username);        // ended_by
    expect(ends[0].p[4]).toBe('deactivated');         // end_reason
    // the session path sets no status (logout 'none'); only the existing deactivate path does, once
    expect(all.filter(({ sql }) => /UPDATE agents SET status = 'Logged Out', break_code = NULL, break_started_at = NULL, updated_at = now\(\) WHERE id = \$1/.test(sql))).toHaveLength(0);
    expect(all.filter(({ sql, p }) => /INSERT INTO agent_state_log/.test(sql) && p?.[1] === 'session_ended')).toHaveLength(0);
    expect(all.filter(({ sql, p }) => /INSERT INTO agent_state_log/.test(sql) && p?.[1] === 'deactivated')).toHaveLength(1);
    expect(cc.agentSetStatus).toHaveBeenCalledTimes(1);
    expect(cc.agentSetStatus).toHaveBeenCalledWith('a1', 'Logged Out');
  });

  it('0d D-S6: only a supervisor\'s On Break is noted for the session-end guard (Available / Logged Out are not)', async () => {
    const { createSessionEndGuard } = await import('../../../services/sessionEndGuard.js');
    const guard = () => createSessionEndGuard({ setStatus: vi.fn(async () => '+OK'), audit: vi.fn(), log: { warn() {}, error() {} },
      db: async () => ({ rows: [{ just_ended: true, has_open: false, staff_break: false }] }) });
    h.impl = (sql) => (/SELECT status, active FROM agents/.test(sql) ? { rows: [{ status: 'Logged Out', active: true }] } : { rows: [], rowCount: 1 });
    guard()._reset();
    for (const status of ['Available', 'Logged Out']) {
      await agents.setAgentStatus({ params: { agentId: 'a1' }, body: { status }, user: admin }, res());
    }
    expect(await guard().onStatusEvent('a1', 'On Break')).toBe(true);    // not noted → the correction runs
    guard()._reset();
    await agents.setAgentStatus({ params: { agentId: 'a1' }, body: { status: 'On Break' }, user: admin }, res());
    expect(await guard().onStatusEvent('a1', 'On Break')).toBe(false);   // noted → left alone
    guard()._reset();
  });

  it('saving an agent that was already inactive sends no Logged Out again', async () => {
    h.impl = (sql) => (/RETURNING agents\.\*/.test(sql)
      ? { rows: [{ agent_id: 'a1', full_name: 'Bea', active: false, previous_values: { agent_id: 'a1', full_name: 'Ann', active: false } }] }
      : { rows: [] });
    await agents.updateAgent({ params: { agentId: 'a1' }, body: { fullName: 'Bea' }, user: admin }, res());
    expect(cc.agentSetStatus).not.toHaveBeenCalled();
    expect(handleStatusTransition).not.toHaveBeenCalled();
  });

  it('FreeSWITCH down while deactivating: the save still succeeds and the database says Logged Out', async () => {
    cc.agentSetStatus.mockRejectedValueOnce(new Error('ESL not connected'));
    h.impl = (sql) => (/RETURNING agents\.\*/.test(sql)
      ? { rows: [{ agent_id: 'a1', active: false, previous_values: { agent_id: 'a1', active: true } }] }
      : { rows: [] });
    const r = res();
    await agents.updateAgent({ params: { agentId: 'a1' }, body: { active: false }, user: admin }, r);
    expect(r.statusCode).toBe(200);
    expect(query.mock.calls.some(([q]) => /UPDATE agents SET status = 'Logged Out'/.test(String(q)))).toBe(true);
  });

  it('agent delete: only the existing "agent del" (no set status: its echo event would re-create the row); sockets revoked', async () => {
    h.impl = () => ({ rowCount: 1, rows: [] });
    await agents.deleteAgent({ params: { agentId: 'a1' }, user: admin }, res());
    expect(cc.agentDel).toHaveBeenCalledWith('a1');
    expect(cc.agentSetStatus).not.toHaveBeenCalled();
    expect(revokeSockets).toHaveBeenCalledWith({ agentId: 'a1' }, 'account_removed');
  });

  it('deleting an agent that does not exist sends nothing to FreeSWITCH', async () => {
    h.impl = () => ({ rowCount: 0, rows: [] });
    await agents.deleteAgent({ params: { agentId: 'nope' }, user: admin }, res());
    for (const f of Object.values(cc)) expect(f).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('P7 activity log', () => {
  it('AGENT_CREATED (name and contact, never the PIN) and AGENT_DELETED are logged after the change', async () => {
    h.impl = (sql) => (/INSERT INTO agents/.test(sql)
      ? { rows: [{ agent_id: 'a9', full_name: 'Nia', contact: 'user/1009', pin_hash: '$2a$secret' }] }
      : /DELETE FROM agents/.test(sql) ? { rowCount: 1, rows: [] } : { rows: [] });
    await agents.createAgent({ body: { agentId: 'a9', fullName: 'Nia', avayaExtension: '1009', contact: 'user/1009' }, user: admin }, res());
    await agents.deleteAgent({ params: { agentId: 'a9' }, user: admin }, res());
    const created = audits().find((a) => a.action === 'AGENT_CREATED');
    expect(created).toMatchObject({ entityType: 'agent', entityId: 'a9', newValue: { full_name: 'Nia', contact: 'user/1009' } });
    expect(JSON.stringify(created)).not.toContain('$2a$');
    expect(audits().find((a) => a.action === 'AGENT_DELETED')).toMatchObject({ entityType: 'agent', entityId: 'a9' });
  });

  it('AGENT_DELETED is not logged when the agent does not exist (404)', async () => {
    h.impl = () => ({ rowCount: 0, rows: [] });
    const r = res();
    await agents.deleteAgent({ params: { agentId: 'nope' }, user: admin }, r);
    expect(r.statusCode).toBe(404);
    expect(audits().some((a) => a.action === 'AGENT_DELETED')).toBe(false);
  });

  it('AGENT_UPDATED: changed fields only, old → new; never the PIN hash', async () => {
    h.impl = (sql) => (/UPDATE agents SET/.test(sql) ? { rows: [{
      agent_id: 'a1', full_name: 'Ann B', wrap_up_time: 30, active: true, pin_hash: '$2a$new', max_no_answer: 3,
      previous_values: { agent_id: 'a1', full_name: 'Ann', wrap_up_time: 20, active: true, pin_hash: '$2a$old', max_no_answer: 3 },
    }] } : { rows: [] });
    await agents.updateAgent({ params: { agentId: 'a1' }, body: { fullName: 'Ann B', wrapUpTime: 30 }, user: admin }, res());
    const a = audits().find((x) => x.action === 'AGENT_UPDATED');
    expect(a).toEqual({ actor: 'admin', actorRole: 'admin', action: 'AGENT_UPDATED', entityType: 'agent', entityId: 'a1',
      oldValue: { full_name: 'Ann', wrap_up_time: 20 }, newValue: { full_name: 'Ann B', wrap_up_time: 30 } });
    expect(JSON.stringify(audits())).not.toContain('$2a$');
  });

  it('no real change → no AGENT_UPDATED line and no socket revoke', async () => {
    h.impl = (sql) => (/UPDATE agents SET/.test(sql) ? { rows: [{ agent_id: 'a1', full_name: 'Ann', previous_values: { agent_id: 'a1', full_name: 'Ann' } }] } : { rows: [] });
    await agents.updateAgent({ params: { agentId: 'a1' }, body: { fullName: 'Ann' }, user: admin }, res());
    expect(audits().filter((x) => x.action === 'AGENT_UPDATED')).toEqual([]);
    expect(revokeSockets).not.toHaveBeenCalled();
  });

  it('AGENT_STATE_SET (admin) with old → new state; AGENT_STATUS_SET unchanged', async () => {
    h.impl = (sql) => (/^SELECT state FROM agents/.test(sql) ? { rows: [{ state: 'Waiting' }] }
      : /^SELECT status, active FROM agents/.test(sql) ? { rows: [{ status: 'Available', active: true }] } : { rows: [] });
    await agents.setAgentState({ params: { agentId: 'a1' }, body: { state: 'Receiving' }, user: admin }, res());
    expect(audits()[0]).toEqual({ actor: 'admin', actorRole: 'admin', action: 'AGENT_STATE_SET', entityType: 'agent', entityId: 'a1',
      oldValue: { state: 'Waiting' }, newValue: { state: 'Receiving' } });
    await agents.setAgentStatus({ params: { agentId: 'a1' }, body: { status: 'On Break' }, user: admin }, res());
    expect(audits()[1]).toMatchObject({ action: 'AGENT_STATUS_SET', oldValue: { status: 'Available' }, newValue: { status: 'On Break' } });
  });

  it('QUEUE_CONFIG_APPLIED with the result (ok / failed), after the apply', async () => {
    const layer = queuesRouter.stack.find((l) => l.route?.path === '/export-xml');
    const handler = layer.route.stack.at(-1).handle;
    writeAndReloadXml.mockResolvedValueOnce({ written: true, reloaded: true, reloadError: null, live: [{ name: 'q', ok: true }] });
    const r = res();
    handler({ user: admin }, r, vi.fn());   // asyncHandler wrapper: wait for the answer
    await vi.waitFor(() => expect(r.json).toHaveBeenCalled());
    expect(audits()[0]).toEqual({ actor: 'admin', actorRole: 'admin', action: 'QUEUE_CONFIG_APPLIED', entityType: 'queue', entityId: null,
      newValue: { result: 'ok', reloaded: true } });
    expect(r.json).toHaveBeenCalled();
    expect(configAppliedSummary({ written: false, reason: 'no conf dir' })).toEqual({ result: 'failed', reason: 'no conf dir' });
    expect(configAppliedSummary({ written: true, reloaded: false, reloadError: 'not connected', live: [] }))
      .toEqual({ result: 'failed', reloaded: false, reason: 'not connected' });
    expect(configAppliedSummary({ written: true, reloaded: true, live: [{ name: 'b', ok: false }] }))
      .toEqual({ result: 'failed', reloaded: true, queues_not_live: ['b'] });
  });

  it('staff SIGN_IN and SIGN_IN_FAILED: username, ip, reason — never the password', async () => {
    h.impl = (sql, p) => (/FROM users WHERE username/.test(sql) && p[0] === 'boss'
      ? { rows: [{ id: 1, username: 'boss', password_hash: 'h', role: 'admin', permissions: [] }] } : { rows: [] });
    // 0d: sign-in answers also carry the session; SIGN_IN carries sid + approximate device
    await authCtl.login({ body: { username: 'Boss', password: 'wrong secret!' }, ip: '10.0.0.9' }, res());
    await authCtl.login({ body: { username: 'nobody', password: 'wrong secret!' }, ip: '10.0.0.9' }, res());
    const ok = res();
    await authCtl.login({ body: { username: 'boss', password: 'correct horse battery' }, ip: '10.0.0.9' }, ok);
    expect(ok.body.token).toBeTruthy();
    expect(audits()).toEqual([
      { actor: 'boss', actorRole: 'admin', action: 'SIGN_IN_FAILED', entityType: 'user', entityId: 'boss', newValue: { ip: '10.0.0.9', reason: 'wrong_password' } },
      { actor: 'unknown', actorRole: 'unknown', action: 'SIGN_IN_FAILED', entityType: 'user', entityId: 'unknown', newValue: { ip: '10.0.0.9', reason: 'unknown_user' } },
      { actor: 'boss', actorRole: 'admin', action: 'SIGN_IN', entityType: 'user', entityId: 'boss', newValue: { ip: '10.0.0.9', sid: ok.body.session.sid, browser: null, os: null, device: null } },
    ]);
    expect(JSON.stringify(audits())).not.toMatch(/wrong secret|correct horse|nobody/);
  });

  it('desk AGENT_SIGN_IN and AGENT_SIGN_IN_FAILED — never the PIN', async () => {
    h.impl = (sql, p) => (/FROM agents WHERE LOWER\(agent_id\)/.test(sql) && p[0] === 'a1'
      ? { rows: [{ id: 7, agent_id: 'a1', full_name: 'Ann', pin_hash: 'h', active: true, agent_type: 'internal' }] } : { rows: [] });
    await desk.agentLogin({ body: { agent_id: 'a1', pin: '9999' }, ip: '10.0.0.7' }, res());
    await desk.agentLogin({ body: { agent_id: 'zz', pin: '9999' }, ip: '10.0.0.7' }, res());
    const ok = res();
    await desk.agentLogin({ body: { agent_id: 'a1', pin: 'right-pin' }, ip: '10.0.0.7' }, ok);
    expect(ok.body.token).toBeTruthy();
    expect(audits()).toEqual([
      { actor: 'a1', actorRole: 'agent', action: 'AGENT_SIGN_IN_FAILED', entityType: 'agent', entityId: 'a1', newValue: { ip: '10.0.0.7', reason: 'wrong_pin' } },
      { actor: 'unknown', actorRole: 'agent', action: 'AGENT_SIGN_IN_FAILED', entityType: 'agent', entityId: 'unknown', newValue: { ip: '10.0.0.7', reason: 'unknown_user' } },
      { actor: 'a1', actorRole: 'agent', action: 'AGENT_SIGN_IN', entityType: 'agent', entityId: 'a1', newValue: { ip: '10.0.0.7', sid: ok.body.session.sid, browser: null, os: null, device: null } },
    ]);
    expect(JSON.stringify(audits())).not.toMatch(/9999|right-pin|zz/);
  });

  it('REPORT_EXPORTED for the report export (type, business dates, row count) and CDR export=1 only', async () => {
    h.impl = () => ({ rows: [{ queue_name: 'q1' }, { queue_name: 'q2' }] });
    await reports.exportReport({ query: { type: 'queue-performance', from: '2026-12-01', to: '2026-12-07' }, user: admin }, res());
    expect(audits()[0]).toEqual({ actor: 'admin', actorRole: 'admin', action: 'REPORT_EXPORTED', entityType: 'report', entityId: 'queue-performance',
      newValue: { type: 'queue-performance', format: 'csv', from: '2026-12-01', to: '2026-12-07', rows: 2 } });
    writeAudit.mockClear();
    await reports.getCDRReport({ query: { from: '2026-12-01', to: '2026-12-07' }, user: admin }, res());
    expect(writeAudit).not.toHaveBeenCalled();
    await reports.getCDRReport({ query: { from: '2026-12-01', to: '2026-12-07', export: '1' }, user: admin }, res());
    expect(audits()[0]).toMatchObject({ action: 'REPORT_EXPORTED', entityId: 'cdr', newValue: { type: 'cdr', from: '2026-12-01', to: '2026-12-07', rows: 2 } });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('409 on duplicates and the server password minimum', () => {
  it('user: duplicate username on create / rename → 409; short password → 400 (create and reset)', async () => {
    h.impl = () => { throw dup(); };
    const c = res();
    await users.createUser({ body: { username: 'sam', password: 'long enough pw' }, user: admin }, c);
    expect([c.statusCode, c.body]).toEqual([409, { error: 'A user with that username already exists' }]);
    const u = res();
    await users.updateUser({ params: { id: '2' }, body: { username: 'sam', role: 'supervisor' }, user: admin }, u);
    expect([u.statusCode, u.body]).toEqual([409, { error: 'A user with that username already exists' }]);
    h.impl = null;
    query.mockClear();
    for (const [fn, req] of [
      [users.createUser, { body: { username: 'new', password: '123456789' }, user: admin }],
      [users.resetPassword, { params: { id: '2' }, body: { password: '123456789' }, user: admin }],
    ]) {
      const r = res(); await fn(req, r);
      expect([r.statusCode, r.body]).toEqual([400, { error: 'Password must be at least 10 characters' }]);
    }
    expect(query).not.toHaveBeenCalled();
  });

  it('a 10-character password is accepted', async () => {
    h.impl = () => ({ rows: [{ id: 3, username: 'new', role: 'supervisor' }] });
    const r = res();
    await users.createUser({ body: { username: 'new', password: '1234567890' }, user: admin }, r);
    expect(r.statusCode).toBe(201);
  });

  it('agent: duplicate ID → 409 and nothing is sent to FreeSWITCH', async () => {
    h.impl = (sql) => { if (/INSERT INTO agents/.test(sql)) throw dup(); return { rows: [] }; };
    const r = res();
    await agents.createAgent({ body: { agentId: 'a1', fullName: 'Ann', avayaExtension: '1001', contact: 'sofia/gateway/gw/1001' }, user: admin }, r);
    expect([r.statusCode, r.body]).toEqual([409, { error: 'An agent with that ID already exists' }]);
    for (const f of Object.values(cc)) expect(f).not.toHaveBeenCalled();
  });

  it('queue: duplicate name → 409 and nothing is sent to FreeSWITCH', async () => {
    h.impl = (sql) => { if (/INSERT INTO queues/.test(sql)) throw dup(); return { rows: [] }; };
    const r = res();
    await queues.createQueue({ body: { name: 'sales', displayName: 'Sales' }, user: admin }, r);
    expect([r.statusCode, r.body]).toEqual([409, { error: 'A queue with that name already exists' }]);
    expect(cc.queueAdd).not.toHaveBeenCalled();
  });

  it('other database errors are not turned into 409', async () => {
    h.impl = () => { throw Object.assign(new Error('boom'), { code: '23502' }); };
    await expect(users.createUser({ body: { username: 'x', password: '1234567890' }, user: admin }, res())).rejects.toThrow('boom');
  });
});
