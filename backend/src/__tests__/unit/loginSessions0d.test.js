// 0d PR 1 — sign-in sessions (brief FS-ENGINEERING/feature-briefs/fscc-0d-sessions-revocation.md,
// §2a wins over §2, §8 = the contract with the browsers). Database, FreeSWITCH, sockets and the
// relay are stand-ins; the real SQL, locks and migration 029 are in
// integration/loginSessions.realdb.test.js; the relay by sid in sipRelaySessions0d.test.js.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import jwt from 'jsonwebtoken';
import { EventEmitter } from 'node:events';
import { SID, SID_B, SID_C, OPEN } from '../helpers/sessions.js';

const h = vi.hoisted(() => ({
  query: null, tx: null, log: [], presence: null, relay: null,
}));
vi.mock('../../../config/index.js', () => ({
  config: {
    env: 'test', jwt: { secret: 'secret-0d' }, cors: { origin: [] }, fs: {},
    telephony: { mode: 'HYBRID', ticketTtlMs: 30_000 },
    sessions: { staffMaxHours: 8, agentMaxHours: 12, idleMinutes: 30, historyDays: 90 },
  },
}));
vi.mock('../../../db/pool.js', () => ({
  query: vi.fn(async (sql, p = []) => { h.log.push(String(sql)); return (h.query ? await h.query(String(sql), p) : null) ?? { rows: [], rowCount: 0 }; }),
  pool: {
    connect: vi.fn(async () => ({
      query: async (sql, p = []) => { h.log.push(String(sql)); return (h.tx ? await h.tx(String(sql), p) : null) ?? { rows: [], rowCount: 0 }; },
      release() {},
    })),
  },
}));
vi.mock('../../../services/eslService.js', () => ({
  cc: { agentSetStatus: vi.fn(async () => { h.log.push('ESL Logged Out'); return '+OK'; }) },
  ccEvents: new EventEmitter(), isConnected: () => true,
}));
vi.mock('../../../services/auditService.js', () => ({
  writeAudit: vi.fn(async () => 1),
  writeAuditStrict: vi.fn(async (_c, e) => { h.log.push(`AUDIT ${e.action}`); }),
  staffActor: (req) => ({ actor: req.user?.username, actorRole: req.user?.role }),
}));
vi.mock('../../../services/phonePresenceService.js', async (orig) => ({ ...(await orig()), getPhonePresence: () => h.presence }));
vi.mock('../../../services/sipRelayService.js', async (orig) => ({ ...(await orig()), getSipRelay: () => h.relay }));

const { query } = await import('../../../db/pool.js');
const { cc } = await import('../../../services/eslService.js');
const { writeAudit, writeAuditStrict } = await import('../../../services/auditService.js');
const principal = await import('../../../services/principalService.js');
const auth = await import('../../../middleware/auth.js');
const sessions = await import('../../../services/loginSessionService.js');
const registry = await import('../../../services/socketRegistry.js');
const desk = await import('../../../controllers/agentDeskController.js');
const authCtl = await import('../../../controllers/authController.js');
const users = await import('../../../controllers/usersController.js');
const { getTicketStore } = await import('../../../services/relayTicketStore.js');
const { createPhonePresence } = await vi.importActual('../../../services/phonePresenceService.js');
const { sessionConfigFrom, ttlToHours } = await vi.importActual('../../../config/index.js');
const { createSessionEndGuard, JUST_ENDED_SQL } = await import('../../../services/sessionEndGuard.js');

const SECRET = 'secret-0d';
const NOW = Math.floor(Date.now() / 1000);
const res = () => {
  const r = { statusCode: 200, body: undefined, headers: {} };
  r.status = vi.fn((c) => { r.statusCode = c; return r; });
  r.json = vi.fn((b) => { r.body = b; return r; });
  r.set = vi.fn((k, v) => { r.headers[k] = v; return r; });
  r.end = vi.fn(() => r);
  return r;
};
const run = async (mw, req) => { const r = res(); const next = vi.fn(); await mw(req, r, next); return { r, next, req }; };
const bearer = (payload, { method = 'GET', headers = {}, alg } = {}) => ({
  method, headers: { authorization: `Bearer ${jwt.sign(payload, SECRET, alg ? { algorithm: alg } : undefined)}`, ...headers },
});
const audits = () => writeAudit.mock.calls.map(([a]) => a);

// A person store answering the principal statement like PostgreSQL would: the session json
// only for this person's sid ($2), state computed from the row.
const store = { users: {}, agents: {}, sessions: {} };
function principalDb(sql, p) {
  const sessionFor = (owner) => {
    const s = store.sessions[p[1]];
    if (!p[1] || !s || s.owner !== owner) return null;
    return { state: s.state, endKind: s.endKind ?? null, endedBy: s.endedBy ?? null, expiresAt: s.expiresAt ?? OPEN().expiresAt };
  };
  if (sql === principal.STAFF_SQL) { const u = store.users[p[0]]; return { rows: u ? [{ ...u, session: sessionFor(`u${p[0]}`) }] : [] }; }
  if (sql === principal.AGENT_SQL) { const a = store.agents[p[0]]; return { rows: a ? [{ ...a, session: sessionFor(`a${p[0]}`) }] : [] }; }
  return null;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.log = []; h.query = principalDb; h.tx = null; h.presence = null; h.relay = null;
  store.users = {
    1: { id: 1, username: 'boss', role: 'admin', permissions: [], sessions_valid_after: null },
    2: { id: 2, username: 'sam', role: 'supervisor', permissions: ['change_agent_state'], sessions_valid_after: null },
  };
  store.agents = { a1: { agent_id: 'a1', full_name: 'Ann', active: true, sessions_valid_after: null } };
  store.sessions = { [SID]: { owner: 'u1', state: 'open' }, [SID_B]: { owner: 'aa1', state: 'open' } };
  // agent sessions are owned by `a<agentId>`
  store.sessions[SID_B].owner = 'aa1';
});

// ─────────────────────────────────────────────────────────────────────────────
describe('per-request check (§2.3, §8 401 / 503 / header)', () => {
  it('a token without sid (from before 0d) → 401 session_revoked reason no_session', async () => {
    const { r, next } = await run(auth.requireAuth, bearer({ id: 1, username: 'boss', role: 'admin' }));
    expect(next).not.toHaveBeenCalled();
    expect(r.statusCode).toBe(401);
    expect(r.body).toMatchObject({ code: 'session_revoked', reason: 'no_session' });
    const d = await run(auth.requireAgentAuth, bearer({ agentId: 'a1', role: 'agent' }));
    expect(d.r.body).toMatchObject({ code: 'session_revoked', reason: 'no_session' });
  });

  it('an open session passes: req.user.sid, req.sessionId and X-Session-Expires-At (ISO)', async () => {
    const exp = new Date(Date.now() + 7200_000).toISOString();
    store.sessions[SID].expiresAt = exp;
    const { r, next, req } = await run(auth.requireAuth, bearer({ id: 1, role: 'admin', sid: SID }));
    expect(next).toHaveBeenCalledOnce();
    expect(req.user.sid).toBe(SID);
    expect(req.sessionId).toBe(SID);
    expect(r.headers['X-Session-Expires-At']).toBe(exp);
  });

  it('another person\'s sid, an unknown sid and a non-UUID sid → no_session (the bad sid never reaches SQL)', async () => {
    for (const sid of [SID_B, SID_C, 'not-a-uuid']) {
      const { r } = await run(auth.requireAuth, bearer({ id: 1, role: 'admin', sid }));
      expect(r.body.reason).toBe('no_session');
    }
    const last = query.mock.calls.at(-1);
    expect(last[1][1]).toBeNull();
  });

  it('ended / signed out / expired / idle / revoked → that reason; endedBy only when ended by someone', async () => {
    const cases = [
      [{ state: 'ended', endKind: 'ended', endedBy: 'Sam Supervisor' }, { reason: 'ended', endedBy: 'Sam Supervisor' }],
      [{ state: 'ended', endKind: 'logout', endedBy: 'boss' }, { reason: 'signed_out' }],
      [{ state: 'ended', endKind: 'revoked', endedBy: 'boss' }, { reason: 'revoked' }],
      [{ state: 'ended', endKind: 'idle' }, { reason: 'idle' }],
      [{ state: 'expired' }, { reason: 'expired' }],
      [{ state: 'idle' }, { reason: 'idle' }],
    ];
    for (const [s, want] of cases) {
      store.sessions[SID] = { owner: 'u1', ...s };
      const { r } = await run(auth.requireAuth, bearer({ id: 1, role: 'admin', sid: SID }));
      expect(r.statusCode).toBe(401);
      expect(r.body).toEqual({ error: expect.any(String), code: 'session_revoked', ...want });
      if (!want.endedBy) expect(r.body).not.toHaveProperty('endedBy');
    }
    expect(JSON.stringify(cases)).not.toBe('');
  });

  it('the body of an end by someone names them in plain words', async () => {
    store.sessions[SID] = { owner: 'u1', state: 'ended', endKind: 'ended', endedBy: 'Sam' };
    const { r } = await run(auth.requireAuth, bearer({ id: 1, role: 'admin', sid: SID }));
    expect(r.body.error).toBe('Your session was ended by Sam. Please sign in again.');
  });

  it('password reset after the token (sessions_valid_after) → revoked even with an open session (second guard)', async () => {
    store.users[1].sessions_valid_after = new Date((NOW - 10) * 1000);
    const { r } = await run(auth.requireAuth, bearer({ id: 1, role: 'admin', sid: SID, iat: NOW - 3600 }));
    expect(r.body.reason).toBe('revoked');
  });

  it('database error → 503 auth_unavailable on the portal and the desk (nobody signed out)', async () => {
    h.query = () => { throw new Error('db down'); };
    const a = await run(auth.requireAuth, bearer({ id: 1, role: 'admin', sid: SID }));
    expect(a.r.statusCode).toBe(503);
    expect(a.r.body).toEqual({ error: expect.any(String), code: 'auth_unavailable' });
    const b = await run(auth.requireAgentAuth, bearer({ agentId: 'a1', role: 'agent', sid: SID_B }));
    expect(b.r.statusCode).toBe(503);
    expect(b.r.body.code).toBe('auth_unavailable');
    expect(a.next).not.toHaveBeenCalled();
  });

  it('HS256 is pinned: a token signed with another algorithm is refused before the database', async () => {
    const { r } = await run(auth.requireAuth, bearer({ id: 1, role: 'admin', sid: SID }, { alg: 'HS512' }));
    expect(r.body.code).toBe('session_expired');
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ id: 1, role: 'admin', sid: SID })).toString('base64url')}.`;
    const n = await run(auth.requireAuth, { headers: { authorization: `Bearer ${none}` } });
    expect(n.r.body.code).toBe('session_expired');
    expect(query).not.toHaveBeenCalled();
  });

  it('touch (§2a.15): only on X-User-Active: 1 or a write method; throttled to 60 s in the same statement', async () => {
    const touchOf = () => query.mock.calls.at(-1)[1][3];
    await run(auth.requireAuth, bearer({ id: 1, role: 'admin', sid: SID }));
    expect(touchOf()).toBe(false);                       // a poll is not activity
    await run(auth.requireAuth, bearer({ id: 1, role: 'admin', sid: SID }, { headers: { 'x-user-active': '1' } }));
    expect(touchOf()).toBe(true);
    await run(auth.requireAuth, bearer({ id: 1, role: 'admin', sid: SID }, { method: 'POST' }));
    expect(touchOf()).toBe(true);
    await run(auth.requireAgentAuth, bearer({ agentId: 'a1', role: 'agent', sid: SID_B }, { method: 'PUT' }));
    expect(touchOf()).toBe(true);
    // one statement: check + touch; the touch never revives an idle / ended / expired row
    for (const sql of [principal.STAFF_SQL, principal.AGENT_SQL]) {
      expect(sql).toMatch(/UPDATE login_sessions l SET last_active_at = now\(\)/);
      expect(sql).toMatch(/l\.last_active_at <= now\(\) - interval '60 seconds'/);
      expect(sql).toMatch(/s\.ended_at IS NULL AND s\.expires_at > now\(\) AND NOT s\.idle/);
    }
    expect(query.mock.calls.at(-1)[1][2]).toBe(30);      // SESSION_IDLE_MINUTES
  });

  it('agent idle (§2a.8): only Logged Out with no call (SQL); a live relay dialog keeps it open', async () => {
    expect(principal.AGENT_SQL).toMatch(/a\.status = 'Logged Out' AND COALESCE\(a\.state, ''\) <> ALL\(\$5::text\[\]\)/);
    expect(principal.AGENT_SQL).toMatch(/NOT EXISTS \(SELECT 1 FROM calls c/);
    store.sessions[SID_B].state = 'idle';
    const off = await run(auth.requireAgentAuth, bearer({ agentId: 'a1', role: 'agent', sid: SID_B }));
    expect(off.r.body.reason).toBe('idle');
    h.relay = { hasLiveDialog: (id) => id === 'a1' };
    const on = await run(auth.requireAgentAuth, bearer({ agentId: 'a1', role: 'agent', sid: SID_B }));
    expect(on.next).toHaveBeenCalledOnce();
    expect(on.req.sessionId).toBe(SID_B);
  });

  it('deactivated agent → revoked; a staff token on the desk is still 403', async () => {
    store.agents.a1.active = false;
    const { r } = await run(auth.requireAgentAuth, bearer({ agentId: 'a1', role: 'agent', sid: SID_B }));
    expect(r.body.reason).toBe('revoked');
    const s = await run(auth.requireAgentAuth, bearer({ id: 1, role: 'admin', sid: SID }));
    expect(s.r.statusCode).toBe(403);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('sign-in (§2.2, §8 tokens)', () => {
  it('staff: session row + SIGN_IN in one transaction; token { …, sid } with exp = expires_at; answer has session', async () => {
    const bcrypt = (await import('bcryptjs')).default;
    vi.spyOn(bcrypt, 'compare').mockResolvedValue(true);
    h.query = (sql, p) => (/FROM users WHERE username/.test(sql) ? { rows: [{ id: 1, username: 'boss', password_hash: 'h', role: 'admin', permissions: [] }] } : null);
    const r = res();
    await authCtl.login({ body: { username: 'boss', password: 'pw' }, ip: '10.1.2.3', headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36' } }, r);
    expect(r.statusCode).toBe(200);
    const tok = jwt.verify(r.body.token, SECRET, { algorithms: ['HS256'] });
    expect(tok).toMatchObject({ id: 1, username: 'boss', role: 'admin', permissions: [], sid: r.body.session.sid });
    expect(tok.exp).toBe(Math.floor(Date.parse(r.body.session.expiresAt) / 1000));
    expect(tok.exp - tok.iat).toBeGreaterThan(8 * 3600 - 5);
    expect(tok.exp - tok.iat).toBeLessThanOrEqual(8 * 3600);
    const i = (re) => h.log.findIndex((s) => re.test(s));
    expect(i(/^BEGIN$/)).toBeLessThan(i(/FROM users WHERE id = \$1 FOR UPDATE/));
    expect(i(/FOR UPDATE/)).toBeLessThan(i(/INSERT INTO login_sessions/));
    expect(i(/INSERT INTO login_sessions/)).toBeLessThan(i(/AUDIT SIGN_IN/));
    expect(i(/AUDIT SIGN_IN/)).toBeLessThan(i(/^COMMIT$/));
    const audit = writeAuditStrict.mock.calls[0][1];
    expect(audit.newValue).toEqual({ ip: '10.1.2.3', sid: r.body.session.sid, browser: 'Chrome', os: 'Windows', device: 'Desktop' });
    expect(JSON.stringify(audit)).not.toMatch(/pw|eyJ/);
  });

  it('staff: the session row cannot be written → 503, no token', async () => {
    h.query = (sql) => (/FROM users WHERE username/.test(sql) ? { rows: [{ id: 1, username: 'boss', password_hash: 'h', role: 'admin' }] } : null);
    h.tx = (sql) => { if (/INSERT INTO login_sessions/.test(sql)) throw new Error('disk full'); return null; };
    const bcrypt = (await import('bcryptjs')).default;
    vi.spyOn(bcrypt, 'compare').mockResolvedValue(true);
    const r = res();
    await authCtl.login({ body: { username: 'boss', password: 'pw' }, ip: '10.1.2.3', headers: {} }, r);
    expect(r.statusCode).toBe(503);
    expect(r.body.token).toBeUndefined();
    expect(h.log).toContain('ROLLBACK');
  });

  it('agent: token { agentId, fullName, role, sid }, exp = 12 h session; AGENT_SIGN_IN inside the transaction', async () => {
    const bcrypt = (await import('bcryptjs')).default;
    vi.spyOn(bcrypt, 'compare').mockResolvedValue(true);
    h.query = (sql) => (/FROM agents WHERE LOWER\(agent_id\)/.test(sql)
      ? { rows: [{ id: 7, agent_id: 'a1', full_name: 'Ann', pin_hash: 'h', active: true, agent_type: 'internal' }] } : null);
    const r = res();
    await desk.agentLogin({ body: { agent_id: 'a1', pin: '1234' }, ip: '::ffff:10.0.0.5', headers: {} }, r);
    expect(r.statusCode).toBe(200);
    const tok = jwt.verify(r.body.token, SECRET, { algorithms: ['HS256'] });
    expect(tok).toMatchObject({ agentId: 'a1', fullName: 'Ann', role: 'agent', sid: r.body.session.sid });
    expect(tok.exp - tok.iat).toBeGreaterThan(12 * 3600 - 5);
    expect(h.log.some((s) => /INSERT INTO login_sessions[\s\S]*'agent', \$2, 'desk'/.test(s))).toBe(true);
    expect(writeAuditStrict.mock.calls[0][1]).toMatchObject({ action: 'AGENT_SIGN_IN', entityId: 'a1', newValue: { sid: tok.sid, ip: '::ffff:10.0.0.5' } });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A small login_sessions table behind the ending transaction (fake pool client).
function sessionTx({ agentStatus = 'Available', open = [], agentExists = true, callUp = false }) {
  const rows = new Map(open.map((sid) => [sid, { sid, open: true }]));
  const writes = [];
  const agent = { status: agentStatus };
  h.tx = (sql, p) => {
    if (/FROM agents WHERE agent_id = \$1 FOR UPDATE/.test(sql)) return { rows: agentExists ? [{ id: 7, agent_id: 'a1', status: agent.status, state: null }] : [] };
    // B9: the own sign-out's call check runs on this (transaction) client
    if (/ringing_or_queue_call/.test(sql)) return { rows: [{ ringing_or_queue_call: Boolean(callUp), open_call: false }] };
    if (/SELECT sid FROM login_sessions WHERE agent_pk = \$1/.test(sql)) return { rows: [...rows.values()].filter((r) => r.open).map(({ sid }) => ({ sid })) };
    if (/^\s*UPDATE login_sessions SET ended_at/.test(sql)) {
      // B3: the idle condition on the locked agent row is part of the UPDATE
      if (/a\.status = 'Logged Out'/.test(sql) && agent.status !== 'Logged Out') return { rows: [] };
      const targets = /sid = ANY/.test(sql) ? p.at(-1) : /sid <> /.test(sql) ? [...rows.keys()].filter((s) => s !== p.at(-1)) : [...rows.keys()];
      const ended = targets.filter((s) => rows.get(s)?.open);
      for (const s of ended) rows.get(s).open = false;
      writes.push({ endKind: p[1], endedBy: p[2], sids: ended });
      return { rows: ended.map((sid) => ({ sid })) };
    }
    if (/UPDATE agents SET status = 'Logged Out'/.test(sql)) { writes.push('agents Logged Out'); return { rows: [] }; }
    if (/INSERT INTO agent_state_log/.test(sql)) { writes.push(`state log ${p[1]}`); return { rows: [] }; }
    return null;
  };
  return { rows, writes, agent };
}

describe('ending desk sessions — D-S4 Logged Out on the last one (§2a.6)', () => {
  beforeEach(() => {
    h.presence = { sessionEnded: vi.fn(() => 'closed') };
  });

  it('two desks: ending A leaves B open — no status change, no FreeSWITCH command, only A\'s phone', async () => {
    const t = sessionTx({ open: [SID, SID_B] });
    const out = await sessions.endAgentSessions('a1', { sids: [SID] }, { endKind: 'ended', endedBy: 'Sam' });
    expect(out).toMatchObject({ sids: [SID], lastSession: false, loggedOut: false });
    expect(t.writes).not.toContain('agents Logged Out');
    expect(cc.agentSetStatus).not.toHaveBeenCalled();
    expect(h.presence.sessionEnded).toHaveBeenCalledWith('a1', SID, { lastSession: false });
    expect(h.presence.sessionEnded).not.toHaveBeenCalledWith('a1', SID_B, expect.anything());
  });

  it('the last desk session: bookkeeping in the transaction (state log session_ended, Live Agents closed), FreeSWITCH after COMMIT', async () => {
    const t = sessionTx({ open: [SID] });
    const out = await sessions.endAgentSessions('a1', { sids: [SID] }, { endKind: 'ended', endedBy: 'Sam', actorRole: 'supervisor' });
    expect(out).toMatchObject({ lastSession: true, loggedOut: true });
    expect(t.writes).toEqual([{ endKind: 'ended', endedBy: 'Sam', sids: [SID] }, 'agents Logged Out', 'state log session_ended']);
    const i = (re) => h.log.findIndex((s) => re.test(s));
    expect(i(/pg_advisory_xact_lock/)).toBeLessThan(i(/FROM agents WHERE agent_id = \$1 FOR UPDATE/));     // lock order
    expect(i(/FOR UPDATE/)).toBeLessThan(i(/SELECT sid FROM login_sessions WHERE agent_pk/));
    expect(i(/UPDATE agents SET status = 'Logged Out'/)).toBeLessThan(i(/^COMMIT$/));
    expect(h.log.some((s) => /FROM agent_sessions/.test(s))).toBe(true);                                    // Live Agents period
    expect(i(/^COMMIT$/)).toBeLessThan(h.log.indexOf('ESL Logged Out'));
    expect(cc.agentSetStatus).toHaveBeenCalledWith('a1', 'Logged Out');
    expect(audits()).toContainEqual(expect.objectContaining({ action: 'AGENT_LOGGED_OUT', entityId: 'a1', newValue: expect.objectContaining({ result: 'ok', reason: 'session_ended' }) }));
    expect(audits()).toContainEqual(expect.objectContaining({ action: 'SESSION_ENDED', actor: 'Sam', newValue: expect.objectContaining({ sids: [SID], logged_out: true }) }));
    expect(h.presence.sessionEnded).toHaveBeenCalledWith('a1', SID, { lastSession: true });
  });

  it('race of two desks ended at the same time: the locked count decides — exactly one step to 0', async () => {
    const t = sessionTx({ open: [SID, SID_B] });
    const [a, b] = [await sessions.endAgentSessions('a1', { sids: [SID] }, { endKind: 'ended' }),
      await sessions.endAgentSessions('a1', { sids: [SID_B] }, { endKind: 'ended' })];
    expect([a.loggedOut, b.loggedOut]).toEqual([false, true]);
    expect(t.writes.filter((w) => w === 'agents Logged Out')).toHaveLength(1);
    // the real-database version (two transactions in parallel) is in loginSessions.realdb.test.js
  });

  it('FreeSWITCH down: logged and audited as failed; the database already says Logged Out; no hang-up ever', async () => {
    sessionTx({ open: [SID] });
    cc.agentSetStatus.mockRejectedValueOnce(new Error('ESL not connected'));
    const out = await sessions.endAgentSessions('a1', { all: true }, { endKind: 'expired' });
    expect(out.loggedOut).toBe(true);
    expect(audits()).toContainEqual(expect.objectContaining({ action: 'AGENT_LOGGED_OUT', newValue: expect.objectContaining({ result: 'failed' }) }));
    expect(h.log.join('\n')).not.toMatch(/hupall|uuid_kill|hangup/i);
  });

  it('agents with no open rows are never touched; an agent already Logged Out gets no command; logout none = no status', async () => {
    sessionTx({ open: [] });
    expect(await sessions.endAgentSessions('a1', { all: true }, { endKind: 'revoked' })).toMatchObject({ sids: [], loggedOut: false });
    sessionTx({ open: [SID], agentStatus: 'Logged Out' });
    expect((await sessions.endAgentSessions('a1', { all: true }, { endKind: 'idle' })).loggedOut).toBe(false);
    sessionTx({ open: [SID] });
    expect((await sessions.endAgentSessions('a1', { all: true }, { endKind: 'revoked' }, { logout: 'none' })).loggedOut).toBe(false);
    expect(cc.agentSetStatus).not.toHaveBeenCalled();
  });

  it('a deadlock (40P01) is retried once', async () => {
    let n = 0;
    const base = sessionTx({ open: [SID] });
    const inner = h.tx;
    h.tx = (sql, p) => { if (/FOR UPDATE/.test(sql) && /agents/.test(sql) && n++ === 0) throw Object.assign(new Error('deadlock'), { code: '40P01' }); return inner(sql, p); };
    const out = await sessions.endAgentSessions('a1', { sids: [SID] }, { endKind: 'ended' });
    expect(out.sids).toEqual([SID]);
    expect(h.log.filter((s) => s === 'ROLLBACK')).toHaveLength(1);
    expect(base.writes.length).toBeGreaterThan(0);
  });

  it('unused relay tickets of the ended sid are revoked; tickets of the other desk stay', async () => {
    sessionTx({ open: [SID, SID_B] });
    const ts = getTicketStore(30_000);
    const a = ts.issue({ agentId: 'a1', extension: '1001', sid: SID }).ticket;
    const b = ts.issue({ agentId: 'a1', extension: '1001', sid: SID_B }).ticket;
    await sessions.endAgentSessions('a1', { sids: [SID] }, { endKind: 'ended' });
    expect(ts.consume(a)).toBeNull();
    expect(ts.consume(b)).toMatchObject({ sid: SID_B });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('own sign-out (§8 Logout, §2a.7)', () => {
  const deskReq = () => ({ agentId: 'a1', sessionId: SID, headers: {}, ip: '10.0.0.1' });
  beforeEach(() => { h.presence = { sessionEnded: vi.fn(() => 'closed'), agentLoggedOut: vi.fn(), getPhoneStatus: () => 'online' }; });

  it('desk, last session with a call up (queue state / open call) → 409 call_in_progress, nothing ended', async () => {
    const t = sessionTx({ open: [SID], callUp: true });
    const r = res();
    await desk.agentLogout(deskReq(), r);
    expect(r.statusCode).toBe(409);
    expect(r.body).toEqual(desk.CALL_IN_PROGRESS);
    expect(t.writes).toEqual([]);
  });

  it('desk, last session with a direct browser call (relay dialog, not in the queue state) → 409 too', async () => {
    sessionTx({ open: [SID] });
    h.relay = { hasLiveDialog: () => true };
    const r = res();
    await desk.agentLogout(deskReq(), r);
    expect(r.statusCode).toBe(409);
  });

  it('desk, other desks open → ends this row only, status unchanged (even during a call)', async () => {
    const t = sessionTx({ open: [SID, SID_B] });
    h.relay = { hasLiveDialog: () => true };
    const r = res();
    await desk.agentLogout(deskReq(), r);
    expect(r.body).toEqual({ ok: true, loggedOut: false, otherSessions: true });
    expect(t.writes).toEqual([{ endKind: 'logout', endedBy: 'a1', sids: [SID] }]);
    expect(cc.agentSetStatus).not.toHaveBeenCalled();
    expect(audits()).toContainEqual(expect.objectContaining({ action: 'AGENT_SIGN_OUT', newValue: expect.objectContaining({ sid: SID, other_desks: true }) }));
  });

  it('desk, last session, no call → row ended and Logged Out as today (state log agent_self)', async () => {
    const t = sessionTx({ open: [SID] });
    const r = res();
    await desk.agentLogout(deskReq(), r);
    expect(r.body).toEqual({ ok: true, loggedOut: true, otherSessions: false });
    expect(t.writes).toContain('state log agent_self');
    expect(cc.agentSetStatus).toHaveBeenCalledWith('a1', 'Logged Out');
  });

  it('the Logged Out status (existing path) also ends this desk\'s row, without a second status', async () => {
    const t = sessionTx({ open: [SID] });
    h.query = (sql) => (/ringing_or_queue_call/.test(sql) ? { rows: [{ ringing_or_queue_call: false, open_call: false }] } : null);
    const r = res();
    await desk.agentSetStatus({ ...deskReq(), body: { status: 'Logged Out' } }, r);
    expect(r.statusCode).toBe(200);
    expect(t.writes).toEqual([{ endKind: 'logout', endedBy: 'a1', sids: [SID] }]);   // no 'agents Logged Out' from the session path
    expect(cc.agentSetStatus).toHaveBeenCalledTimes(1);                              // the status path's own command
  });

  it('portal POST /api/auth/logout ends this session only, audits SIGN_OUT and disconnects its sockets', async () => {
    let endSql;
    h.tx = (sql, p) => { if (/UPDATE login_sessions SET ended_at/.test(sql)) { endSql = { sql, p }; return { rows: [{ sid: SID }] }; } return null; };
    const io = fakeIo();
    const s1 = io.add({ sid: SID, userId: 1 }); const s2 = io.add({ sid: SID_C, userId: 1 });
    const r = res();
    await authCtl.logout({ user: { id: 1, username: 'boss', role: 'admin', sid: SID }, headers: {}, ip: '10.0.0.2' }, r);
    expect(r.body).toEqual({ ok: true, ended: 1 });
    expect(endSql.sql).toMatch(/user_id = \$1 AND kind = 'staff' AND ended_at IS NULL AND sid = ANY/);
    expect(endSql.p[1]).toBe('logout');
    expect(endSql.p.at(-1)).toEqual([SID]);
    expect(s1.sent).toEqual([{ ev: 'client:revoked', p: { reason: 'signed_out', code: 'session_revoked' } }]);
    expect(s1.disconnected).toBe(true);
    expect(s2.sent).toEqual([]);
    expect(audits()).toContainEqual(expect.objectContaining({ action: 'SIGN_OUT', entityId: 'boss', newValue: { ip: '10.0.0.2', sid: SID } }));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
function fakeIo() {
  const map = new Map();
  let n = 0;
  const io = {
    sockets: { sockets: map },
    add(props) {
      const id = `k${++n}`;
      const s = { id, rooms: new Set([id, ...(props.sid ? [`session:${props.sid}`] : [])]), sent: [], disconnected: false, ...props,
        leave(r) { s.rooms.delete(r); }, emit(ev, p) { s.sent.push({ ev, p }); }, disconnect() { s.disconnected = true; } };
      map.set(id, s);
      return s;
    },
  };
  registry.registerIO(io);
  return io;
}

describe('cut-offs (§2.4, §2a.9, §2a.10)', () => {
  it('own password reset keeps THIS session (new token, same sid) and ends the others', async () => {
    let endSql;
    h.query = (sql) => (/^UPDATE users SET password_hash/.test(sql) ? { rows: [{ id: 1, username: 'boss', role: 'admin', permissions: [] }] } : null);
    h.tx = (sql, p) => { if (/UPDATE login_sessions SET ended_at/.test(sql)) { endSql = { sql, p }; return { rows: [{ sid: SID_C }] }; } return null; };
    const io = fakeIo();
    const mine = io.add({ sid: SID, userId: 1 }); const other = io.add({ sid: SID_C, userId: 1 });
    const exp = NOW + 5000;
    const r = res();
    await users.resetPassword({ params: { id: '1' }, body: { password: 'a-long-password' }, headers: {},
      user: { id: 1, username: 'boss', role: 'admin', sid: SID, exp } }, r);
    expect(endSql.sql).toMatch(/AND sid <> \$6::uuid/);
    expect(endSql.p.at(-1)).toBe(SID);
    expect(endSql.p[1]).toBe('revoked');
    const tok = jwt.verify(r.body.token, SECRET);
    expect(tok.sid).toBe(SID);
    expect(tok.exp).toBe(exp);                                     // the session keeps its maximum
    expect(other.disconnected).toBe(true);
    expect(other.sent[0]).toEqual({ ev: 'client:revoked', p: { reason: 'revoked', code: 'session_revoked' } });
    expect(mine.disconnected).toBe(false);
  });

  it('password reset of someone else ends all their sessions', async () => {
    let endSql;
    h.query = (sql) => (/^UPDATE users SET password_hash/.test(sql) ? { rows: [{ id: 2, username: 'sam' }] } : null);
    h.tx = (sql, p) => { if (/UPDATE login_sessions SET ended_at/.test(sql)) { endSql = { sql, p }; return { rows: [] }; } return null; };
    await users.resetPassword({ params: { id: '2' }, body: { password: 'a-long-password' }, headers: {}, user: { id: 1, username: 'boss', role: 'admin', sid: SID } }, res());
    expect(endSql.sql).not.toMatch(/sid <>|sid = ANY/);
    expect(endSql.p[0]).toBe(2);
  });

  it('role / permission change does NOT end sessions (live re-check + socket revoke as today)', async () => {
    h.query = () => ({ rows: [{ id: 2, username: 'sam', role: 'supervisor', permissions: [], previous_permissions: ['view_reports'],
      previous_username: 'sam', previous_role: 'admin' }] });
    await users.updatePermissions({ params: { id: '2' }, body: { permissions: [] }, user: { id: 1, username: 'boss', role: 'admin' } }, res());
    await users.updateUser({ params: { id: '2' }, body: { username: 'sam', role: 'supervisor' }, user: { id: 1, username: 'boss', role: 'admin' } }, res());
    expect(h.log.join('\n')).not.toMatch(/login_sessions/);
  });

  it('user delete: the sessions go with the user (cascade); their sockets are disconnected', async () => {
    h.query = (sql) => (sql === users.DELETE_USER_SQL ? { rows: [{ id: 2, username: 'sam', role: 'supervisor', open_sids: [SID_C] }] } : null);
    expect(users.DELETE_USER_SQL).toMatch(/open AS \(SELECT sid FROM login_sessions WHERE user_id=\$1 AND ended_at IS NULL\)/);
    const io = fakeIo();
    const s = io.add({ sid: SID_C, userId: 2 });
    await users.deleteUser({ params: { id: '2' }, user: { id: 1, username: 'boss', role: 'admin' } }, res());
    expect(s.disconnected).toBe(true);
  });

  it('PIN reset ends every desk session of the agent (D-S4 applies: last one → Logged Out)', async () => {
    const t = sessionTx({ open: [SID, SID_B] });
    h.query = () => ({ rowCount: 1, rows: [] });
    await desk.setAgentPin({ params: { agentId: 'a1' }, body: { pin: '4711' }, headers: {}, user: { id: 1, username: 'boss', role: 'admin' } }, res());
    expect(t.writes[0]).toEqual({ endKind: 'revoked', endedBy: 'boss', sids: [SID, SID_B] });
    expect(t.writes).toContain('state log session_ended');
    expect(JSON.stringify(audits())).not.toContain('4711');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('sockets (§2a.12, §8 Sockets)', () => {
  it('revokeSockets({ sid }): client:revoked { reason, code, endedBy } then disconnect; other sessions untouched', () => {
    const io = fakeIo();
    const a = io.add({ sid: SID, agentId: 'a1' }); const b = io.add({ sid: SID_B, agentId: 'a1' });
    expect(registry.revokeSockets({ sid: SID }, 'ended', { endedBy: 'Sam' })).toBe(1);
    expect(a.sent).toEqual([{ ev: 'client:revoked', p: { reason: 'ended', code: 'session_revoked', endedBy: 'Sam' } }]);
    expect(a.disconnected).toBe(true);
    expect([...a.rooms]).toEqual([a.id]);
    expect(b.sent).toEqual([]);
    // endedBy only for reason ended
    const c = io.add({ sid: SID_C }); registry.revokeSockets({ sid: SID_C }, 'expired', { endedBy: 'x' });
    expect(c.sent[0].p).toEqual({ reason: 'expired', code: 'session_revoked' });
  });

  it('permission-change revokes keep today\'s shape (no code) and do not disconnect', () => {
    const io = fakeIo();
    const a = io.add({ sid: SID, userId: 2 });
    registry.revokeSockets({ userId: 2 }, 'permissions_changed');
    expect(a.sent).toEqual([{ ev: 'client:revoked', p: { reason: 'permissions_changed' } }]);
    expect(a.disconnected).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('phone presence sessionEnded (§2a.2) — never permissionChanged / agentLoggedOut', () => {
  const make = (relay) => createPhonePresence({ getMode: () => 'HYBRID', graceMs: 15_000, relay, loadAgent: async () => null,
    applyPhoneOffline: vi.fn(), logger: { info() {}, warn() {}, error() {} } });

  it('passes the sid to the relay (close by sid); closed at once → presence forgotten when it was the last session', () => {
    const relay = { endSession: vi.fn(() => 'closed'), sessionSid: () => SID, hasSession: () => false, closeAgent: vi.fn() };
    const p = make(relay);
    p.onRegistered({ agentId: 'a1' });
    expect(p.sessionEnded('a1', SID, { lastSession: true })).toBe('closed');
    expect(relay.endSession).toHaveBeenCalledWith(SID);
    expect(relay.closeAgent).not.toHaveBeenCalled();
    expect(p.getPhoneStatus('a1')).toBe('none');
  });

  it('a call is up → deferred; when the relay closes after the call the phone is not counted as lost', () => {
    const relay = { endSession: vi.fn(() => 'deferred'), sessionSid: () => SID, hasSession: () => false, closeAgent: vi.fn() };
    const p = make(relay);
    p.onRegistered({ agentId: 'a1' });
    expect(p.sessionEnded('a1', SID, { lastSession: true })).toBe('deferred');
    expect(p.getPhoneStatus('a1')).toBe('online');
    p.onLost({ agentId: 'a1' }, 'connection closed');               // relay closed after the BYE
    expect(p.getPhoneStatus('a1')).toBe('none');                    // no grace, no PHONE_OFFLINE
  });

  it('another desk still open: the lost phone follows the normal grace (it may become PHONE_OFFLINE)', () => {
    const relay = { endSession: vi.fn(() => 'closed'), sessionSid: () => SID, hasSession: () => false, closeAgent: vi.fn() };
    const p = make(relay);
    p.onRegistered({ agentId: 'a1' });
    p.sessionEnded('a1', SID, { lastSession: false });
    p.onLost({ agentId: 'a1' }, 'connection closed');
    expect(p.getPhoneStatus('a1')).toBe('grace');
    p.stop();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('jobs (§2.12)', () => {
  it('expired + idle: staff in one statement each (RETURNING), agents through the locked path; SESSION_EXPIRED audited', async () => {
    const io = fakeIo();
    const st = io.add({ sid: SID_C, userId: 2 });
    const db = vi.fn(async (sql) => {
      if (/UPDATE login_sessions l SET ended_at = now\(\), end_kind = \$1/.test(sql)) {
        return /expires_at <= now\(\)/.test(sql) ? { rows: [{ sid: SID_C, kind: 'staff', person: 'sam' }] } : { rows: [] };
      }
      if (/SELECT l\.sid, a\.agent_id/.test(sql)) return { rows: [{ sid: SID, agent_id: 'a1', kind: 'idle' }, { sid: SID_B, agent_id: 'a1', kind: 'expired' }] };
      return { rows: [] };
    });
    const t = sessionTx({ open: [SID, SID_B], agentStatus: 'Logged Out' });   // idle needs a Logged Out agent (B3)
    h.presence = { sessionEnded: vi.fn() };
    const out = await sessions.runSessionJob({ db, hasLiveCall: () => false });
    expect(out).toEqual({ expired: 2, idle: 1 });
    expect(st.disconnected).toBe(true);
    expect(st.sent[0].p.reason).toBe('expired');
    expect(t.writes.filter((w) => w.endKind).map((w) => w.endKind).sort()).toEqual(['expired', 'idle']);
    expect(audits().filter((a) => a.action === 'SESSION_EXPIRED').map((a) => a.newValue.reason).sort()).toEqual(['expired', 'expired', 'idle']);
    // idempotent: only open rows (ended_at IS NULL) are ever marked
    for (const [sql] of db.mock.calls) if (/UPDATE login_sessions/.test(sql)) expect(sql).toMatch(/ended_at IS NULL/);
  });

  it('an idle candidate whose browser phone carries a call is not ended (§2a.8)', async () => {
    const db = vi.fn(async (sql) => (/SELECT l\.sid, a\.agent_id/.test(sql) ? { rows: [{ sid: SID, agent_id: 'a1', kind: 'idle' }] } : { rows: [] }));
    const t = sessionTx({ open: [SID] });
    const out = await sessions.runSessionJob({ db, hasLiveCall: () => true });
    expect(out.idle).toBe(0);
    expect(t.writes).toEqual([]);
  });

  it('database down → the run is skipped, nobody ended', async () => {
    const out = await sessions.runSessionJob({ db: async () => { throw new Error('down'); } });
    expect(out.skipped).toBe(true);
    expect(await sessions.runHistoryCleanup({ db: async () => { throw new Error('down'); } })).toBeNull();
  });

  it('history clean-up deletes only ended rows older than SESSION_HISTORY_DAYS', async () => {
    const db = vi.fn(async () => ({ rowCount: 3 }));
    expect(await sessions.runHistoryCleanup({ db })).toBe(3);
    expect(db.mock.calls[0][0]).toMatch(/DELETE FROM login_sessions WHERE ended_at IS NOT NULL AND ended_at < now\(\) - make_interval\(days => \$1::int\)/);
    expect(db.mock.calls[0][1]).toEqual([90]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('D-S6: On Break right after a session end is corrected once to Logged Out', () => {
  const mk = (row, setStatus = vi.fn(async () => '+OK')) => {
    const db = vi.fn(async () => ({ rows: row ? [row] : [] }));
    let t = 0;
    return { setStatus, db, guard: createSessionEndGuard({ setStatus, db, audit: vi.fn(), now: () => (t += 1000), log: { warn() {}, error() {} } }) };
  };

  it('just ended (ended/expired), no open desk session → Logged Out once; the On Break is not stored', async () => {
    const { guard, setStatus, db } = mk({ just_ended: true, has_open: false });
    expect(await guard.onStatusEvent('a1', 'On Break')).toBe(true);
    expect(setStatus).toHaveBeenCalledWith('a1', 'Logged Out');
    expect(db.mock.calls[0][0]).toBe(JUST_ENDED_SQL);
    expect(JUST_ENDED_SQL).toMatch(/end_kind IN \('ended', 'expired', 'revoked'\)/);
    expect(await guard.onStatusEvent('a1', 'On Break')).toBe(false);      // once: a later On Break is real
    expect(setStatus).toHaveBeenCalledTimes(1);
  });

  it('other agents, other statuses, an open desk session, or a database error → untouched', async () => {
    for (const row of [{ just_ended: false, has_open: false }, { just_ended: true, has_open: true }, null]) {
      const { guard, setStatus } = mk(row);
      expect(await guard.onStatusEvent('a1', 'On Break')).toBe(false);
      expect(setStatus).not.toHaveBeenCalled();
    }
    const { guard } = mk({ just_ended: true, has_open: false });
    expect(await guard.onStatusEvent('a1', 'Available')).toBe(false);
    const err = createSessionEndGuard({ setStatus: vi.fn(), db: async () => { throw new Error('x'); }, log: { error() {} } });
    expect(await err.onStatusEvent('a1', 'On Break')).toBe(false);
  });

  it('a failed correction (-ERR) lets the reported status be stored', async () => {
    const { guard } = mk({ just_ended: true, has_open: false }, vi.fn(async () => '-ERR agent not found'));
    expect(await guard.onStatusEvent('a1', 'On Break')).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('configuration and helpers', () => {
  it('session limits: defaults, JWT_TTL fallback for the staff maximum, invalid values → defaults with a warning', () => {
    const warn = vi.fn();
    expect(sessionConfigFrom({}, warn)).toEqual({ staffMaxHours: 8, agentMaxHours: 12, idleMinutes: 30, historyDays: 90 });
    expect(sessionConfigFrom({ JWT_TTL: '4h' }, warn).staffMaxHours).toBe(4);
    expect(sessionConfigFrom({ JWT_TTL: '4h', SESSION_MAX_HOURS: '6' }, warn).staffMaxHours).toBe(6);
    expect(sessionConfigFrom({ SESSION_MAX_HOURS: 'abc', AGENT_SESSION_MAX_HOURS: '-1', SESSION_IDLE_MINUTES: '0', SESSION_HISTORY_DAYS: '99999' }, warn))
      .toEqual({ staffMaxHours: 8, agentMaxHours: 12, idleMinutes: 30, historyDays: 90 });
    expect(warn).toHaveBeenCalledTimes(4);
    expect(sessionConfigFrom({ SESSION_IDLE_MINUTES: '2', AGENT_SESSION_MAX_HOURS: '0.1' }, warn)).toMatchObject({ idleMinutes: 2, agentMaxHours: 0.1 });
    expect([ttlToHours('480m'), ttlToHours('3600'), ttlToHours('x')]).toEqual([8, 1, null]);
  });

  it('approximate device from the User-Agent (in-house, labels only)', () => {
    const p = sessions.parseUserAgent;
    expect(p('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_2) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15'))
      .toEqual({ browser: 'Safari', os: 'macOS', device: 'Desktop' });
    expect(p('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 Edg/120.0'))
      .toEqual({ browser: 'Edge', os: 'Windows', device: 'Desktop' });
    expect(p('Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1'))
      .toEqual({ browser: 'Safari', os: 'iOS', device: 'Mobile' });
    expect(p('Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0')).toEqual({ browser: 'Firefox', os: 'Linux', device: 'Desktop' });
    expect(p('Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'))
      .toEqual({ browser: 'Chrome', os: 'Android', device: 'Tablet' });
    expect(p(undefined)).toEqual({ browser: null, os: null, device: null });
  });

  it('client IP for the INET column: valid addresses only (never fails a sign-in)', () => {
    expect(sessions.cleanIp('10.0.0.1')).toBe('10.0.0.1');
    expect(sessions.cleanIp('::ffff:10.0.0.1')).toBe('::ffff:10.0.0.1');
    expect(sessions.cleanIp('nginx')).toBeNull();
    expect(sessions.cleanIp(undefined)).toBeNull();
  });

  it('the CORS layer exposes X-Session-Expires-At to the browsers', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(path.resolve(import.meta.dirname, '../../../server.js'), 'utf8');
    expect(src).toMatch(/exposedHeaders: \['X-Session-Expires-At'\]/);
    expect(src).toMatch(/startSessionJobs\(\)/);
    expect(src).toMatch(/checkSession: \(sid, agentId\) => isAgentSessionOpen\(sid, agentId\)/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('fix round: §8 Renew (in-place sign-in sends its current token)', () => {
  const bcryptOk = async () => { const b = (await import('bcryptjs')).default; vi.spyOn(b, 'compare').mockResolvedValue(true); };
  const staffRow = { id: 1, username: 'boss', password_hash: 'h', role: 'admin', permissions: [] };

  it('portal: valid token of the same person + open session → old row renewed in the SAME transaction, SESSION_RENEWED, sockets re-authenticate (no disconnect)', async () => {
    await bcryptOk();
    h.query = (sql) => (/FROM users WHERE username/.test(sql) ? { rows: [staffRow] } : null);
    let renewSql;
    h.tx = (sql, p) => { if (/end_kind = 'renewed'/.test(sql)) { renewSql = { sql, p }; return { rows: [{ sid: SID }] }; } return null; };
    const io = fakeIo();
    const old = io.add({ sid: SID, userId: 1 }); const other = io.add({ sid: SID_C, userId: 1 });
    const r = res();
    const oldTok = jwt.sign({ id: 1, username: 'boss', role: 'admin', sid: SID }, SECRET);
    await authCtl.login({ body: { username: 'boss', password: 'pw' }, ip: '10.0.0.1', headers: { authorization: `Bearer ${oldTok}` } }, r);
    expect(r.statusCode).toBe(200);
    expect(r.body.session.renewed).toBe(true);
    expect(r.body.session.sid).not.toBe(SID);
    expect(renewSql.p.slice(0, 2)).toEqual([SID, 1]);
    expect(renewSql.sql).toMatch(/user_id = \$2 AND ended_at IS NULL AND expires_at > now\(\)/);
    const i = (re) => h.log.findIndex((s) => re.test(s));
    expect(i(/INSERT INTO login_sessions/)).toBeLessThan(i(/end_kind = 'renewed'/));
    expect(i(/end_kind = 'renewed'/)).toBeLessThan(i(/^COMMIT$/));
    expect(writeAuditStrict.mock.calls.map(([, e]) => e.action)).toEqual(['SIGN_IN', 'SESSION_RENEWED']);
    expect(writeAuditStrict.mock.calls[1][1].newValue).toEqual({ old_sid: SID, sid: r.body.session.sid });
    expect(old.sent).toEqual([{ ev: 'client:revoked', p: { reason: 'renewed', code: 'session_renewed' } }]);
    expect(old.disconnected).toBe(false);
    expect(other.sent).toEqual([]);
    expect(h.log.join('\n')).not.toMatch(/agent_state_log|Logged Out/);                // no D-S4
  });

  it('foreign, forged, expired or sid-less old token → ignored: a normal sign-in, nothing renewed', async () => {
    await bcryptOk();
    h.query = (sql) => (/FROM users WHERE username/.test(sql) ? { rows: [staffRow] } : null);
    const toks = [
      jwt.sign({ id: 2, username: 'sam', role: 'supervisor', sid: SID }, SECRET),            // another person
      jwt.sign({ agentId: 'a1', role: 'agent', sid: SID }, SECRET),                          // an agent token
      jwt.sign({ id: 1, role: 'admin', sid: SID }, 'other-secret'),                          // forged
      jwt.sign({ id: 1, role: 'admin', sid: SID, exp: NOW - 10 }, SECRET),                   // expired
      jwt.sign({ id: 1, role: 'admin' }, SECRET),                                            // no sid
    ];
    for (const t of toks) {
      h.log = [];
      const r = res();
      await authCtl.login({ body: { username: 'boss', password: 'pw' }, headers: { authorization: `Bearer ${t}` } }, r);
      expect(r.statusCode).toBe(200);
      expect(r.body.session.renewed).toBe(false);
      expect(h.log.join('\n')).not.toMatch(/renewed/);
    }
  });

  it('old session already ended → the renew UPDATE matches nothing → normal sign-in (no SESSION_RENEWED)', async () => {
    await bcryptOk();
    h.query = (sql) => (/FROM users WHERE username/.test(sql) ? { rows: [staffRow] } : null);
    h.tx = (sql) => (/end_kind = 'renewed'/.test(sql) ? { rows: [] } : null);
    const r = res();
    await authCtl.login({ body: { username: 'boss', password: 'pw' }, headers: { authorization: `Bearer ${jwt.sign({ id: 1, role: 'admin', sid: SID }, SECRET)}` } }, r);
    expect(r.body.session.renewed).toBe(false);
    expect(writeAuditStrict.mock.calls.map(([, e]) => e.action)).toEqual(['SIGN_IN']);
  });

  it('desk: the phone and its unused tickets move to the new sid; Live Agents period not restarted; no Logged Out', async () => {
    await bcryptOk();
    h.query = (sql) => (/FROM agents WHERE LOWER\(agent_id\)/.test(sql)
      ? { rows: [{ id: 7, agent_id: 'a1', full_name: 'Ann', pin_hash: 'h', active: true, agent_type: 'internal' }] } : null);
    h.tx = (sql) => (/end_kind = 'renewed'/.test(sql) ? { rows: [{ sid: SID_B }] } : null);
    h.relay = { moveSession: vi.fn(() => 1) };
    const ts = getTicketStore(30_000);
    const t = ts.issue({ agentId: 'a1', extension: '1001', sid: SID_B }).ticket;
    const r = res();
    await desk.agentLogin({ body: { agent_id: 'a1', pin: '1234' }, headers: { authorization: `Bearer ${jwt.sign({ agentId: 'a1', role: 'agent', sid: SID_B }, SECRET)}` } }, r);
    const newSid = r.body.session.sid;
    expect(r.body.session.renewed).toBe(true);
    expect(h.relay.moveSession).toHaveBeenCalledWith(SID_B, newSid);
    expect(ts.consume(t)).toMatchObject({ sid: newSid });
    expect(h.log.join('\n')).not.toMatch(/INSERT INTO agent_sessions/);                 // startLoginSession skipped
    expect(cc.agentSetStatus).not.toHaveBeenCalled();
    // another agent's token is ignored
    h.log = []; h.relay.moveSession.mockClear();
    const r2 = res();
    await desk.agentLogin({ body: { agent_id: 'a1', pin: '1234' }, headers: { authorization: `Bearer ${jwt.sign({ agentId: 'b2', role: 'agent', sid: SID_B }, SECRET)}` } }, r2);
    expect(r2.body.session.renewed).toBe(false);
    expect(h.relay.moveSession).not.toHaveBeenCalled();
    expect(h.log.join('\n')).toMatch(/INSERT INTO agent_sessions/);                     // a real new desk sign-in
  });

  it('a renewed old token is refused like an old token (no_session)', async () => {
    store.sessions[SID] = { owner: 'u1', state: 'ended', endKind: 'renewed' };
    const { r } = await run(auth.requireAuth, bearer({ id: 1, role: 'admin', sid: SID }));
    expect(r.body.reason).toBe('no_session');
  });
});

describe('fix round: §8 expiry / idle found on a request ends the row at once', () => {
  const flush = () => new Promise((r) => setTimeout(r, 30));

  it('portal: 401 expired, then the row is ended through the service (idempotent UPDATE, socket closed, SESSION_EXPIRED)', async () => {
    store.sessions[SID] = { owner: 'u1', state: 'expired' };
    let endSql;
    h.tx = (sql, p) => { if (/UPDATE login_sessions SET ended_at/.test(sql)) { endSql = { sql, p }; return { rows: [{ sid: SID }] }; } return null; };
    const io = fakeIo();
    const s = io.add({ sid: SID, userId: 1 });
    const { r } = await run(auth.requireAuth, bearer({ id: 1, role: 'admin', sid: SID }));
    expect(r.statusCode).toBe(401);
    expect(r.body.reason).toBe('expired');
    await flush();
    expect(endSql.sql).toMatch(/ended_at IS NULL AND expires_at <= now\(\) AND sid = ANY/);   // B3: re-checked in the UPDATE
    expect(endSql.p[1]).toBe('expired');
    expect(s.disconnected).toBe(true);
    expect(audits()).toContainEqual(expect.objectContaining({ action: 'SESSION_EXPIRED', newValue: { sid: SID, reason: 'expired' } }));
  });

  it('desk: expired last session → D-S4 Logged Out and the phone of that sid closed', async () => {
    store.sessions[SID_B] = { owner: 'aa1', state: 'expired' };
    const t = sessionTx({ open: [SID_B] });
    h.presence = { sessionEnded: vi.fn(() => 'closed') };
    const { r } = await run(auth.requireAgentAuth, bearer({ agentId: 'a1', role: 'agent', sid: SID_B }));
    expect(r.body.reason).toBe('expired');
    await flush();
    expect(t.writes).toContain('agents Logged Out');
    expect(cc.agentSetStatus).toHaveBeenCalledWith('a1', 'Logged Out');
    expect(h.presence.sessionEnded).toHaveBeenCalledWith('a1', SID_B, { lastSession: true });
  });

  it('a row that is already ended is not ended again; a database error is logged, the 401 stands', async () => {
    store.sessions[SID] = { owner: 'u1', state: 'ended', endKind: 'expired' };
    await run(auth.requireAuth, bearer({ id: 1, role: 'admin', sid: SID }));
    await flush();
    expect(h.log.some((s) => /UPDATE login_sessions SET ended_at/.test(s))).toBe(false);   // only lapsed (still open) rows
    store.sessions[SID] = { owner: 'u1', state: 'idle' };
    h.tx = () => { throw new Error('db down'); };
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { r } = await run(auth.requireAuth, bearer({ id: 1, role: 'admin', sid: SID }));
    expect(r.body.reason).toBe('idle');
    await flush();
    expect(err.mock.calls.some(([m]) => /could not end a lapsed session/.test(m))).toBe(true);
    err.mockRestore();
  });
});

describe('fix round: desk logout decides "last session + call" inside the locked transaction', () => {
  beforeEach(() => { h.presence = { sessionEnded: vi.fn(() => 'closed') }; });

  it('the call check runs after the agent row and session rows are locked; refused → nothing ended', async () => {
    const t = sessionTx({ open: [SID], callUp: true });
    const r = res();
    await desk.agentLogout({ agentId: 'a1', sessionId: SID, headers: {} }, r);
    expect(r.statusCode).toBe(409);
    const i = (re) => h.log.findIndex((s) => re.test(s));
    expect(i(/SELECT sid FROM login_sessions WHERE agent_pk[\s\S]*FOR UPDATE/)).toBeLessThan(i(/ringing_or_queue_call/));
    expect(i(/ringing_or_queue_call/)).toBeLessThan(i(/^COMMIT$/));
    expect(t.writes).toEqual([]);
    expect(h.log.some((s) => /count\(\*\)::int AS n FROM login_sessions/.test(s))).toBe(false);   // no pre-read outside
  });

  it('another desk still open → no call check at all; this row ends', async () => {
    const t = sessionTx({ open: [SID, SID_B] });
    const r = res();
    await desk.agentLogout({ agentId: 'a1', sessionId: SID, headers: {} }, r);
    expect(r.body).toEqual({ ok: true, loggedOut: false, otherSessions: true });
    expect(h.log.some((s) => /ringing_or_queue_call/.test(s))).toBe(false);
    expect(t.writes[0].sids).toEqual([SID]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('fix round 2', () => {
  const flush = () => new Promise((r) => setTimeout(r, 30));
  const past = () => Math.floor(Date.now() / 1000) - 30;

  it('B2: a token whose real exp has passed, with a sid → 401 reason expired and the row is ended (portal)', async () => {
    let endSql;
    h.tx = (sql, p) => { if (/UPDATE login_sessions SET ended_at/.test(sql)) { endSql = { sql, p }; return { rows: [{ sid: SID }] }; } return null; };
    const { r, next } = await run(auth.requireAuth, bearer({ id: 1, role: 'admin', sid: SID, iat: past() - 60, exp: past() }));
    expect(next).not.toHaveBeenCalled();
    expect(r.statusCode).toBe(401);
    expect(r.body).toMatchObject({ code: 'session_revoked', reason: 'expired' });
    expect(h.log).not.toContain(principal.STAFF_SQL);                 // decided from the token, no person read
    await flush();
    expect(endSql.sql).toMatch(/user_id = \$1 AND kind = 'staff' AND ended_at IS NULL AND expires_at <= now\(\) AND sid = ANY/);
    expect(endSql.p[1]).toBe('expired');
    expect(audits()).toContainEqual(expect.objectContaining({ action: 'SESSION_EXPIRED', newValue: { sid: SID, reason: 'expired' } }));
  });

  it('B2: desk — expired token with a sid → 401 expired, D-S4 for the last session; forged / sid-less stay session_expired', async () => {
    const t = sessionTx({ open: [SID_B] });
    h.presence = { sessionEnded: vi.fn(() => 'closed') };
    const { r } = await run(auth.requireAgentAuth, bearer({ agentId: 'a1', role: 'agent', sid: SID_B, iat: past() - 60, exp: past() }));
    expect(r.statusCode).toBe(401);
    expect(r.body.reason).toBe('expired');
    await flush();
    expect(t.writes[0]).toMatchObject({ endKind: 'expired', sids: [SID_B] });
    expect(t.writes).toContain('agents Logged Out');
    const noSid = await run(auth.requireAgentAuth, bearer({ agentId: 'a1', role: 'agent', exp: past() }));
    expect(noSid.r.body).toEqual(auth.SESSION_EXPIRED);
    const forged = jwt.sign({ agentId: 'a1', role: 'agent', sid: SID_B, exp: past() }, 'other-secret');
    const f = await run(auth.requireAgentAuth, { headers: { authorization: `Bearer ${forged}` } });
    expect(f.r.body).toEqual(auth.SESSION_EXPIRED);
    const hs512 = await run(auth.requireAgentAuth, bearer({ agentId: 'a1', role: 'agent', sid: SID_B, exp: past() }, { alg: 'HS512' }));
    expect(hs512.r.body).toEqual(auth.SESSION_EXPIRED);
  });

  it('B3: idle candidate selected, then the agent goes Available → nothing ended, no Logged Out', async () => {
    const db = vi.fn(async (sql) => (/SELECT l\.sid, a\.agent_id/.test(sql) ? { rows: [{ sid: SID, agent_id: 'a1', kind: 'idle' }] } : { rows: [] }));
    const t = sessionTx({ open: [SID], agentStatus: 'Available' });   // the locked row says Available now
    const out = await sessions.runSessionJob({ db, hasLiveCall: () => false });
    expect(out.idle).toBe(0);
    expect(t.writes).toEqual([]);
    expect(cc.agentSetStatus).not.toHaveBeenCalled();
    const upd = h.log.find((s) => /^\s*UPDATE login_sessions SET ended_at/.test(s));
    expect(upd).toMatch(/last_active_at <= now\(\) - make_interval/);
    expect(upd).toMatch(/a\.status = 'Logged Out'/);
    expect(upd).toMatch(/COALESCE\(a\.state, ''\) <> ALL/);
  });

  it('B3: a call on the browser phone that starts after the candidate SELECT is seen after the lock → not ended', async () => {
    const db = vi.fn(async (sql) => (/SELECT l\.sid, a\.agent_id/.test(sql) ? { rows: [{ sid: SID, agent_id: 'a1', kind: 'idle' }] } : { rows: [] }));
    const t = sessionTx({ open: [SID], agentStatus: 'Logged Out' });
    const hasLiveCall = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const out = await sessions.runSessionJob({ db, hasLiveCall });
    expect(out.idle).toBe(0);
    expect(t.writes).toEqual([]);
    expect(hasLiveCall).toHaveBeenCalledTimes(2);
  });

  it('B4: the touch re-checks ended_at on the row it updates', () => {
    for (const sql of [principal.STAFF_SQL, principal.AGENT_SQL]) {
      expect(sql).toMatch(/UPDATE login_sessions l SET last_active_at = now\(\)[\s\S]*l\.ended_at IS NULL[\s\S]*RETURNING l\.sid/);
    }
  });

  it('B5: after commit — sockets first, then FreeSWITCH Logged Out, then the phone', async () => {
    sessionTx({ open: [SID] });
    const io = fakeIo();
    const s = io.add({ sid: SID, agentId: 'a1' });
    s.emit = (ev) => { h.log.push(`SOCKET ${ev}`); };
    h.presence = { sessionEnded: vi.fn(() => { h.log.push('PHONE'); return 'closed'; }) };
    await sessions.endAgentSessions('a1', { sids: [SID] }, { endKind: 'ended', endedBy: 'Sam' });
    const order = h.log.filter((x) => /^(SOCKET|ESL|PHONE)/.test(x));
    expect(order).toEqual(['SOCKET client:revoked', 'ESL Logged Out', 'PHONE']);
  });

  it('B5: FreeSWITCH never answers → gives up after COMMAND_TIMEOUT_MS, audited as failed, the phone still closes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      sessionTx({ open: [SID] });
      h.presence = { sessionEnded: vi.fn(() => 'closed') };
      cc.agentSetStatus.mockImplementationOnce(() => new Promise(() => {}));
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      let done = false;
      const p = sessions.endAgentSessions('a1', { sids: [SID] }, { endKind: 'ended' }).then((o) => { done = true; return o; });
      await vi.advanceTimersByTimeAsync(4900);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      const out = await p;
      err.mockRestore();
      expect(out.loggedOut).toBe(true);
      expect(audits()).toContainEqual(expect.objectContaining({ action: 'AGENT_LOGGED_OUT',
        newValue: expect.objectContaining({ result: 'failed', error: expect.stringMatching(/no answer from FreeSWITCH within 5000 ms/) }) }));
      expect(h.presence.sessionEnded).toHaveBeenCalledWith('a1', SID, { lastSession: true });
    } finally { vi.useRealTimers(); }
  });

  it('B8: portal sign-out with the database down → 503 auth_unavailable, no SIGN_OUT', async () => {
    h.tx = () => { throw new Error('db down'); };
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = res();
    await authCtl.logout({ user: { id: 1, username: 'boss', role: 'admin', sid: SID }, headers: {}, ip: '10.0.0.1' }, r);
    err.mockRestore();
    expect(r.statusCode).toBe(503);
    expect(r.body).toEqual(auth.AUTH_UNAVAILABLE);
    expect(audits().some((a) => a.action === 'SIGN_OUT')).toBe(false);
  });

  it('B8: own password reset — ending the other sessions fails → logged, the new token is still returned', async () => {
    h.query = (sql) => (/^UPDATE users SET password_hash/.test(sql) ? { rows: [{ id: 1, username: 'boss', role: 'admin', permissions: [] }] } : null);
    h.tx = (sql) => { if (/UPDATE login_sessions SET ended_at/.test(sql)) throw new Error('db down'); return null; };
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = res();
    await users.resetPassword({ params: { id: '1' }, body: { password: 'a-long-password' }, headers: {},
      user: { id: 1, username: 'boss', role: 'admin', sid: SID, exp: NOW + 5000 } }, r);
    expect(r.statusCode).toBe(200);
    expect(jwt.verify(r.body.token, SECRET).sid).toBe(SID);
    expect(err.mock.calls.some(([m]) => /not ended after the password reset/.test(m))).toBe(true);
    err.mockRestore();
  });

  it('B9: the own sign-out call check runs on the transaction client (savepoint), never on a second pool connection', async () => {
    const t = sessionTx({ open: [SID], callUp: true });
    const r = res();
    await desk.agentLogout({ agentId: 'a1', sessionId: SID, headers: {} }, r);
    expect(r.statusCode).toBe(409);
    expect(query.mock.calls.some(([sql]) => /ringing_or_queue_call/.test(sql))).toBe(false);
    const i = (re) => h.log.findIndex((s) => re.test(s));
    expect(i(/^SAVEPOINT call_check$/)).toBeGreaterThan(i(/SELECT sid FROM login_sessions WHERE agent_pk/));
    expect(i(/ringing_or_queue_call/)).toBeGreaterThan(i(/^SAVEPOINT call_check$/));
    expect(t.writes).toEqual([]);
  });

  it('B9: the call check failing inside the transaction rolls back to the savepoint and allows the sign-out', async () => {
    const t = sessionTx({ open: [SID] });
    const inner = h.tx;
    h.tx = (sql, p) => { if (/ringing_or_queue_call/.test(sql)) throw new Error('boom'); return inner(sql, p); };
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = res();
    await desk.agentLogout({ agentId: 'a1', sessionId: SID, headers: {} }, r);
    err.mockRestore();
    expect(r.body).toEqual({ ok: true, loggedOut: true, otherSessions: false });
    expect(h.log).toContain('ROLLBACK TO SAVEPOINT call_check');
    expect(t.writes[0]).toMatchObject({ endKind: 'logout', sids: [SID] });
  });

  it('B11: revoked counts as just ended; a supervisor\'s On Break (noted, or its manual state-log row) is never corrected', async () => {
    const { noteStaffStatus } = await import('../../../services/sessionEndGuard.js');
    const setStatus = vi.fn(async () => '+OK');
    const db = vi.fn(async () => ({ rows: [{ just_ended: true, has_open: false, staff_break: false }] }));
    const g = createSessionEndGuard({ setStatus, db, audit: vi.fn(), log: { warn() {}, error() {} } });
    g._reset();
    noteStaffStatus('a1');
    expect(await g.onStatusEvent('a1', 'On Break')).toBe(false);
    expect(db).not.toHaveBeenCalled();
    const db2 = vi.fn(async () => ({ rows: [{ just_ended: true, has_open: false, staff_break: true }] }));
    const g2 = createSessionEndGuard({ setStatus, db: db2, audit: vi.fn(), log: { warn() {}, error() {} }, staff: new Map() });
    expect(await g2.onStatusEvent('a2', 'On Break')).toBe(false);
    expect(setStatus).not.toHaveBeenCalled();
    expect(JUST_ENDED_SQL).toMatch(/g\.status = 'On Break' AND g\.reason = 'manual'/);
    g._reset();
  });

  it('B11: the corrected map is pruned after the window (it does not grow with every agent)', async () => {
    let t = 0;
    const db = vi.fn(async () => ({ rows: [{ just_ended: true, has_open: false, staff_break: false }] }));
    const g = createSessionEndGuard({ setStatus: vi.fn(async () => '+OK'), db, audit: vi.fn(), now: () => t,
      log: { warn() {}, error() {} }, staff: new Map(), windowMs: 60_000 });
    for (const id of ['x1', 'x2', 'x3']) expect(await g.onStatusEvent(id, 'On Break')).toBe(true);
    expect(g._size()).toBe(3);
    t = 10 * 60_000;
    await g.onStatusEvent('x4', 'Available');                // not On Break: nothing to prune yet
    expect(await g.onStatusEvent('x4', 'On Break')).toBe(true);
    expect(g._size()).toBe(1);
  });

  it('QA: desk sign-in — the session row cannot be written → 503, no token', async () => {
    const bcrypt = (await import('bcryptjs')).default;
    vi.spyOn(bcrypt, 'compare').mockResolvedValue(true);
    h.query = (sql) => (/FROM agents WHERE LOWER\(agent_id\)/.test(sql)
      ? { rows: [{ id: 7, agent_id: 'a1', full_name: 'Ann', pin_hash: 'h', active: true, agent_type: 'internal' }] } : null);
    h.tx = (sql) => { if (/INSERT INTO login_sessions/.test(sql)) throw new Error('disk full'); return null; };
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = res();
    await desk.agentLogin({ body: { agent_id: 'a1', pin: '1234' }, ip: '10.0.0.5', headers: {} }, r);
    err.mockRestore();
    expect(r.statusCode).toBe(503);
    expect(r.body.token).toBeUndefined();
    expect(h.log).toContain('ROLLBACK');
  });

  it('QA: server.js starts the session jobs when it listens and stops them on shutdown', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../../../server.js', import.meta.url), 'utf8');
    expect(src).toMatch(/import \{[^}]*\bstartSessionJobs\b[^}]*\bstopSessionJobs\b[^}]*\} from '\.\/services\/loginSessionService\.js'/);
    const listen = src.indexOf('.listen(');
    expect(listen).toBeGreaterThan(-1);
    expect(src.indexOf('startSessionJobs()', listen)).toBeGreaterThan(listen);
    expect(src).toMatch(/stopSessionJobs\(\)/);
  });
});

describe('fix round 3', () => {
  it('an \'expired\' end only ends rows past their maximum (staff and desk, also without the lapse option)', async () => {
    const seen = [];
    h.tx = (sql, p) => { if (/UPDATE login_sessions SET ended_at/.test(sql)) { seen.push(sql); return { rows: [] }; } return null; };
    await sessions.endStaffSessions(1, { all: true }, { endKind: 'expired' });
    const t = sessionTx({ open: [SID] });
    const inner = h.tx;
    h.tx = (sql, p) => { if (/UPDATE login_sessions SET ended_at/.test(sql)) seen.push(sql); return inner(sql, p); };
    await sessions.endAgentSessions('a1', { sids: [SID] }, { endKind: 'expired' });
    await sessions.endAgentSessions('a1', { sids: [SID] }, { endKind: 'revoked' }, { logout: 'none' });
    expect(seen).toHaveLength(3);
    expect(seen[0]).toMatch(/ended_at IS NULL AND expires_at <= now\(\)/);
    expect(seen[1]).toMatch(/ended_at IS NULL AND expires_at <= now\(\)/);
    expect(seen[2]).not.toMatch(/expires_at <= now\(\)/);
    void t;
  });
});
