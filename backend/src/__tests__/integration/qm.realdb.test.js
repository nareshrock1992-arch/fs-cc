/**
 * QM1 quality scoring on a real PostgreSQL (FSCC_REAL_DB=1, DISPOSABLE *_test_* database only,
 * dev socket 5433 — see scripts/test-all.sh suite "cc-db"). Skipped in normal unit runs.
 *
 * Covers: migration 026 twice + constraints; forms draft → publish → v2 (a v1 evaluation keeps
 * v1 questions and score); scoring scope (other queue 404, own call refused); edit window and admin
 * reason; agent acknowledge / dispute once / reply with "Change the score"; soft delete; recording
 * cleaned up; Activity Log lines with old/new values; Call History quality; report figures = SQL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REAL = process.env.FSCC_REAL_DB === '1';
const d = REAL ? describe : describe.skip;

d('QM1 quality scoring on a real database', () => {
  let pool; let qm; let fs; let path;
  const q = async (sql, p) => (await pool.query(sql, p)).rows;
  const ids = {};
  const U = {};       // staff users as loadStaff sees them
  const CALL = (n) => `9a000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const Q1 = 'qm_sales@test'; const Q2 = 'qm_support@test';
  const expectErr = async (p, status, code) => {
    const e = await p.then(() => null, (x) => x);
    expect(e, `expected ${status} ${code ?? ''}`).toBeTruthy();
    expect(e.status).toBe(status);
    if (code) expect(e.code).toBe(code);
    return e;
  };
  const audits = async (evId) => q(`SELECT action, actor, actor_role, old_value, new_value FROM audit_log
      WHERE entity_type = 'qm_evaluation' AND entity_id = $1 ORDER BY id`, [String(evId)]);

  const DEF_V1 = { sections: [
    { id: 'A', title: 'Greeting', weight: 40, questions: [
      { id: 'g1', text: 'Greeted the caller', type: 'yes_no', allowNa: true },
      { id: 'g2', text: 'Verified identity', type: 'yes_no', critical: true },
    ] },
    { id: 'B', title: 'Resolution', weight: 60, questions: [
      { id: 'r1', text: 'Understood the problem', type: 'scale' },
      { id: 'r2', text: 'Gave correct information', type: 'points', maxPoints: 10 },
    ] },
  ] };
  const ANS = (g1, g2, r1, r2) => [
    { questionId: 'g1', value: g1 }, { questionId: 'g2', value: g2 },
    { questionId: 'r1', value: r1 }, { questionId: 'r2', value: r2, comment: 'Wrong code first', timestampSec: 84 },
  ];

  beforeAll(async () => {
    expect(process.env.DB_NAME).toMatch(/_test_/);
    ({ pool } = await import('../../../db/pool.js'));
    const { runMigrations } = await import('../../../db/migrationRunner.js');
    await runMigrations();
    qm = await import('../../../services/qmService.js');
    fs = await import('node:fs');
    path = await import('node:path');
    // Clean slate for re-runs on the same database.
    await q(`DELETE FROM qm_evaluations WHERE queue_name IN ($1, $2)`, [Q1, Q2]);
    await q(`DELETE FROM qm_forms WHERE name LIKE 'QMT %'`);
    await q(`DELETE FROM calls WHERE call_uuid LIKE '9a000000-%'`);
    await q(`DELETE FROM users WHERE username LIKE 'qmt_%'`);
    await q(`DELETE FROM agents WHERE agent_id LIKE 'qmt_%'`);
    await q(`DELETE FROM queues WHERE name IN ($1, $2)`, [Q1, Q2]);

    const qid = async (name) => (await q(`INSERT INTO queues (name, display_name, strategy, max_wait_time, max_queue_size)
      VALUES ($1, $1, 'longest-idle-agent', 0, 10) RETURNING id`, [name]))[0].id;
    ids.q1 = await qid(Q1); ids.q2 = await qid(Q2);
    for (const [a, n, ext] of [['qmt_a1', 'Anil K', '7001'], ['qmt_a2', 'Deepa R', '7002'], ['qmt_a3', 'Kiran T', '7003'], ['qmt_sup', 'Sup Agent', '7009']]) {
      await q(`INSERT INTO agents (agent_id, full_name, avaya_extension, contact) VALUES ($1, $2, $3, $4)`, [a, n, ext, `user/${ext}`]);
    }
    const user = async (name, role, perms) => (await q(`INSERT INTO users (username, password_hash, role, permissions)
      VALUES ($1, 'x', $2, $3) RETURNING id`, [name, role, perms]))[0].id;
    ids.admin = await user('qmt_admin', 'admin', []);
    ids.sup = await user('qmt_sup', 'supervisor', ['evaluate_calls', 'view_reports']);
    ids.view = await user('qmt_view', 'supervisor', ['view_reports']);
    ids.other = await user('qmt_other', 'supervisor', ['evaluate_calls', 'view_reports']);
    await q(`INSERT INTO supervisor_queues (user_id, queue_id) VALUES ($1, $3), ($2, $3), ($4, $5)`, [ids.sup, ids.view, ids.q1, ids.other, ids.q2]);

    // Calls: weeks of 2 Nov and 9 Nov 2026 (Mondays), business time zone Asia/Kolkata.
    const ins = (n, queue, agent, at, disp = 'answered') => q(
      `INSERT INTO calls (call_uuid, queue_name, agent_id, start_time, agent_answer_time, end_time, disposition, wait_seconds, talk_seconds, ani)
       VALUES ($1, $2, $3, $4::timestamptz, CASE WHEN $5 = 'answered' THEN $4::timestamptz + interval '10 seconds' END,
               $4::timestamptz + interval '5 minutes', $5, 10, 290, '+15550001')`, [CALL(n), queue, agent, at, disp]);
    await ins(1, Q1, 'qmt_a1', '2026-11-03T05:00:00Z');
    await ins(2, Q1, 'qmt_a2', '2026-11-04T05:00:00Z');
    await ins(3, Q1, 'qmt_a1', '2026-11-10T05:00:00Z');
    await ins(4, Q2, 'qmt_a2', '2026-11-10T06:00:00Z');
    await ins(5, Q1, 'QMT_SUP', '2026-11-11T05:00:00Z');         // the supervisor's own call
    await ins(6, Q1, null, '2026-11-11T06:00:00Z', 'abandoned');
    await ins(7, Q1, 'qmt_a3', '2026-11-12T05:00:00Z');           // answered, never scored
    await ins(8, Q1, 'qmt_a2', '2026-11-12T06:00:00Z');
    for (const k of ['admin', 'sup', 'view', 'other']) U[k] = await qm.loadStaff(ids[k]);
  });
  afterAll(async () => { await pool?.end(); });

  it('migration 026 runs twice cleanly; constraints hold', async () => {
    const sql = fs.readFileSync(path.resolve(import.meta.dirname, '../../../db/migrations/026_quality_scoring.sql'), 'utf8');
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT)\b/im);
    await pool.query(sql);
    await pool.query(sql);
    const tables = (await q(`SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'qm\\_%' ORDER BY 1`)).map((r) => r.table_name);
    expect(tables).toEqual(['qm_answers', 'qm_disputes', 'qm_evaluations', 'qm_form_queues', 'qm_form_versions', 'qm_forms']);
    // call_uuid has no foreign key (evaluations outlive calls and recordings)
    const fk = await q(`SELECT 1 FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage k
      ON k.constraint_name = tc.constraint_name WHERE tc.table_name = 'qm_evaluations' AND tc.constraint_type = 'FOREIGN KEY' AND k.column_name = 'call_uuid'`);
    expect(fk).toEqual([]);
    const [{ id: f }] = await q(`INSERT INTO qm_forms (name) VALUES ('QMT constraint') RETURNING id`);
    const [{ id: v }] = await q(`INSERT INTO qm_form_versions (form_id, version, definition, published_at) VALUES ($1, 1, '{}', now()) RETURNING id`, [f]);
    await expect(pool.query(`INSERT INTO qm_evaluations (call_uuid, agent_id, form_id, form_version_id, evaluator_name, status, submitted_at)
      VALUES ('x', 'a', $1, $2, 'u', 'weird', now())`, [f, v])).rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(`INSERT INTO qm_evaluations (call_uuid, agent_id, form_id, form_version_id, evaluator_name, status)
      VALUES ('x', 'a', $1, $2, 'u', 'submitted')`, [f, v])).rejects.toMatchObject({ code: '23514' });   // submitted needs submitted_at
    await q(`INSERT INTO qm_form_versions (form_id, version, definition) VALUES ($1, 2, '{}')`, [f]);
    await expect(pool.query(`INSERT INTO qm_form_versions (form_id, version, definition) VALUES ($1, 3, '{}')`, [f])).rejects.toMatchObject({ code: '23505' }); // one draft
    // DB guard: a published version cannot be updated; the draft can, and publishing it is allowed once.
    await expect(pool.query(`UPDATE qm_form_versions SET definition = '{"x":1}' WHERE id = $1`, [v])).rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(`UPDATE qm_form_versions SET published_by = 'x' WHERE id = $1`, [v])).rejects.toMatchObject({ code: '23514' });
    await q(`UPDATE qm_form_versions SET definition = '{"y":1}' WHERE form_id = $1 AND version = 2`, [f]);
    await q(`UPDATE qm_form_versions SET published_at = now() WHERE form_id = $1 AND version = 2`, [f]);
    await expect(pool.query(`UPDATE qm_form_versions SET published_at = NULL WHERE form_id = $1 AND version = 2`, [f])).rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(`DELETE FROM qm_form_versions WHERE id = $1`, [v])).resolves.toBeTruthy();
    await q(`DELETE FROM qm_forms WHERE id = $1`, [f]);
  });

  it('forms: create draft, publish v1 (weights must be 100), queue + default assignment', async () => {
    await expectErr(qm.createForm(U.sup, { name: 'QMT x' }), 403, 'NO_PERMISSION');
    const bad = await qm.createForm(U.admin, { name: 'QMT Sales', definition: { sections: [{ ...DEF_V1.sections[0], weight: 30 }, DEF_V1.sections[1]] }, queueIds: [ids.q1] });
    expect(bad).toMatchObject({ status: 'draft', currentVersion: null, draftVersion: { version: 1 }, queues: [{ id: ids.q1, name: Q1 }] });
    await expectErr(qm.publishForm(U.admin, bad.id), 400, 'WEIGHTS_NOT_100');
    const ok = await qm.updateForm(U.admin, bad.id, { definition: DEF_V1 });
    expect(ok.draftVersion.version).toBe(1);
    const pub = await qm.publishForm(U.admin, bad.id);
    expect(pub).toMatchObject({ status: 'published', currentVersion: { version: 1 }, draftVersion: null, questionCount: 4, criticalCount: 1 });
    ids.form = pub.id; ids.v1 = pub.currentVersion.id;
    const def = await qm.createForm(U.admin, { name: 'QMT Default', definition: { sections: [
      { title: 'All', weight: 100, questions: [{ text: 'Polite', type: 'yes_no' }] }] }, isDefault: true });
    await qm.publishForm(U.admin, def.id);
    ids.defForm = def.id;
    expect((await qm.formForQueue(Q1)).formId).toBe(ids.form);
    expect((await qm.formForQueue(Q2))).toMatchObject({ formId: ids.defForm, source: 'default' });
    // supervisors see published forms only
    const list = await qm.listForms(U.sup);
    expect(list.data.every((f) => f.status === 'published')).toBe(true);
    const formAudit = await q(`SELECT action FROM audit_log WHERE entity_type = 'qm_form' AND entity_id = $1 ORDER BY id`, [String(ids.form)]);
    expect(formAudit.map((r) => r.action)).toEqual(['QM_FORM_CREATED', 'QM_FORM_PUBLISHED']);
  });

  it('scoring: other queue 404, own call refused, abandoned refused; submit stores score, answers and one log line', async () => {
    await expectErr(qm.createEvaluation(U.other, { callUuid: CALL(1), answers: [] }), 404);
    await expectErr(qm.callForScoring(U.other, CALL(1)), 404);
    await expectErr(qm.createEvaluation(U.sup, { callUuid: CALL(5), answers: [] }), 409, 'OWN_CALL');
    await expectErr(qm.createEvaluation(U.sup, { callUuid: CALL(6), answers: [] }), 409, 'NOT_SCORABLE');
    await expectErr(qm.createEvaluation(U.view, { callUuid: CALL(1), answers: [] }), 403, 'NO_PERMISSION');
    await expectErr(qm.createEvaluation(U.sup, { callUuid: CALL(1), answers: ANS('yes', 'yes', 4), submit: true, overallComment: 'x' }), 400, 'INCOMPLETE');
    await expectErr(qm.createEvaluation(U.sup, { callUuid: CALL(1), answers: ANS('yes', 'yes', 4, 8), submit: true }), 400, 'INVALID');
    // A = 100, B = (75 + 80) / 2 = 77.5 → 40 + 46.5 = 86.5
    const ev = await qm.createEvaluation(U.sup, { callUuid: CALL(1), answers: ANS('yes', 'yes', 4, 8), submit: true, overallComment: 'Good call' });
    expect(ev).toMatchObject({ status: 'submitted', score: 86.5, criticalFail: false, agentId: 'qmt_a1', agentName: 'Anil K', queue: Q1,
      form: { id: ids.form, version: 1, currentVersion: 1 }, evaluator: { name: 'qmt_sup' }, recording: { status: 'none' },
      can: { edit: true, editNeedsReason: false, delete: false } });
    expect(ev.answers.find((a) => a.questionId === 'r2')).toMatchObject({ value: 8, comment: 'Wrong code first', timestampSec: 84, questionText: 'Gave correct information' });
    ids.e1 = ev.id;
    await expectErr(qm.createEvaluation(U.sup, { callUuid: CALL(1), answers: [] }), 409, 'ALREADY_SCORED');
    const log = await audits(ids.e1);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ action: 'QM_EVALUATION_SUBMITTED', actor: 'qmt_sup', actor_role: 'supervisor', new_value: { score: 86.5, critical_fail: false,
      agent_id: 'qmt_a1', agent_name: 'Anil K', queue: Q1, call_started_at: ev.callStartedAt } });
    expect(JSON.stringify(log)).not.toContain('Good call');                       // comments stay out of the log
    // critical fail on call 2 (draft first, then submit)
    const dr = await qm.createEvaluation(U.sup, { callUuid: CALL(2), answers: [{ questionId: 'g1', value: 'yes' }] });
    expect(dr.status).toBe('draft');
    expect(await audits(dr.id)).toEqual([]);                                    // drafts are not logged
    await expectErr(qm.getEvaluation(U.admin, dr.id).then(() => qm.createEvaluation(U.other, { callUuid: CALL(2), answers: [] })), 404);
    const sub = await qm.updateEvaluation(U.sup, dr.id, { answers: ANS('yes', 'no', 5, 10), overallComment: 'ID not checked', submit: true });
    expect(sub).toMatchObject({ status: 'submitted', score: 0, criticalFail: true, wouldHaveBeen: 80 });  // A = 50 %, B = 100 % → 20 + 60
    ids.e2 = sub.id;
  });

  it('versioning: editing creates v2; the v1 evaluation keeps v1 questions and score', async () => {
    const v2def = JSON.parse(JSON.stringify(DEF_V1));
    v2def.sections[1].questions[1].text = 'Gave correct and complete information';
    v2def.sections[1].questions.push({ id: 'r3', text: 'Logged a ticket', type: 'yes_no', allowNa: true });
    const f = await qm.updateForm(U.admin, ids.form, { definition: v2def });
    expect(f).toMatchObject({ currentVersion: { version: 1 }, draftVersion: { version: 2 } });
    await expect(pool.query(`SELECT definition FROM qm_form_versions WHERE id = $1`, [ids.v1]).then((r) => r.rows[0].definition))
      .resolves.toEqual((await qm.getFormVersion(U.sup, ids.form, 1)).definition);
    const p = await qm.publishForm(U.admin, ids.form);
    expect(p.currentVersion.version).toBe(2);
    expect(p.versions.map((v) => [v.version, v.scoredCount])).toEqual([[2, 0], [1, 2]]);
    const e1 = await qm.getEvaluation(U.sup, ids.e1);
    expect(e1).toMatchObject({ version: 1, score: 86.5, form: { version: 1, currentVersion: 2 } });
    expect(e1.answers.map((a) => a.questionText)).toEqual(['Greeted the caller', 'Verified identity', 'Understood the problem', 'Gave correct information']);
    expect(e1.definition.sections[1].questions).toHaveLength(2);
    const e3 = await qm.createEvaluation(U.sup, { callUuid: CALL(3), answers: [...ANS('na', 'yes', 3, 5), { questionId: 'r3', value: 'yes' }], submit: true, overallComment: 'ok' });
    // A: g1 N/A, g2 yes = 100; B: (50 + 50 + 100) / 3 = 66.67 → 40 + 40 = 80
    expect(e3).toMatchObject({ version: 2, score: 80 });
    ids.e3 = e3.id;
    expect(e3.answers.map((a) => a.questionText)).toContain('Gave correct and complete information');
  });

  it('edit window: evaluator within 7 days; locked after; admin with a reason; each edit one log line with old/new', async () => {
    const ed = await qm.updateEvaluation(U.sup, ids.e1, { answers: ANS('yes', 'yes', 4, 6) });
    expect(ed.score).toBe(80.5);                                                  // B = (75 + 60) / 2 = 67.5 → 40 + 40.5
    let log = await audits(ids.e1);
    expect(log.at(-1)).toMatchObject({ action: 'QM_EVALUATION_EDITED',
      old_value: { score: 86.5, answers: [{ question: 'Gave correct information', value: 8 }] },
      new_value: { score: 80.5, answers: [{ question: 'Gave correct information', value: 6 }] } });
    await expectErr(qm.updateEvaluation(U.other, ids.e1, { answers: ANS('yes', 'yes', 4, 6) }), 404);
    await q(`UPDATE qm_evaluations SET submitted_at = now() - interval '8 days' WHERE id = $1`, [ids.e1]);
    await expectErr(qm.updateEvaluation(U.sup, ids.e1, { answers: ANS('yes', 'yes', 4, 7) }), 409, 'EDIT_LOCKED');
    await expectErr(qm.updateEvaluation(U.admin, ids.e1, { answers: ANS('yes', 'yes', 4, 7) }), 400, 'REASON_REQUIRED');
    const ad = await qm.updateEvaluation(U.admin, ids.e1, { answers: ANS('yes', 'yes', 4, 7), reason: 'Calibration' });
    expect(ad.score).toBe(83.5);
    log = await audits(ids.e1);
    expect(log.map((r) => r.action)).toEqual(['QM_EVALUATION_SUBMITTED', 'QM_EVALUATION_EDITED', 'QM_EVALUATION_EDITED']);
    expect(log[2]).toMatchObject({ actor: 'qmt_admin', new_value: { reason: 'Calibration', score: 83.5 } });
    expect(ad.history).toHaveLength(3);
  });

  it('agent desk: own submitted only; acknowledge once; then the evaluator cannot edit', async () => {
    const list = await qm.deskList('qmt_a1');
    expect(list.data.map((e) => e.id).sort()).toEqual([ids.e1, ids.e3].sort());
    expect(list.newCount).toBe(2);
    expect(list.data[0]).not.toHaveProperty('recording');
    expect((await qm.deskNewCount('qmt_a2')).count).toBe(1);
    await expectErr(qm.deskDetail('qmt_a2', ids.e1), 404);
    const det = await qm.deskDetail('qmt_a1', ids.e3);
    expect(det).toMatchObject({ score: 80, status: 'submitted', canAcknowledge: true, canDispute: true, ani: '•••• 0001' });  // masked on the desk (F-1b D1: last four digits)
    expect(det.sections[1].questions.map((x) => x.value)).toEqual([3, 5, 'yes']);
    expect(JSON.stringify(det)).not.toMatch(/rel_path|object_key|recording/);
    const ack = await qm.deskAcknowledge('qmt_a1', ids.e3);
    expect(ack).toMatchObject({ status: 'acknowledged', canAcknowledge: false, canDispute: false });
    await expectErr(qm.deskAcknowledge('qmt_a1', ids.e3), 409, 'BAD_STATUS');
    await expectErr(qm.deskDispute('qmt_a1', ids.e3, { reason: 'late' }), 409, 'BAD_STATUS');
    await expectErr(qm.updateEvaluation(U.sup, ids.e3, { overallComment: 'changed' }), 409, 'EDIT_LOCKED');
    expect((await audits(ids.e3)).map((r) => [r.action, r.actor, r.actor_role]).at(-1)).toEqual(['QM_EVALUATION_ACKNOWLEDGED', 'qmt_a1', 'agent']);
  });

  it('dispute once; answered once by a queue supervisor; "Change the score" reworks the answers', async () => {
    await expectErr(qm.deskDispute('qmt_a2', ids.e2, { reason: '' }), 400, 'INVALID');
    const dsp = await qm.deskDispute('qmt_a2', ids.e2, { reason: 'Identity was verified by the IVR' });
    expect(dsp).toMatchObject({ status: 'disputed', dispute: { reason: 'Identity was verified by the IVR', reply: null }, canDispute: false });
    await expectErr(qm.deskDispute('qmt_a2', ids.e2, { reason: 'again' }), 409, 'DISPUTE_EXISTS');
    // While disputed only the reply changes the score: a plain edit is refused, also for an admin.
    await expectErr(qm.updateEvaluation(U.sup, ids.e2, { overallComment: 'changed' }), 409, 'DISPUTE_OPEN');
    await expectErr(qm.updateEvaluation(U.admin, ids.e2, { overallComment: 'changed', reason: 'Calibration' }), 409, 'DISPUTE_OPEN');
    const pending = await qm.getEvaluation(U.sup, ids.e2);
    expect(pending).toMatchObject({ disputeOpen: true, can: { reply: true } });
    await expectErr(qm.replyDispute(U.view, ids.e2, { reply: 'no', outcome: 'score_stays' }), 403, 'NO_PERMISSION');
    await expectErr(qm.replyDispute(U.other, ids.e2, { reply: 'no', outcome: 'score_stays' }), 404);
    await expectErr(qm.replyDispute(U.sup, ids.e2, { reply: 'x', outcome: 'change_score' }), 400, 'INVALID');
    const rep = await qm.replyDispute(U.sup, ids.e2, { reply: 'Agreed, the IVR checked the ID.', outcome: 'change_score', answers: ANS('yes', 'yes', 5, 10) });
    expect(rep).toMatchObject({ status: 'dispute_answered', score: 100, criticalFail: false,
      dispute: { outcome: 'score_changed', oldScore: 0, newScore: 100, repliedBy: 'qmt_sup' } });
    await expectErr(qm.replyDispute(U.sup, ids.e2, { reply: 'again', outcome: 'score_stays' }), 409, 'BAD_STATUS');
    const log = await audits(ids.e2);
    expect(log.map((r) => r.action)).toEqual(['QM_EVALUATION_SUBMITTED', 'QM_EVALUATION_DISPUTED', 'QM_DISPUTE_ANSWERED']);
    expect(log[2]).toMatchObject({ old_value: { score: 0 }, new_value: { outcome: 'score_changed', score: 100 } });
    expect(JSON.stringify(log)).not.toContain('IVR');                           // dispute texts stay out of the log
    const desk = await qm.deskDetail('qmt_a2', ids.e2);
    expect(desk.dispute).toMatchObject({ reply: 'Agreed, the IVR checked the ID.', outcome: 'score_changed' });
    expect(desk.dispute).not.toHaveProperty('repliedBy');
  });

  it('recording cleaned up: the evaluation stays, recording shows "deleted"', async () => {
    await q(`INSERT INTO call_recordings (call_uuid, queue_name, rel_path, size_bytes) VALUES ($1, $2, $3, 100)`, [CALL(1), Q1, `cc/${CALL(1)}.wav`]);
    expect((await qm.getEvaluation(U.sup, ids.e1)).recording.status).toBe('available');
    await q(`UPDATE call_recordings SET deleted_at = now(), delete_reason = 'expired' WHERE call_uuid = $1`, [CALL(1)]);
    expect((await qm.getEvaluation(U.sup, ids.e1))).toMatchObject({ score: 83.5, recording: { status: 'deleted', availableUntil: null } });
  });

  it('Call History rows carry the quality object (one query, scope respected)', async () => {
    const { supervisorCallHistory } = await import('../../../controllers/historyController.js');
    const hist = (user, query = {}) => new Promise((resolve, reject) => {
      supervisorCallHistory({ query: { start_date: '2026-11-01', end_date: '2026-11-15', limit: '50', ...query }, user }, { json: resolve }).catch(reject);
    });
    const tok = (k) => ({ id: ids[k], role: U[k].role, username: U[k].username, permissions: U[k].permissions });
    const rows = (await hist(tok('sup'))).data.filter((r) => r.call_uuid.startsWith('9a000000-'));
    const by = Object.fromEntries(rows.map((r) => [r.call_uuid, r.quality]));
    expect(by[CALL(1)]).toMatchObject({ evaluation: { id: ids.e1, status: 'submitted', score: 83.5 }, canEvaluate: false, reason: 'already_scored' });
    expect(by[CALL(4)]).toEqual({ evaluation: null, canEvaluate: false, reason: 'not_your_queue' });
    expect(by[CALL(5)].reason).toBe('own_call');
    expect(by[CALL(6)].reason).toBe('not_answered');
    expect(by[CALL(7)]).toEqual({ evaluation: null, canEvaluate: true, reason: null });
    const viewer = (await hist(tok('view'))).data.find((r) => r.call_uuid === CALL(7));
    expect(viewer.quality.reason).toBe('no_permission');
    const scored = (await hist(tok('sup'), { evaluation: 'scored' })).data.map((r) => r.call_uuid).filter((u) => u.startsWith('9a000000-'));
    expect(scored.sort()).toEqual([CALL(1), CALL(2), CALL(3)]);
    const other = (await hist(tok('other'), { evaluation: 'scored' })).data.filter((r) => r.call_uuid.startsWith('9a000000-'));
    expect(other).toEqual([]);
  });

  it('report figures match SQL on the seeded data; supervisors see their queues only; CSV guard', async () => {
    // one more evaluation in the support queue (by the support supervisor) and a critical fail in sales
    const e4 = await qm.createEvaluation(U.other, { callUuid: CALL(4), answers: [{ questionId: 'q1', value: 'no' }], submit: true, overallComment: 'Rude' });
    expect(e4).toMatchObject({ formName: 'QMT Default', score: 0, criticalFail: false });
    const e8 = await qm.createEvaluation(U.sup, { callUuid: CALL(8), answers: [...ANS('yes', 'no', 4, 8), { questionId: 'r3', value: 'yes' }], submit: true, overallComment: 'ID' });
    expect(e8).toMatchObject({ score: 0, criticalFail: true });
    const range = { start_date: '2026-11-02', end_date: '2026-11-15' };
    const rep = await qm.qualityReport(U.admin, { ...range, queue: '' });
    const mine = (r) => r.filter((x) => x.agentId?.toLowerCase().startsWith('qmt_') || x.queue?.startsWith('qm_'));
    // the same numbers straight from SQL
    const [s] = await q(`SELECT count(*)::int AS n, round(avg(score), 1)::float AS avg, count(*) FILTER (WHERE critical_fail)::int AS cf
       FROM qm_evaluations WHERE deleted_at IS NULL AND status <> 'draft' AND queue_name IN ($1, $2)`, [Q1, Q2]);
    expect(s).toEqual({ n: 5, avg: 52.7, cf: 1 });                                 // 83.5, 100 (changed after dispute), 80, 0, 0 (critical)
    const agents = mine(rep.byAgent);
    expect(agents.map((a) => [a.agentId, a.answered, a.scored, a.average, a.criticalFails, a.disputes])).toEqual([
      ['qmt_a2', 3, 3, 33.3, 1, 1],                                                // 100, 0, 0
      ['qmt_a1', 2, 2, 81.8, 0, 0],                                                // (83.5 + 80) / 2 = 81.75
      ['qmt_a3', 1, 0, null, 0, 0],                                                // Kiran T: answered, not scored
      ['QMT_SUP', 1, 0, null, 0, 0],
    ]);
    expect(agents.find((a) => a.agentId === 'qmt_a3').agentName).toBe('Kiran T');
    expect(mine(rep.byQueue).map((x) => [x.queue, x.answered, x.scored, x.average, x.criticalFails]))
      .toEqual([['qm_support@test', 1, 1, 0, 0], ['qm_sales@test', 6, 4, 65.9, 1]]);    // (83.5 + 100 + 80 + 0) / 4 = 65.875
    expect(rep.weeks).toEqual([
      { weekStart: '2026-11-02', scored: 2, average: 91.8, low: true },             // 83.5, 100
      { weekStart: '2026-11-09', scored: 3, average: 26.7, low: true },             // 80, 0, 0
    ]);
    const weak = rep.weakestQuestions.filter((w) => w.formName.startsWith('QMT'));
    expect(weak[0]).toEqual({ questionText: 'Polite', formId: ids.defForm, formName: 'QMT Default', answered: 1, marksPct: 0 });
    const [vi] = await q(`SELECT round(avg(a.fraction) * 100, 1)::float AS pct, count(*)::int AS n FROM qm_answers a
      JOIN qm_evaluations e ON e.id = a.evaluation_id WHERE a.question_text = 'Verified identity' AND a.fraction IS NOT NULL
       AND e.deleted_at IS NULL AND e.status <> 'draft'`);
    expect(weak.find((w) => w.questionText === 'Verified identity')).toMatchObject({ answered: vi.n, marksPct: vi.pct });
    expect(rep.kpis).toMatchObject({ disputes: 1, disputesOpen: 0 });
    // supervisor: own queue only; filter by form
    const sup = await qm.qualityReport(U.sup, range);
    expect(sup.byQueue.map((x) => x.queue)).toEqual(['qm_sales@test']);
    expect(sup.kpis).toMatchObject({ scored: 4, answeredCalls: 6, scoredPct: 66.7, averageScore: 65.9, criticalFails: 1, criticalFailPct: 25 });
    expect((await qm.qualityReport(U.sup, { ...range, queue: Q2 })).kpis.scored).toBe(0);
    expect((await qm.qualityReport(U.admin, { ...range, formId: String(ids.defForm) })).kpis.scored).toBe(1);
    await expectErr(qm.qualityReport(U.sup, { start_date: '2026-11-20', end_date: '2026-11-01' }), 400, 'INVALID');
    const { toCsv } = await import('../../../utils/csv.js');
    expect(toCsv(['questionText'], [{ questionText: '=HYPERLINK("x")' }])).toBe(`questionText\n"'=HYPERLINK(""x"")"`);
  });

  it('delete: admin only with a reason (soft); the call can then be scored again; lists hide it', async () => {
    await expectErr(qm.deleteEvaluation(U.sup, ids.e3, {}), 403, 'NO_PERMISSION');
    await expectErr(qm.deleteEvaluation(U.admin, ids.e3, {}), 400, 'REASON_REQUIRED');
    await qm.deleteEvaluation(U.admin, ids.e3, { reason: 'Wrong call' });
    await expectErr(qm.getEvaluation(U.admin, ids.e3), 404);
    expect((await q(`SELECT deleted_by, delete_reason FROM qm_evaluations WHERE id = $1`, [ids.e3]))[0]).toEqual({ deleted_by: 'qmt_admin', delete_reason: 'Wrong call' });
    expect((await audits(ids.e3)).at(-1)).toMatchObject({ action: 'QM_EVALUATION_DELETED', new_value: { reason: 'Wrong call' } });
    await expectErr(qm.deskDetail('qmt_a1', ids.e3), 404);
    expect((await qm.listEvaluations(U.admin, { agent: 'qmt_a1' })).data.map((e) => e.id)).toEqual([ids.e1]);
    expect((await qm.listEvaluations(U.other, {})).data.every((e) => e.queue === Q2)).toBe(true);
    const again = await qm.createEvaluation(U.sup, { callUuid: CALL(3), answers: [] });
    expect(again.status).toBe('draft');
    await qm.deleteEvaluation(U.sup, again.id, {});                              // own draft: discarded
    expect(await q(`SELECT 1 FROM qm_evaluations WHERE id = $1`, [again.id])).toEqual([]);
  });

  it('forms in use are retired, never deleted; retire clears queue mapping and default', async () => {
    await expectErr(qm.deleteForm(U.admin, ids.form), 409, 'FORM_IN_USE');
    const r = await qm.retireForm(U.admin, ids.defForm);
    expect(r).toMatchObject({ status: 'retired', isDefault: false, queues: [] });
    expect(await qm.formForQueue(Q2)).toBeNull();
    await expectErr(qm.createEvaluation(U.other, { callUuid: CALL(4), formId: ids.defForm, answers: [] }), 409, 'FORM_NOT_PUBLISHED');
    const tmp = await qm.createForm(U.admin, { name: 'QMT never used' });
    await qm.deleteForm(U.admin, tmp.id);
    await expectErr(qm.getForm(U.admin, tmp.id), 404);
    // evaluations on the retired form keep working
    expect((await qm.getEvaluation(U.admin, (await q(`SELECT id FROM qm_evaluations WHERE call_uuid = $1`, [CALL(4)]))[0].id)).formName).toBe('QMT Default');
  });

  it('two admins moving queues and the default between forms at the same time: no deadlock, one consistent result', async () => {
    const a = await qm.createForm(U.admin, { name: 'QMT race A' });
    const b = await qm.createForm(U.admin, { name: 'QMT race B' });
    for (let i = 0; i < 8; i += 1) {
      const res = await Promise.allSettled([
        qm.updateForm(U.admin, a.id, { queueIds: [ids.q1, ids.q2], isDefault: true }),
        qm.updateForm(U.admin, b.id, { queueIds: [ids.q2, ids.q1], isDefault: true }),
        qm.retireForm(U.admin, ids.form).catch((e) => (e.code === 'BAD_STATUS' ? null : Promise.reject(e))),
      ]);
      expect(res.filter((r) => r.status === 'rejected').map((r) => r.reason?.code || r.reason?.message)).toEqual([]);
    }
    const defaults = await q(`SELECT id FROM qm_forms WHERE is_default AND retired_at IS NULL`);
    expect(defaults).toHaveLength(1);
    const map = await q(`SELECT DISTINCT form_id FROM qm_form_queues WHERE queue_id = ANY($1::int[])`, [[ids.q1, ids.q2]]);
    expect(map).toHaveLength(1);
    expect(map[0].form_id).toBe(defaults[0].id);
    await qm.deleteForm(U.admin, a.id);
    await qm.deleteForm(U.admin, b.id);
  });
});
