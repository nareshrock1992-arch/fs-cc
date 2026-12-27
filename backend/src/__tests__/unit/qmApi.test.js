/**
 * QM1 quality scoring — access rules over real HTTP with the real routers and auth
 * middleware (database mocked): agent token refused on the portal API, staff token
 * refused on the desk API, other queue = 404, own call refused, permission checks,
 * Call History quality states. Real-database flows: integration/qm.realdb.test.js.
 *
 * Run: cd backend && npx vitest run src/__tests__/unit/qmApi.test.js
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import jwt from 'jsonwebtoken';

const db = vi.hoisted(() => ({ users: {}, queues: {}, calls: {}, evals: {}, log: [] }));
vi.mock('../../../db/pool.js', () => {
  const run = async (sql, p = []) => {
    db.log.push(sql);
    // 0d: the person row carries the token's (open) session
    const session = { state: 'open', expiresAt: new Date(Date.now() + 3600_000).toISOString() };
    if (/FROM users WHERE id = \$1/.test(sql)) return { rows: db.users[p[0]] ? [{ ...db.users[p[0]], session }] : [] };
    // F-1a D3: the desk sign-in is re-checked on every request (agent exists and is active).
    if (/SELECT agent_id, full_name, active, sessions_valid_after,[\s\S]*FROM agents WHERE agent_id = \$1/.test(sql)) {
      return { rows: [{ agent_id: p[0], full_name: 'Agent', active: true, sessions_valid_after: null, session }] };
    }
    if (/FROM supervisor_queues sq JOIN queues q ON q.id = sq.queue_id WHERE sq.user_id/.test(sql)) {
      return { rows: (db.queues[p[0]] || []).map((name) => ({ name })) };
    }
    if (/SELECT lower\(agent_id\) AS id FROM agents/.test(sql)) return { rows: [] };
    if (/FROM calls c\s+LEFT JOIN agents a/.test(sql)) return { rows: db.calls[p[0]] ? [db.calls[p[0]]] : [] };
    if (/count\(\*\)::int AS (n|total) FROM qm_evaluations/.test(sql)) return { rows: [{ n: 0, total: 0 }] };
    if (/FROM qm_evaluations e\s+JOIN qm_forms f[\s\S]*WHERE e\.id = \$1/.test(sql)) return { rows: db.evals[p[0]] ? [db.evals[p[0]]] : [] };
    if (/FROM qm_evaluations e\s+JOIN qm_forms f[\s\S]*WHERE e\.id = \$2 AND e\.agent_id = \$1/.test(sql)) {
      const e = db.evals[p[1]]; return { rows: e && e.agent_id === p[0] ? [e] : [] };
    }
    if (/SELECT ani, cid_name FROM calls WHERE call_uuid = \$1/.test(sql)) return { rows: [{ ani: '+919812345412', cid_name: 'R Kumar' }] };
    if (/FROM qm_disputes WHERE evaluation_id = \$1 FOR UPDATE/.test(sql)) return { rows: [{ evaluation_id: p[0], reason: 'x', replied_at: null }] };
    return { rows: [] };
  };
  const client = { query: run, release: () => {} };
  return { query: vi.fn(run), pool: { connect: vi.fn(async () => client), query: run } };
});
vi.mock('../../../services/eslService.js', () => ({ cc: {}, isConnected: vi.fn(() => true), eslApi: vi.fn() }));
vi.mock('../../../services/agentSessionService.js', () => ({ handleStatusTransition: vi.fn(), startLoginSession: vi.fn() }));
vi.mock('../../../services/auditService.js', () => ({ writeAudit: vi.fn(async () => 1), staffActor: () => ({}) }));

const { requireAuth, JWT_SECRET } = await import('../../../middleware/auth.js');
const qualityRoutes = (await import('../../../routes/quality.js')).default;
const agentDeskRoutes = (await import('../../../routes/agentDesk.js')).default;
const { callHistoryQuality, updateForm, createForm, QM_FORM_ASSIGN_LOCK, maskCallerNumber } = await import('../../../services/qmService.js');
const { writeAudit } = await import('../../../services/auditService.js');

const CALL_SALES = '0b6f8c1e-1d2a-4c3b-9e8f-7a6b5c4d3e2f';
const CALL_SUPPORT = '11111111-2222-4333-8444-555555555555';
const CALL_OWN = '22222222-3333-4444-8555-666666666666';
const CALL_ABANDONED = '33333333-4444-4555-8666-777777777777';
const answered = (uuid, queue, agent) => ({ call_uuid: uuid, queue_name: queue, agent_id: agent, disposition: 'answered',
  agent_answer_time: '2026-12-12T10:00:00Z', start_time: '2026-12-12T09:59:00Z', end_time: '2026-12-12T10:04:00Z' });

let server; let base;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/agent-desk', agentDeskRoutes);
  app.use('/api', requireAuth);
  app.use('/api/quality', qualityRoutes);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((r) => server.close(r)));

beforeEach(() => {
  db.users = {
    1: { id: 1, username: 'admin', role: 'admin', permissions: [], monitor_extension: null },
    2: { id: 2, username: 'sup1', role: 'supervisor', permissions: ['evaluate_calls'], monitor_extension: null },
    3: { id: 3, username: 'viewer', role: 'supervisor', permissions: ['view_reports'], monitor_extension: null },
    4: { id: 4, username: 'plain', role: 'supervisor', permissions: [], monitor_extension: null },
  };
  db.queues = { 2: ['sales'], 3: ['sales'], 4: ['sales'] };
  db.calls = {
    [CALL_SALES]: answered(CALL_SALES, 'sales', 'agent_1001'),
    [CALL_SUPPORT]: answered(CALL_SUPPORT, 'support', 'agent_1002'),
    [CALL_OWN]: answered(CALL_OWN, 'sales', 'SUP1'),
    [CALL_ABANDONED]: { call_uuid: CALL_ABANDONED, queue_name: 'sales', agent_id: null, disposition: 'abandoned', start_time: '2026-12-12T09:00:00Z', end_time: '2026-12-12T09:01:00Z' },
  };
  db.evals = {};
  db.log = [];
  vi.mocked(writeAudit).mockClear();
});

const SID = '11111111-1111-4111-8111-111111111111';
const staff = (id) => `Bearer ${jwt.sign({ sid: SID, id, username: db.users[id].username, role: db.users[id].role, permissions: db.users[id].permissions }, JWT_SECRET)}`;
const agentTok = (agentId = 'agent_1001') => `Bearer ${jwt.sign({ sid: SID, role: 'agent', agentId, fullName: 'A' }, JWT_SECRET)}`;
async function call(method, path, auth, body) {
  const r = await fetch(base + path, { method, headers: { authorization: auth, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}
const minimalEval = (callUuid) => ({ callUuid, answers: [], submit: false });

describe('token type', () => {
  it('agent token is refused on every portal quality route', async () => {
    for (const [m, p] of [['GET', '/api/quality/forms'], ['POST', '/api/quality/evaluations'], ['GET', '/api/quality/report'],
      ['GET', `/api/quality/calls/${CALL_SALES}`], ['POST', '/api/quality/evaluations/1/dispute-reply']]) {
      const r = await call(m, p, agentTok());
      expect(r.status, p).toBe(403);
      expect(r.body.error).toBe('Agent tokens cannot access the admin API');
    }
    expect(db.log).toEqual([]);                       // refused before any database read
  });
  it('staff token is refused on the desk evaluations routes; no token = 401', async () => {
    const r = await call('GET', '/api/agent-desk/evaluations', staff(1));
    expect(r.status).toBe(403);
    expect(r.body.error).toBe('Agent token required');
    expect((await call('GET', '/api/quality/forms', '')).status).toBe(401);
    expect((await call('GET', '/api/agent-desk/evaluations/new-count', '')).status).toBe(401);
  });
});

describe('scope and permissions', () => {
  it('a call in a queue the supervisor does not have answers 404 (read and score)', async () => {
    expect((await call('GET', `/api/quality/calls/${CALL_SUPPORT}`, staff(2))).status).toBe(404);
    const r = await call('POST', '/api/quality/evaluations', staff(2), minimalEval(CALL_SUPPORT));
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ error: 'Not found' });
    expect((await call('GET', '/api/quality/calls/not-a-call!', staff(2))).status).toBe(404);
  });
  it('own call is refused (case-insensitive agent id = username), for admins too', async () => {
    const r = await call('POST', '/api/quality/evaluations', staff(2), minimalEval(CALL_OWN));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('OWN_CALL');
    db.calls[CALL_OWN].agent_id = 'Admin';
    expect((await call('POST', '/api/quality/evaluations', staff(1), minimalEval(CALL_OWN))).body.code).toBe('OWN_CALL');
  });
  it('the own-call check also matches the agent on the user\'s monitor extension', async () => {
    db.users[2].monitor_extension = '1001';
    const { query } = await import('../../../db/pool.js');
    const impl = query.getMockImplementation();
    query.mockImplementation(async (sql, p) => (/SELECT lower\(agent_id\) AS id FROM agents/.test(sql)
      ? { rows: p[1] === '1001' ? [{ id: 'agent_1001' }] : [] } : impl(sql, p)));
    try {
      const r = await call('POST', '/api/quality/evaluations', staff(2), minimalEval(CALL_SALES));
      expect(r.body.code).toBe('OWN_CALL');
    } finally { query.mockImplementation(impl); }
  });
  it('supervisor without "Evaluate calls" may look (view_reports) but not score: 403 NO_PERMISSION', async () => {
    const look = await call('GET', `/api/quality/calls/${CALL_SALES}`, staff(3));
    expect(look.status).toBe(200);
    expect(look.body).toMatchObject({ canEvaluate: false, reason: 'no_permission' });
    const r = await call('POST', '/api/quality/evaluations', staff(3), minimalEval(CALL_SALES));
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('NO_PERMISSION');
  });
  it('supervisor with neither permission: 403 on reads', async () => {
    expect((await call('GET', '/api/quality/forms', staff(4))).status).toBe(403);
    expect((await call('GET', '/api/quality/evaluations', staff(4))).status).toBe(403);
    expect((await call('GET', '/api/quality/report', staff(4))).status).toBe(403);
  });
  it('the report needs view_reports: evaluate_calls alone is not enough', async () => {
    expect((await call('GET', '/api/quality/report', staff(2))).status).toBe(403);
  });
  it('forms are admin-only to change', async () => {
    for (const [m, p] of [['POST', '/api/quality/forms'], ['PUT', '/api/quality/forms/1'], ['POST', '/api/quality/forms/1/publish'],
      ['POST', '/api/quality/forms/1/retire'], ['DELETE', '/api/quality/forms/1']]) {
      const r = await call(m, p, staff(2), { name: 'x' });
      expect(r.status, `${m} ${p}`).toBe(403);
    }
  });
  it('a permission removed in the database takes effect at once (token still lists it)', async () => {
    const tok = staff(2);
    db.users[2].permissions = [];
    expect((await call('POST', '/api/quality/evaluations', tok, minimalEval(CALL_SALES))).status).toBe(403);
  });
  it('abandoned call: 409 NOT_SCORABLE', async () => {
    const r = await call('POST', '/api/quality/evaluations', staff(2), minimalEval(CALL_ABANDONED));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('NOT_SCORABLE');
  });
  it('no form for the queue and no default: 409 NO_FORM', async () => {
    const r = await call('POST', '/api/quality/evaluations', staff(2), minimalEval(CALL_SALES));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('NO_FORM');
  });
});

describe('agent desk', () => {
  it('another agent\'s evaluation is 404; dispute needs a reason', async () => {
    expect((await call('GET', '/api/agent-desk/evaluations/5', agentTok())).status).toBe(404);
    expect((await call('POST', '/api/agent-desk/evaluations/5/acknowledge', agentTok())).status).toBe(404);
    const r = await call('POST', '/api/agent-desk/evaluations/5/dispute', agentTok(), { reason: '  ' });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('INVALID');
    expect((await call('POST', '/api/agent-desk/evaluations/5/dispute', agentTok(), { reason: 'Not fair' })).status).toBe(404);
  });
  it('list and new-count are scoped to the token agent in SQL', async () => {
    const { query } = await import('../../../db/pool.js');
    query.mockClear();
    const r = await call('GET', '/api/agent-desk/evaluations/new-count', agentTok('agent_9'));
    expect(r).toEqual({ status: 200, body: { count: 0 } });
    // F-1a D3: the first query is now the per-request agent check; take the evaluations query.
    const [sql, params] = query.mock.calls.find(([s]) => /qm_evaluations/.test(s));
    expect(sql).toMatch(/e\.agent_id = \$1 AND e\.deleted_at IS NULL AND e\.status <> 'draft'/);
    expect(params).toEqual(['agent_9']);
    expect(writeAudit).not.toHaveBeenCalled();
  });
});

describe('Call History quality object', () => {
  const row = (o) => ({ agent_id: 'agent_1', queue_name: 'sales', disposition: 'answered', agent_answer_time: 'x', end_time: 'y', qm_in_scope: true, ...o });
  const ctx = { canEvaluate: true, userId: 2 };
  it('states of the mockup score column', () => {
    expect(callHistoryQuality(row({}), ctx)).toEqual({ evaluation: null, canEvaluate: true, reason: null });
    expect(callHistoryQuality(row({ agent_id: null, disposition: 'abandoned', agent_answer_time: null }), ctx).reason).toBe('not_answered');
    expect(callHistoryQuality(row({ qm_own_call: true }), ctx).reason).toBe('own_call');
    expect(callHistoryQuality(row({ end_time: null }), ctx).reason).toBe('call_in_progress');
    expect(callHistoryQuality(row({}), { ...ctx, canEvaluate: false }).reason).toBe('no_permission');
    const scored = callHistoryQuality(row({ qm_ev_id: '9', qm_ev_status: 'disputed', qm_ev_score: '64.00', qm_ev_critical: false, qm_ev_evaluator: 'priya', qm_ev_evaluator_id: 5 }), ctx);
    expect(scored).toEqual({ evaluation: { id: 9, status: 'disputed', score: 64, criticalFail: false, evaluatorName: 'priya', mine: false }, canEvaluate: false, reason: 'already_scored' });
    const mineDraft = callHistoryQuality(row({ qm_ev_id: '3', qm_ev_status: 'draft', qm_ev_score: '50', qm_ev_evaluator: 'sup1', qm_ev_evaluator_id: 2 }), ctx);
    expect(mineDraft).toMatchObject({ canEvaluate: true, reason: null, evaluation: { status: 'draft', mine: true, score: 50 } });
    const otherDraft = callHistoryQuality(row({ qm_ev_id: '3', qm_ev_status: 'draft', qm_ev_score: '50', qm_ev_evaluator: 'x', qm_ev_evaluator_id: 7 }), ctx);
    expect(otherDraft).toMatchObject({ canEvaluate: false, reason: 'draft_by_other', evaluation: { status: 'draft', mine: false, score: null } });
    expect(otherDraft.evaluation.evaluatorName).toBeNull();   // someone else's draft: no name in Call History
  });
  it('outside the user\'s queues: no evaluation shown, reason not_your_queue', () => {
    const q = callHistoryQuality(row({ qm_in_scope: false, qm_ev_id: '9', qm_ev_status: 'submitted', qm_ev_score: '90' }), ctx);
    expect(q).toEqual({ evaluation: null, canEvaluate: false, reason: 'not_your_queue' });
  });
});

describe('own call: no change of the score after it exists (security review)', () => {
  // Evaluation 7 is on a call the admin took as agent "Admin" (e.g. scored by someone else).
  const ownEval = (o = {}) => ({ id: '7', call_uuid: CALL_OWN, agent_id: 'Admin', queue_name: 'sales', status: 'disputed',
    evaluator_id: 2, evaluator_name: 'sup1', submitted_at: '2026-12-01T10:00:00Z', score: '64.00', raw_score: '64.00',
    critical_fail: false, overall_comment: 'ok', form_id: 1, form_version_id: 1, form_name: 'F', version: 1,
    definition: { sections: [] }, ...o });
  it('admin edit of an evaluation of their own call: 409 OWN_CALL, nothing written', async () => {
    db.evals['7'] = ownEval({ status: 'submitted' });
    const r = await call('PUT', '/api/quality/evaluations/7', staff(1), { answers: [], reason: 'fix' });
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: 'You cannot change the score of your own call', code: 'OWN_CALL' });
    expect(db.log.some((x) => /^\s*UPDATE qm_evaluations|DELETE FROM qm_answers|INSERT INTO qm_answers/.test(x))).toBe(false);
    expect(writeAudit).not.toHaveBeenCalled();
  });
  it('admin soft delete of an evaluation of their own call: 409 OWN_CALL', async () => {
    db.evals['7'] = ownEval({ status: 'submitted' });
    const r = await call('DELETE', '/api/quality/evaluations/7', staff(1), { reason: 'remove it' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('OWN_CALL');
    expect(db.log.some((x) => /UPDATE qm_evaluations SET deleted_at/.test(x))).toBe(false);
    expect(writeAudit).not.toHaveBeenCalled();
  });
  it('dispute reply on an evaluation of their own call: 409 OWN_CALL (supervisor and admin)', async () => {
    db.evals['7'] = ownEval({ agent_id: 'sup1' });
    const r = await call('POST', '/api/quality/evaluations/7/dispute-reply', staff(2), { reply: 'Score stays', outcome: 'score_stays' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('OWN_CALL');
    db.evals['7'] = ownEval();
    expect((await call('POST', '/api/quality/evaluations/7/dispute-reply', staff(1), { reply: 'Score stays', outcome: 'score_stays' })).body.code).toBe('OWN_CALL');
    expect(db.log.some((x) => /UPDATE qm_disputes/.test(x))).toBe(false);
    expect(writeAudit).not.toHaveBeenCalled();
  });
  it('someone else\'s call is not blocked by the own-call rule (dispute reply goes through)', async () => {
    db.evals['7'] = ownEval({ agent_id: 'agent_1001' });
    await call('POST', '/api/quality/evaluations/7/dispute-reply', staff(1), { reply: 'Score stays', outcome: 'score_stays' });
    expect(db.log.some((x) => /UPDATE qm_disputes SET reply/.test(x))).toBe(true);
  });
  it('disputed: a plain edit is 409 DISPUTE_OPEN for the evaluator and an admin (with a reason); nothing written', async () => {
    db.evals['7'] = ownEval({ agent_id: 'agent_1001' });
    for (const [who, body] of [[2, { answers: [] }], [1, { answers: [], reason: 'Calibration' }]]) {
      const r = await call('PUT', '/api/quality/evaluations/7', staff(who), body);
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('DISPUTE_OPEN');
    }
    expect(db.log.some((x) => /^\s*UPDATE qm_evaluations|DELETE FROM qm_answers|INSERT INTO qm_answers/.test(x))).toBe(false);
    expect(writeAudit).not.toHaveBeenCalled();
  });
});

describe('evaluation summary "mine" and audit call context (QM1 finishing round)', () => {
  const ev = (o = {}) => ({ id: '7', call_uuid: CALL_SALES, call_started_at: '2026-12-12T09:58:00Z', agent_id: 'agent_1001',
    agent_name: 'Vikram N', queue_name: 'sales', status: 'disputed', evaluator_id: 2, evaluator_name: 'sup1',
    submitted_at: '2026-12-12T11:00:00Z', score: '66.00', raw_score: '66.00', critical_fail: false, overall_comment: 'ok',
    form_id: 1, form_version_id: 1, form_name: 'F', version: 1, definition: { sections: [] }, ...o });
  const context = { call_uuid: CALL_SALES, call_started_at: '2026-12-12T09:58:00.000Z', agent_id: 'agent_1001', agent_name: 'Vikram N', queue: 'sales' };
  it('mine is true only for the evaluator (by user id, not by name)', async () => {
    db.evals['7'] = ev();
    expect((await call('GET', '/api/quality/evaluations/7', staff(2))).body.mine).toBe(true);
    expect((await call('GET', '/api/quality/evaluations/7', staff(1))).body.mine).toBe(false);
    db.evals['7'] = ev({ evaluator_name: 'admin' });                    // same name as user 1, other evaluator id
    expect((await call('GET', '/api/quality/evaluations/7', staff(1))).body.mine).toBe(false);
  });
  it('dispute answer audit names the call (start time, agent name and id, queue); no reply text', async () => {
    db.evals['7'] = ev();
    await call('POST', '/api/quality/evaluations/7/dispute-reply', staff(1), { reply: 'Score stays, sorry', outcome: 'score_stays' });
    const a = vi.mocked(writeAudit).mock.calls.at(-1)[0];
    expect(a.action).toBe('QM_DISPUTE_ANSWERED');
    expect(a.newValue).toMatchObject(context);
    expect(JSON.stringify(a)).not.toContain('Score stays, sorry');
  });
  it('agent dispute audit names the call; the dispute reason stays out of the log', async () => {
    db.evals['7'] = ev({ status: 'submitted' });
    const r = await call('POST', '/api/agent-desk/evaluations/7/dispute', agentTok('agent_1001'), { reason: 'Not fair at all' });
    expect(r.status).toBe(200);
    const a = vi.mocked(writeAudit).mock.calls.at(-1)[0];
    expect(a).toMatchObject({ action: 'QM_EVALUATION_DISPUTED', newValue: { ...context, status: 'disputed', score: 66 } });
    expect(JSON.stringify(a)).not.toContain('Not fair');
  });
  it('agent acknowledge returns the call columns it logs', async () => {
    db.evals['7'] = ev({ status: 'submitted' });
    await call('POST', '/api/agent-desk/evaluations/7/acknowledge', agentTok('agent_1001'));
    const upd = db.log.find((x) => /UPDATE qm_evaluations e SET status = 'acknowledged'/.test(x));
    expect(upd).toMatch(/RETURNING e\.id, e\.score, e\.call_uuid, e\.call_started_at, e\.agent_id, e\.queue_name,[\s\S]*AS agent_name/);
  });
});

describe('report export view (security review)', () => {
  it('prototype keys and repeated view params are 400 INVALID, not 500', async () => {
    for (const v of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      const r = await call('GET', `/api/quality/report/export?view=${v}`, staff(1));
      expect(r.status, v).toBe(400);
      expect(r.body.code, v).toBe('INVALID');
    }
    const twice = await call('GET', '/api/quality/report/export?view=agents&view=queues', staff(1));
    expect(twice.status).toBe(400);
  });
});

describe('form assignment changes (security review: no deadlock)', () => {
  const admin = { id: 1, username: 'admin', role: 'admin', isAdmin: true, permissions: [], queues: null, ownIds: new Set(['admin']) };
  const fakeTx = (log) => async (fn) => fn({ query: async (sql) => {
    log.push(sql);
    if (/FROM qm_forms WHERE id = \$1 FOR UPDATE/.test(sql)) return { rows: [{ id: 5, name: 'F', is_default: false, retired_at: null }] };
    if (/SELECT id FROM queues WHERE id = ANY/.test(sql)) return { rows: [{ id: 1 }, { id: 2 }] };
    if (/INSERT INTO qm_forms/.test(sql)) return { rows: [{ id: 5 }] };
    return { rows: [] };
  } });
  const noDb = async () => ({ rows: [] });
  it('queue / default changes take the one advisory lock before any row lock', async () => {
    const log = [];
    await updateForm(admin, 5, { queueIds: [2, 1], isDefault: true }, { tx: fakeTx(log), audit: async () => 1, db: noDb }).catch(() => {});
    expect(log[0]).toMatch(/pg_advisory_xact_lock\(hashtext\(\$1\)\)/);
    expect(log.findIndex((x) => /FOR UPDATE/.test(x))).toBeGreaterThan(0);
    const log2 = [];
    await createForm(admin, { name: 'New', isDefault: true }, { tx: fakeTx(log2), audit: async () => 1, db: noDb }).catch(() => {});
    expect(log2[0]).toMatch(/pg_advisory_xact_lock/);
    expect(QM_FORM_ASSIGN_LOCK).toBe('qm_form_assignments');
  });
  it('a name-only change does not wait for the assignment lock', async () => {
    const log = [];
    await updateForm(admin, 5, { name: 'Renamed' }, { tx: fakeTx(log), audit: async () => 1, db: noDb }).catch(() => {});
    expect(log.some((x) => /pg_advisory_xact_lock/.test(x))).toBe(false);
  });
  it('a Postgres deadlock (40P01) becomes 409 FORMS_BUSY', async () => {
    const tx = async () => { throw Object.assign(new Error('deadlock detected'), { code: '40P01' }); };
    const e = await updateForm(admin, 5, { isDefault: true }, { tx, audit: async () => 1, db: noDb }).catch((x) => x);
    expect(e).toMatchObject({ status: 409, code: 'FORMS_BUSY', message: 'Someone else changed the forms, try again' });
  });
});

describe('agent desk caller number (masked on the server)', () => {
  it('the one D1 rule: last four digits', () => {
    // F-1b D1: one rule everywhere — last four digits.
    expect(maskCallerNumber('+919812345412')).toBe('•••• 5412');
    expect(maskCallerNumber('+91 98123 45412')).toBe('•••• 5412');
    expect(maskCallerNumber('+14155550123')).toBe('•••• 0123');
    expect(maskCallerNumber('09812345412')).toBe('•••• 5412');
    expect(maskCallerNumber('1001')).toBe('••••');
    expect(maskCallerNumber('anonymous')).toBe('••••');
    expect(maskCallerNumber(null)).toBeNull();
    expect(maskCallerNumber('')).toBeNull();
  });
  it('desk detail returns the masked number (never the full one) and disputedAt', async () => {
    db.evals['8'] = { id: '8', call_uuid: CALL_SALES, agent_id: 'agent_1001', queue_name: 'sales', status: 'disputed',
      evaluator_id: 2, evaluator_name: 'sup1', submitted_at: '2026-12-01T10:00:00Z', disputed_at: '2026-12-02T09:30:00Z',
      score: '64.00', raw_score: '64.00', critical_fail: false, overall_comment: 'ok', form_id: 1, form_version_id: 1,
      form_name: 'F', version: 1, definition: { sections: [] } };
    const r = await call('GET', '/api/agent-desk/evaluations/8', agentTok('agent_1001'));
    expect(r.status).toBe(200);
    expect(r.body.ani).toBe('•••• 5412');
    expect(JSON.stringify(r.body)).not.toContain('9812345412');
    expect(r.body.disputedAt).toBe('2026-12-02T09:30:00.000Z');
    expect(r.body.callerName).toBe('R Kumar');
  });
});
