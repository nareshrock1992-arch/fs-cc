/**
 * 0d PR 2a session APIs on a real PostgreSQL (FSCC_REAL_DB=1, DISPOSABLE *_test_* database only —
 * scripts/test-all.sh suite "cc-db"). Calls the controller with plain req/res objects.
 * Covers the scope rules (§2.8), same 404 for foreign and unknown sids (§2a.17), 409 after the
 * scope check, own session refused, end one / end all for a person, own "sign out other devices"
 * (portal + desk, current one kept, desk status untouched), the 60 / 5 min limit and no tokens.
 * FreeSWITCH is not connected here: a D-S4 Logged Out command fails and is audited as failed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const REAL = process.env.FSCC_REAL_DB === '1';
const d = REAL ? describe : describe.skip;

d('0d PR 2a session APIs on a real database', () => {
  let pool; let S; let C;
  const q = async (sql, p) => (await pool.query(sql, p)).rows;
  const ua = { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36' }, ip: '10.1.2.3' };
  const id = {};
  const people = {};
  const res = () => {
    const r = { code: 200, body: null, headers: {} };
    r.status = (c) => { r.code = c; return r; };
    r.json = (b) => { r.body = b; return r; };
    r.set = (k, v) => { r.headers[k] = v; return r; };
    return r;
  };
  const staffReq = (who, sid, extra = {}) => ({ ...ua, user: { ...people[who], sid }, query: {}, params: {}, body: {}, ...extra });
  const call = async (fn, req) => { const r = res(); await fn(req, r); return r; };
  const open = async (sid) => (await q(`SELECT ended_at IS NULL AS open, end_kind FROM login_sessions WHERE sid = $1`, [sid]))[0];

  beforeAll(async () => {
    expect(process.env.DB_NAME).toMatch(/_test_/);
    ({ pool } = await import('../../../db/pool.js'));
    const { runMigrations } = await import('../../../db/migrationRunner.js');
    await runMigrations();
    S = await import('../../../services/loginSessionService.js');
    C = await import('../../../controllers/sessionsController.js');
    await q(`DELETE FROM users WHERE username LIKE 'zz2a_%'`);
    await q(`DELETE FROM agents WHERE agent_id LIKE 'zz2a_%'`);
    const mk = async (name, role, perms = []) => {
      const u = (await q(`INSERT INTO users (username, password_hash, role, permissions) VALUES ($1, 'x', $2, $3::text[]) RETURNING id`,
        [name, role, perms]))[0];
      people[name] = { id: u.id, username: name, role, permissions: perms };
    };
    await mk('zz2a_admin', 'admin');
    await mk('zz2a_admin2', 'admin');
    await mk('zz2a_cas', 'supervisor', ['change_agent_state']);
    await mk('zz2a_sup', 'supervisor');
    await q(`INSERT INTO agents (agent_id, full_name, avaya_extension, contact, status) VALUES ('zz2a_ag', 'Zed Two', '9302', 'user/9302', 'Available')`);
  });
  afterAll(async () => {
    await q(`DELETE FROM users WHERE username LIKE 'zz2a_%'`).catch(() => {});
    await q(`DELETE FROM agents WHERE agent_id LIKE 'zz2a_%'`).catch(() => {});
    await q(`DELETE FROM agent_state_log WHERE agent_id LIKE 'zz2a_%'`).catch(() => {});
    await q(`DELETE FROM agent_sessions WHERE agent_id LIKE 'zz2a_%'`).catch(() => {});
    await pool?.end();
  });
  beforeEach(async () => {
    C._resetEndLimit();
    await q(`UPDATE agents SET status = 'Available' WHERE agent_id = 'zz2a_ag'`);
    await q(`DELETE FROM login_sessions WHERE user_id IN (SELECT id FROM users WHERE username LIKE 'zz2a_%')
                OR agent_pk IN (SELECT id FROM agents WHERE agent_id LIKE 'zz2a_%')`);
    for (const n of Object.keys(people)) id[n] = (await S.createStaffSession(people[n], ua)).sid;
    id.ag1 = (await S.createAgentSession({ agent_id: 'zz2a_ag', id: (await q(`SELECT id FROM agents WHERE agent_id='zz2a_ag'`))[0].id }, ua)).sid;
    id.ag2 = (await S.createAgentSession({ agent_id: 'zz2a_ag', id: (await q(`SELECT id FROM agents WHERE agent_id='zz2a_ag'`))[0].id }, ua)).sid;
  });

  const mine = (body) => (body.sessions || []).filter((s) => String(s.person.name).startsWith('zz2a_') || s.person.id === 'zz2a_ag');

  it('scope: admin sees all; change_agent_state sees desks + own; plain supervisor only own; no tokens', async () => {
    const a = await call(C.listSessions, staffReq('zz2a_admin', id.zz2a_admin));
    expect(mine(a.body).length).toBe(6);
    expect(mine(a.body).find((s) => s.sid === id.zz2a_admin).current).toBe(true);
    expect(JSON.stringify(a.body)).not.toMatch(/token|password|pin_hash/i);
    const c = await call(C.listSessions, staffReq('zz2a_cas', id.zz2a_cas));
    expect(mine(c.body).map((s) => s.person.kind).sort()).toEqual(['agent', 'agent', 'staff']);
    expect(mine(c.body).filter((s) => s.kind === 'staff').every((s) => s.person.name === 'zz2a_cas')).toBe(true);
    const s = await call(C.listSessions, staffReq('zz2a_sup', id.zz2a_sup));
    expect(s.body.sessions.map((x) => x.person.name)).toEqual(['zz2a_sup']);
    const k = await call(C.listSessions, staffReq('zz2a_admin', id.zz2a_admin, { query: { kind: 'agent', person: 'zed' } }));
    expect(k.body.sessions.map((x) => x.sid).sort()).toEqual([id.ag1, id.ag2].sort());
  });

  it('foreign and unknown sid = the same 404 (before any 409); not a UUID = 404', async () => {
    const foreign = await call(C.getSession, staffReq('zz2a_sup', id.zz2a_sup, { params: { sid: id.zz2a_admin } }));
    const unknown = await call(C.getSession, staffReq('zz2a_sup', id.zz2a_sup, { params: { sid: '00000000-0000-4000-8000-000000000000' } }));
    const junk = await call(C.endSession, staffReq('zz2a_sup', id.zz2a_sup, { params: { sid: "x' OR 1=1" } }));
    expect([foreign.code, unknown.code, junk.code]).toEqual([404, 404, 404]);
    expect(foreign.body).toEqual(unknown.body);
    await S.endStaffSessions(people.zz2a_admin.id, { sids: [id.zz2a_admin] }, { endKind: 'logout', endedBy: 'zz2a_admin' });
    const endedForeign = await call(C.endSession, staffReq('zz2a_cas', id.zz2a_cas, { params: { sid: id.zz2a_admin } }));
    expect(endedForeign.code).toBe(404);   // ended but out of scope: still 404, never 409
    const endedOwn = await call(C.endSession, staffReq('zz2a_admin2', id.zz2a_admin2, { params: { sid: id.zz2a_admin } }));
    expect(endedOwn.code).toBe(409);
  });

  it('end one: staff by admin → ended with who + reason; own current session refused; desk by change_agent_state', async () => {
    const own = await call(C.endSession, staffReq('zz2a_admin', id.zz2a_admin, { params: { sid: id.zz2a_admin } }));
    expect(own.code).toBe(400);
    const r = await call(C.endSession, staffReq('zz2a_admin', id.zz2a_admin, { params: { sid: id.zz2a_sup }, body: { reason: 'lost laptop' } }));
    expect(r.code).toBe(200);
    const row = (await q(`SELECT end_kind, ended_by, end_reason, host(ended_by_ip) ip FROM login_sessions WHERE sid = $1`, [id.zz2a_sup]))[0];
    expect(row).toMatchObject({ end_kind: 'ended', ended_by: 'zz2a_admin', end_reason: 'lost laptop', ip: '10.1.2.3' });
    const d1 = await call(C.endSession, staffReq('zz2a_cas', id.zz2a_cas, { params: { sid: id.ag1 } }));
    expect(d1.body).toMatchObject({ ok: true, ended: 1, loggedOut: false });    // the other desk is still open
    expect((await q(`SELECT status FROM agents WHERE agent_id = 'zz2a_ag'`))[0].status).toBe('Available');
    const supDesk = await call(C.endSession, staffReq('zz2a_sup', id.zz2a_sup, { params: { sid: id.ag2 } }));
    expect(supDesk.code).toBe(404);
  });

  it('end all for a person: agent → every desk, Logged Out once; staff only by admin; own "all" keeps this session', async () => {
    const ag = await call(C.endPersonSessions, staffReq('zz2a_cas', id.zz2a_cas, { params: { kind: 'agent', id: 'zz2a_ag' } }));
    expect(ag.body).toMatchObject({ ok: true, ended: 2, loggedOut: true });
    expect((await q(`SELECT status FROM agents WHERE agent_id = 'zz2a_ag'`))[0].status).toBe('Logged Out');
    expect((await q(`SELECT count(*)::int n FROM agent_state_log WHERE agent_id = 'zz2a_ag' AND reason = 'session_ended' AND changed_at > now() - interval '1 minute'`))[0].n).toBe(1);
    const audit = await q(`SELECT new_value FROM audit_log WHERE action = 'SESSIONS_ENDED_ALL' AND entity_id = 'zz2a_ag' ORDER BY id DESC LIMIT 1`);
    expect(audit[0].new_value).toMatchObject({ count: 2, logged_out: true });
    const supStaff = await call(C.endPersonSessions, staffReq('zz2a_cas', id.zz2a_cas, { params: { kind: 'staff', id: String(people.zz2a_admin.id) } }));
    expect(supStaff.code).toBe(404);
    const second = await S.createStaffSession(people.zz2a_admin, ua);
    const self = await call(C.endPersonSessions, staffReq('zz2a_admin', id.zz2a_admin, { params: { kind: 'staff', id: String(people.zz2a_admin.id) } }));
    expect(self.body).toMatchObject({ ok: true, ended: 1 });
    expect((await open(id.zz2a_admin)).open).toBe(true);
    expect((await open(second.sid)).open).toBe(false);
    const none = await call(C.endPersonSessions, staffReq('zz2a_admin', id.zz2a_admin, { params: { kind: 'agent', id: 'zz2a_nobody' } }));
    expect(none.code).toBe(404);
  });

  it('own devices: portal and desk "sign out other devices" keep the current one; desk status untouched', async () => {
    const second = await S.createStaffSession(people.zz2a_sup, ua);
    const list = await call(C.mySessions, staffReq('zz2a_sup', id.zz2a_sup));
    expect(list.body.sessions.map((s) => s.sid).sort()).toEqual([id.zz2a_sup, second.sid].sort());
    const out = await call(C.myEndOthers, staffReq('zz2a_sup', id.zz2a_sup));
    expect(out.body).toMatchObject({ ok: true, ended: 1 });
    expect(await open(second.sid)).toMatchObject({ open: false, end_kind: 'ended' });
    expect((await open(id.zz2a_sup)).open).toBe(true);

    const deskReq = { ...ua, agentId: 'zz2a_ag', sessionId: id.ag1, body: {} };
    const dl = await call(C.agentSessions, deskReq);
    expect(dl.body.sessions.find((s) => s.sid === id.ag1).current).toBe(true);
    const de = await call(C.agentEndOthers, deskReq);
    expect(de.body).toMatchObject({ ok: true, ended: 1 });
    expect((await open(id.ag2)).open).toBe(false);
    expect((await open(id.ag1)).open).toBe(true);
    expect((await q(`SELECT status FROM agents WHERE agent_id = 'zz2a_ag'`))[0].status).toBe('Available');
  });

  it('end actions limited to 60 per 5 minutes per person (429 + Retry-After)', async () => {
    for (let i = 0; i < 60; i++) await call(C.myEndOthers, staffReq('zz2a_admin2', id.zz2a_admin2));
    const r = await call(C.myEndOthers, staffReq('zz2a_admin2', id.zz2a_admin2));
    expect(r.code).toBe(429);
    expect(Number(r.headers['Retry-After'])).toBeGreaterThan(0);
    const other = await call(C.myEndOthers, staffReq('zz2a_sup', id.zz2a_sup));   // another person is not affected
    expect(other.code).toBe(200);
  });

  it('status: expired row shows expired; ended list; a single end writes SESSION_ENDED with IP and on_call', async () => {
    await q(`UPDATE login_sessions SET expires_at = now() - interval '1 minute' WHERE sid = $1`, [id.zz2a_sup]);
    const a = await call(C.getSession, staffReq('zz2a_admin', id.zz2a_admin, { params: { sid: id.zz2a_sup } }));
    expect(a.body.session.status).toBe('expired');
    const e = await call(C.endSession, staffReq('zz2a_admin', id.zz2a_admin, { params: { sid: id.ag1 }, body: { reason: 'test' } }));
    expect(e.code).toBe(200);
    const ended = await call(C.listSessions, staffReq('zz2a_admin', id.zz2a_admin, { query: { status: 'ended' } }));
    expect(ended.body.sessions.find((s) => s.sid === id.ag1)).toMatchObject({ status: 'ended', endKind: 'ended', endedBy: 'zz2a_admin' });
    const au = await q(`SELECT new_value FROM audit_log WHERE action = 'SESSION_ENDED' AND entity_id = 'zz2a_ag' ORDER BY id DESC LIMIT 1`);
    expect(au[0].new_value).toMatchObject({ count: 1, reason: 'test', ip: '10.1.2.3', on_call: false, app: 'desk' });
  });
});
