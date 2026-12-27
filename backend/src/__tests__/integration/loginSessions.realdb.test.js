/**
 * 0d PR 1 sign-in sessions on a real PostgreSQL (FSCC_REAL_DB=1, DISPOSABLE *_test_* database
 * only, dev socket 5433 — scripts/test-all.sh suite "cc-db"). Skipped in normal unit runs.
 * Covers migration 029 (re-run, constraints, cascade), the real per-request statement (open,
 * other person's sid, idle, agent idle rule, 60 s touch throttle), ending with reasons, the
 * locked "last desk session" step under two parallel ends, the jobs and the delete statements.
 * FreeSWITCH is not connected here: the D-S4 command fails and is audited as failed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REAL = process.env.FSCC_REAL_DB === '1';
const d = REAL ? describe : describe.skip;

d('0d login_sessions on a real database', () => {
  let pool; let S; let P; let users;
  const q = async (sql, p) => (await pool.query(sql, p)).rows;
  const U = 'zz0d_staff';
  const A = 'zz0d_agent';
  let uid; let apk;
  const req = { headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0' }, ip: '10.9.8.7' };

  beforeAll(async () => {
    expect(process.env.DB_NAME).toMatch(/_test_/);
    ({ pool } = await import('../../../db/pool.js'));
    const { runMigrations } = await import('../../../db/migrationRunner.js');
    await runMigrations();
    S = await import('../../../services/loginSessionService.js');
    P = await import('../../../services/principalService.js');
    users = await import('../../../controllers/usersController.js');
    await q(`DELETE FROM users WHERE username LIKE 'zz0d_%'`);
    await q(`DELETE FROM agents WHERE agent_id LIKE 'zz0d_%'`);
    uid = (await q(`INSERT INTO users (username, password_hash, role) VALUES ($1, 'x', 'supervisor') RETURNING id`, [U]))[0].id;
    apk = (await q(`INSERT INTO agents (agent_id, full_name, avaya_extension, contact, status) VALUES ($1, 'Zed', '9301', 'user/9301', 'Available') RETURNING id`, [A]))[0].id;
  });
  afterAll(async () => {
    await q(`DELETE FROM users WHERE username LIKE 'zz0d_%'`).catch(() => {});
    await q(`DELETE FROM agents WHERE agent_id LIKE 'zz0d_%'`).catch(() => {});
    await q(`DELETE FROM agent_state_log WHERE agent_id LIKE 'zz0d_%'`).catch(() => {});
    await pool?.end();
  });

  it('029: applied; running the file twice again is harmless; constraints hold', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const sql = fs.readFileSync(path.resolve(import.meta.dirname, '../../../db/migrations/029_login_sessions.sql'), 'utf8');
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
    await pool.query(sql);
    await pool.query(sql);
    expect((await q(`SELECT 1 FROM schema_migrations WHERE version = '029_login_sessions.sql'`)).length).toBe(1);
    const idx = (await q(`SELECT indexname FROM pg_indexes WHERE tablename = 'login_sessions' ORDER BY 1`)).map((r) => r.indexname);
    expect(idx).toEqual(expect.arrayContaining(['idx_login_sessions_user_open', 'idx_login_sessions_agent_open', 'idx_login_sessions_open_exp', 'idx_login_sessions_ended']));
    const bad = (cols, vals) => pool.query(`INSERT INTO login_sessions (sid, ${cols}, expires_at) VALUES (gen_random_uuid(), ${vals}, now())`);
    await expect(bad('kind, app', `'staff', 'portal'`)).rejects.toMatchObject({ code: '23514' });                       // no person
    await expect(bad('kind, user_id, agent_pk, app', `'staff', ${uid}, ${apk}, 'portal'`)).rejects.toMatchObject({ code: '23514' });   // both
    await expect(bad('kind, agent_pk, app', `'staff', ${apk}, 'desk'`)).rejects.toMatchObject({ code: '23514' });       // kind ≠ person
    await expect(bad('kind, user_id, app, end_kind', `'staff', ${uid}, 'portal', 'logout'`)).rejects.toMatchObject({ code: '23514' });   // end_kind without ended_at
    await expect(bad('kind, user_id, app', `'staff', ${uid}, 'phone'`)).rejects.toMatchObject({ code: '23514' });
  });

  it('sign-in row: device labels, IP; per-request check: open, other person\'s sid, ended with reason and who', async () => {
    const s = await S.createStaffSession({ id: uid, username: U, role: 'supervisor' }, req);
    const [row] = await q(`SELECT kind, app, host(ip) AS ip, browser, os, device, expires_at FROM login_sessions WHERE sid = $1`, [s.sid]);
    expect(row).toMatchObject({ kind: 'staff', app: 'portal', ip: '10.9.8.7', browser: 'Firefox', os: 'Linux', device: 'Desktop' });
    expect(Math.abs(new Date(row.expires_at) - s.expiresAt)).toBeLessThan(1000);
    expect((await q(`SELECT action FROM audit_log WHERE action = 'SIGN_IN' AND new_value->>'sid' = $1`, [s.sid])).length).toBe(1);

    const ok = await P.checkStaff({ id: uid, sid: s.sid, iat: Math.floor(Date.now() / 1000) });
    expect(ok.ok).toBe(true);
    expect(ok.session.expiresAt).toBe(s.expiresAt.toISOString());
    const a = await S.createAgentSession({ id: apk, agent_id: A }, req);
    expect(await P.checkStaff({ id: uid, sid: a.sid })).toEqual({ ok: false, reason: 'no_session' });       // another person's sid
    expect(await P.checkStaff({ id: uid })).toEqual({ ok: false, reason: 'no_session' });

    await S.endStaffSessions(uid, { sids: [s.sid] }, { endKind: 'ended', endedBy: 'Sam Supervisor', endedByIp: '10.0.0.1', endReason: 'test' });
    expect(await P.checkStaff({ id: uid, sid: s.sid })).toEqual({ ok: false, reason: 'ended', endedBy: 'Sam Supervisor' });
    expect(await S.isStaffSessionOpen(s.sid, uid)).toBe(false);
    // idempotent: ending again changes nothing
    expect(await S.endStaffSessions(uid, { sids: [s.sid] }, { endKind: 'logout' })).toEqual([]);
    expect(await P.checkStaff({ id: uid, sid: s.sid })).toMatchObject({ reason: 'ended' });
    await S.endAgentSessions(A, { all: true }, { endKind: 'revoked' }, { logout: 'none' });
  });

  it('touch: at most once per 60 s, only when asked; an idle staff session is refused and never revived', async () => {
    const s = await S.createStaffSession({ id: uid, username: U, role: 'supervisor' }, req);
    const last = async () => (await q(`SELECT extract(epoch FROM now() - last_active_at)::int AS age FROM login_sessions WHERE sid = $1`, [s.sid]))[0].age;
    await q(`UPDATE login_sessions SET last_active_at = now() - interval '30 seconds' WHERE sid = $1`, [s.sid]);
    await P.checkStaff({ id: uid, sid: s.sid }, undefined, { touch: true });
    expect(await last()).toBeGreaterThanOrEqual(29);                      // < 60 s old: not moved
    await q(`UPDATE login_sessions SET last_active_at = now() - interval '90 seconds' WHERE sid = $1`, [s.sid]);
    await P.checkStaff({ id: uid, sid: s.sid }, undefined, { touch: false });
    expect(await last()).toBeGreaterThanOrEqual(89);                      // not asked: not moved
    await P.checkStaff({ id: uid, sid: s.sid }, undefined, { touch: true });
    expect(await last()).toBeLessThanOrEqual(1);                          // moved
    await q(`UPDATE login_sessions SET last_active_at = now() - interval '31 minutes' WHERE sid = $1`, [s.sid]);
    expect(await P.checkStaff({ id: uid, sid: s.sid }, undefined, { touch: true, idleMinutes: 30 })).toEqual({ ok: false, reason: 'idle', lapsed: true });
    expect(await last()).toBeGreaterThanOrEqual(31 * 60 - 1);             // the refused request did not revive it
    await q(`UPDATE login_sessions SET expires_at = now() - interval '1 second' WHERE sid = $1`, [s.sid]);
    expect(await P.checkStaff({ id: uid, sid: s.sid })).toEqual({ ok: false, reason: 'expired', lapsed: true });
    await S.endStaffSessions(uid, { all: true }, { endKind: 'revoked' });
  });

  it('agent idle rule (§2a.8): never while Available or with an open call; idle while Logged Out with no call', async () => {
    const a = await S.createAgentSession({ id: apk, agent_id: A }, req);
    await q(`UPDATE login_sessions SET last_active_at = now() - interval '2 hours' WHERE sid = $1`, [a.sid]);
    await q(`UPDATE agents SET status = 'Available', state = 'Waiting' WHERE id = $1`, [apk]);
    expect((await P.checkAgent({ agentId: A, sid: a.sid })).ok).toBe(true);
    await q(`UPDATE agents SET status = 'Logged Out', state = 'In a queue call' WHERE id = $1`, [apk]);
    expect((await P.checkAgent({ agentId: A, sid: a.sid })).ok).toBe(true);
    await q(`UPDATE agents SET state = 'Waiting' WHERE id = $1`, [apk]);
    await q(`INSERT INTO calls (call_uuid, agent_id, start_time) VALUES ('zz0d-call-1', $1, now() - interval '1 minute')`, [A]);
    expect((await P.checkAgent({ agentId: A, sid: a.sid })).ok).toBe(true);
    await q(`DELETE FROM calls WHERE call_uuid = 'zz0d-call-1'`);
    expect(await P.checkAgent({ agentId: A, sid: a.sid })).toEqual({ ok: false, reason: 'idle', lapsed: true });
    expect((await P.checkAgent({ agentId: A, sid: a.sid }, undefined, { hasLiveCall: () => true })).ok).toBe(true);   // browser call
    expect(await S.isAgentSessionOpen(a.sid, A)).toBe(true);              // not ended yet (the job marks it)
    await S.endAgentSessions(A, { all: true }, { endKind: 'idle' });
    expect(await S.isAgentSessionOpen(a.sid, A)).toBe(false);
  });

  it('two desks ended in parallel: exactly one step to 0 → Logged Out once (state log session_ended, ESL failure audited)', async () => {
    await q(`UPDATE agents SET status = 'Available', state = 'Waiting' WHERE id = $1`, [apk]);
    await q(`DELETE FROM agent_state_log WHERE agent_id = $1`, [A]);
    const x = await S.createAgentSession({ id: apk, agent_id: A }, req);
    const y = await S.createAgentSession({ id: apk, agent_id: A }, req);
    const [r1, r2] = await Promise.all([
      S.endAgentSessions(A, { sids: [x.sid] }, { endKind: 'ended', endedBy: 'Sam' }),
      S.endAgentSessions(A, { sids: [y.sid] }, { endKind: 'ended', endedBy: 'Sam' }),
    ]);
    expect([r1.loggedOut, r2.loggedOut].filter(Boolean)).toHaveLength(1);
    expect([r1.lastSession, r2.lastSession].filter(Boolean)).toHaveLength(1);
    expect((await q(`SELECT status FROM agents WHERE id = $1`, [apk]))[0].status).toBe('Logged Out');
    expect((await q(`SELECT count(*)::int AS n FROM agent_state_log WHERE agent_id = $1 AND reason = 'session_ended'`, [A]))[0].n).toBe(1);
    const [audit] = await q(`SELECT new_value FROM audit_log WHERE action = 'AGENT_LOGGED_OUT' AND entity_id = $1 ORDER BY id DESC LIMIT 1`, [A]);
    expect(audit.new_value).toMatchObject({ status: 'Logged Out', reason: 'session_ended', result: 'failed' });   // FreeSWITCH not connected here
  });

  it('own sign-out with another desk open: this row only, status unchanged', async () => {
    await q(`UPDATE agents SET status = 'Available' WHERE id = $1`, [apk]);
    const x = await S.createAgentSession({ id: apk, agent_id: A }, req);
    const y = await S.createAgentSession({ id: apk, agent_id: A }, req);
    const out = await S.endAgentSessions(A, { sids: [x.sid] }, { endKind: 'logout', endedBy: A }, { logout: 'self' });
    expect(out).toMatchObject({ lastSession: false, loggedOut: false });
    expect((await q(`SELECT status FROM agents WHERE id = $1`, [apk]))[0].status).toBe('Available');
    expect(await P.checkAgent({ agentId: A, sid: x.sid })).toEqual({ ok: false, reason: 'signed_out' });
    expect((await P.checkAgent({ agentId: A, sid: y.sid })).ok).toBe(true);
    await S.endAgentSessions(A, { all: true }, { endKind: 'revoked' }, { logout: 'none' });
  });

  it('end all but one (own password reset): the kept sid stays open', async () => {
    const keep = await S.createStaffSession({ id: uid, username: U, role: 'supervisor' }, req);
    const other = await S.createStaffSession({ id: uid, username: U, role: 'supervisor' }, req);
    const ended = await S.endStaffSessions(uid, { all: true, exceptSid: keep.sid }, { endKind: 'revoked', endReason: 'password_reset' });
    expect(ended).toEqual([other.sid]);
    expect(await S.isStaffSessionOpen(keep.sid, uid)).toBe(true);
    expect(await S.isStaffSessionOpen(other.sid, uid)).toBe(false);
  });

  it('jobs: expired rows are marked once (idempotent); history clean-up deletes only old ended rows', async () => {
    const s = await S.createStaffSession({ id: uid, username: U, role: 'supervisor' }, req);
    await q(`UPDATE agents SET status = 'Available' WHERE id = $1`, [apk]);
    const a = await S.createAgentSession({ id: apk, agent_id: A }, req);
    await q(`UPDATE login_sessions SET expires_at = now() - interval '1 minute' WHERE sid = ANY($1::uuid[])`, [[s.sid, a.sid]]);
    const first = await S.runSessionJob({ hasLiveCall: () => false });
    expect(first.expired).toBeGreaterThanOrEqual(2);
    const kinds = await q(`SELECT sid::text, end_kind, ended_by FROM login_sessions WHERE sid = ANY($1::uuid[]) ORDER BY 1`, [[s.sid, a.sid]]);
    expect(kinds.every((r) => r.end_kind === 'expired' && r.ended_by === 'system')).toBe(true);
    expect((await q(`SELECT status FROM agents WHERE id = $1`, [apk]))[0].status).toBe('Logged Out');      // D-S7: maximum → Logged Out
    expect((await S.runSessionJob({ hasLiveCall: () => false })).expired).toBe(0);
    expect((await q(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'SESSION_EXPIRED' AND new_value->>'sid' = $1`, [s.sid]))[0].n).toBe(1);

    await q(`UPDATE login_sessions SET ended_at = now() - interval '91 days' WHERE sid = $1`, [s.sid]);
    expect(await S.runHistoryCleanup()).toBeGreaterThanOrEqual(1);
    expect((await q(`SELECT 1 FROM login_sessions WHERE sid = $1`, [s.sid])).length).toBe(0);
    expect((await q(`SELECT 1 FROM login_sessions WHERE sid = $1`, [a.sid])).length).toBe(1);             // recent history kept
  });

  it('fix round §8 Renew: same person + open session → old row renewed (no Logged Out), SESSION_RENEWED; another person\'s sid is ignored', async () => {
    await q(`UPDATE agents SET status = 'Available' WHERE id = $1`, [apk]);
    const old = await S.createAgentSession({ id: apk, agent_id: A }, req);
    const fresh = await S.createAgentSession({ id: apk, agent_id: A }, req, { renewFrom: old.sid });
    expect(fresh.renewedFrom).toBe(old.sid);
    const [row] = await q(`SELECT end_kind, end_reason FROM login_sessions WHERE sid = $1`, [old.sid]);
    expect(row).toEqual({ end_kind: 'renewed', end_reason: 'renewed' });
    expect(await P.checkAgent({ agentId: A, sid: old.sid })).toEqual({ ok: false, reason: 'no_session' });
    expect((await P.checkAgent({ agentId: A, sid: fresh.sid })).ok).toBe(true);
    expect((await q(`SELECT status FROM agents WHERE id = $1`, [apk]))[0].status).toBe('Available');
    expect((await q(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'SESSION_RENEWED' AND new_value->>'old_sid' = $1`, [old.sid]))[0].n).toBe(1);
    // a staff sign-in cannot renew an agent's session (person check in SQL)
    const st = await S.createStaffSession({ id: uid, username: U, role: 'supervisor' }, req, { renewFrom: fresh.sid });
    expect(st.renewedFrom).toBeNull();
    expect(await S.isAgentSessionOpen(fresh.sid, A)).toBe(true);
    await S.endAgentSessions(A, { all: true }, { endKind: 'revoked' }, { logout: 'none' });
    await S.endStaffSessions(uid, { all: true }, { endKind: 'revoked' });
  });

  it('fix round §8 expiry on a request: endLapsedSession ends the open row once (idempotent)', async () => {
    const s = await S.createStaffSession({ id: uid, username: U, role: 'supervisor' }, req);
    await q(`UPDATE login_sessions SET expires_at = now() - interval '1 second' WHERE sid = $1`, [s.sid]);
    expect(await S.endLapsedSession({ kind: 'staff', userId: uid, sid: s.sid, endKind: 'expired' })).toEqual([s.sid]);
    expect(await S.endLapsedSession({ kind: 'staff', userId: uid, sid: s.sid, endKind: 'expired' })).toEqual([]);
    expect((await q(`SELECT end_kind FROM login_sessions WHERE sid = $1`, [s.sid]))[0].end_kind).toBe('expired');
  });

  it('fix round: desk logout with two parallel last-two sign-outs during a call → at most one may end, never both leave 0 unchecked', async () => {
    await q(`UPDATE agents SET status = 'Available' WHERE id = $1`, [apk]);
    const x = await S.createAgentSession({ id: apk, agent_id: A }, req);
    const y = await S.createAgentSession({ id: apk, agent_id: A }, req);
    const guard = async () => true;   // a call is up
    const [r1, r2] = await Promise.all([
      S.endAgentSessions(A, { sids: [x.sid] }, { endKind: 'logout', endedBy: A }, { logout: 'self', guardLast: guard }),
      S.endAgentSessions(A, { sids: [y.sid] }, { endKind: 'logout', endedBy: A }, { logout: 'self', guardLast: guard }),
    ]);
    expect([r1.refused, r2.refused].filter(Boolean)).toHaveLength(1);   // the second saw itself as the last one
    expect((await q(`SELECT count(*)::int AS n FROM login_sessions WHERE agent_pk = $1 AND ended_at IS NULL`, [apk]))[0].n).toBe(1);
    expect((await q(`SELECT status FROM agents WHERE id = $1`, [apk]))[0].status).toBe('Available');
    await S.endAgentSessions(A, { all: true }, { endKind: 'revoked' }, { logout: 'none' });
  });

  it('fix round 2 B3: an idle candidate whose agent goes Available before the lock is not ended; still idle → ended', async () => {
    await q(`UPDATE agents SET status = 'Logged Out', state = 'Waiting' WHERE id = $1`, [apk]);
    const a = await S.createAgentSession({ id: apk, agent_id: A }, req);
    await q(`UPDATE login_sessions SET last_active_at = now() - interval '2 hours' WHERE sid = $1`, [a.sid]);
    let picked = false;
    const racing = async (sql, p) => {
      const r = await pool.query(sql, p);
      if (/SELECT l\.sid, a\.agent_id/.test(sql)) {
        picked = r.rows.some((x) => x.sid === a.sid && x.kind === 'idle');
        await pool.query(`UPDATE agents SET status = 'Available' WHERE id = $1`, [apk]);   // the agent comes back
      }
      return r;
    };
    await S.runSessionJob({ db: racing, hasLiveCall: () => false });
    expect(picked).toBe(true);                                              // it WAS a candidate
    expect(await S.isAgentSessionOpen(a.sid, A)).toBe(true);                // but not ended under the lock
    expect((await q(`SELECT status FROM agents WHERE id = $1`, [apk]))[0].status).toBe('Available');
    // an open call row seen under the lock keeps it too (request-side path)
    await q(`UPDATE agents SET status = 'Logged Out' WHERE id = $1`, [apk]);
    await q(`INSERT INTO calls (call_uuid, agent_id, start_time) VALUES ('zz0d-call-2', $1, now() - interval '1 minute')`, [A]);
    expect(await S.endLapsedSession({ kind: 'agent', agentId: A, sid: a.sid, endKind: 'idle' })).toEqual([]);
    await q(`DELETE FROM calls WHERE call_uuid = 'zz0d-call-2'`);
    // not idle long enough → expired-only filter does not match either
    expect(await S.endLapsedSession({ kind: 'agent', agentId: A, sid: a.sid, endKind: 'expired' })).toEqual([]);
    expect(await S.endLapsedSession({ kind: 'agent', agentId: A, sid: a.sid, endKind: 'idle' })).toEqual([a.sid]);
    expect((await q(`SELECT end_kind FROM login_sessions WHERE sid = $1`, [a.sid]))[0].end_kind).toBe('idle');
  });

  it('fix round 2 B9: the own sign-out call check runs on the locked transaction (savepoint; an error does not abort it)', async () => {
    const desk = await import('../../../controllers/agentDeskController.js');
    await q(`UPDATE agents SET status = 'Available', state = 'Receiving' WHERE id = $1`, [apk]);   // B13: ringing counts
    const a = await S.createAgentSession({ id: apk, agent_id: A }, req);
    const out = await S.endAgentSessions(A, { sids: [a.sid] }, { endKind: 'logout', endedBy: A },
      { logout: 'self', guardLast: (c) => desk.agentHasActiveCall(A, { client: c }) });
    expect(out.refused).toBe(true);
    expect(await S.isAgentSessionOpen(a.sid, A)).toBe(true);
    await q(`UPDATE agents SET state = 'Waiting' WHERE id = $1`, [apk]);
    // a failing check inside the transaction: rolled back to the savepoint, the sign-out goes on
    const out2 = await S.endAgentSessions(A, { sids: [a.sid] }, { endKind: 'logout', endedBy: A },
      { logout: 'self', guardLast: async (c) => desk.agentHasActiveCall(A, { client: { query: (sql, p) => (/ringing_or_queue_call/.test(sql) ? c.query('SELECT nope FROM nowhere') : c.query(sql, p)) } }) });
    expect(out2.refused).toBeUndefined();
    expect(out2.sids).toEqual([a.sid]);
    expect((await q(`SELECT end_kind FROM login_sessions WHERE sid = $1`, [a.sid]))[0].end_kind).toBe('logout');
  });

  it('delete statements return the open sids; the rows go with the person (cascade)', async () => {
    const tmp = (await q(`INSERT INTO users (username, password_hash, role) VALUES ('zz0d_tmp', 'x', 'supervisor') RETURNING id`))[0].id;
    const s = await S.createStaffSession({ id: tmp, username: 'zz0d_tmp', role: 'supervisor' }, req);
    const [del] = await q(users.DELETE_USER_SQL, [tmp]);
    expect(del.open_sids).toEqual([s.sid]);
    expect((await q(`SELECT 1 FROM login_sessions WHERE sid = $1`, [s.sid])).length).toBe(0);

    const ag = (await q(`INSERT INTO agents (agent_id, full_name, avaya_extension, contact) VALUES ('zz0d_tmpagent', 'T', '9302', 'user/9302') RETURNING id`))[0].id;
    const t = await S.createAgentSession({ id: ag, agent_id: 'zz0d_tmpagent' }, req);
    const { DELETE_AGENT_SQL } = await import('../../../controllers/agentsController.js');
    const r = await pool.query(DELETE_AGENT_SQL, ['zz0d_tmpagent']);
    expect(r.rows[0].open_sids).toEqual([t.sid]);
    expect((await q(`SELECT 1 FROM login_sessions WHERE sid = $1`, [t.sid])).length).toBe(0);
  });
});
