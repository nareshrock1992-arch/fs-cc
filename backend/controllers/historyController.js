import { query } from '../db/pool.js';
import { parsePagination, applyDateRange } from '../utils/queryHelpers.js';
import { recordingSummary } from '../services/recordingService.js';
import { callHistoryQuality, EVALUATE_PERMISSION } from '../services/qmService.js';
import { hasPermission } from '../middleware/auth.js';
import { canSeeCallerId } from '../services/callerMask.js';

// ─────────────────────────────────────────────────────────────────────────────
// Supervisor / Admin history APIs.
//
// Mounted under /api/reports (behind requirePermission('view_reports') in the
// reports router). Unlike the agent-scoped endpoints, staff may filter across
// agents. Reuses the same underlying tables (agent_state_events, calls,
// agent_history) — no duplicate data source.
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/reports/break-history
//   query: page, limit, start_date, end_date, agent, break_code
export async function supervisorBreakHistory(req, res) {
  const { page, limit, offset } = parsePagination(req.query);
  const params = [];
  const conds  = [`e.status = 'On Break'`];

  conds.push(...applyDateRange(req.query, params, 'e.started_at'));

  if (req.query.agent) {
    params.push(String(req.query.agent).trim());
    conds.push(`e.agent_id = $${params.length}`);
  }
  if (req.query.break_code) {
    params.push(String(req.query.break_code).trim().toUpperCase());
    conds.push(`e.break_code = $${params.length}`);
  }

  const where  = `WHERE ${conds.join(' AND ')}`;
  const totalQ = await query(`SELECT COUNT(*)::INT AS total FROM agent_state_events e ${where}`, params);

  params.push(limit, offset);
  const { rows } = await query(
    `SELECT
        e.id, e.agent_id, a.full_name, e.break_code, e.break_name,
        e.started_at, e.ended_at,
        COALESCE(e.duration_seconds,
          CASE WHEN e.ended_at IS NULL
               THEN EXTRACT(EPOCH FROM (now() - e.started_at))::INT END) AS duration_seconds,
        (e.ended_at IS NULL) AS is_open, e.source
       FROM agent_state_events e
       LEFT JOIN agents a ON a.agent_id = e.agent_id
       ${where}
       ORDER BY e.started_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  res.json({ data: rows, page, limit, total: totalQ.rows[0].total });
}

// GET /api/reports/call-history
//   query: page, limit, start_date, end_date, agent, queue, direction,
//          disposition, search
export async function supervisorCallHistory(req, res) {
  const { page, limit, offset } = parsePagination(req.query);
  const params = [];
  const conds  = [];

  conds.push(...applyDateRange(req.query, params, 'c.start_time'));

  if (req.query.agent) {
    params.push(String(req.query.agent).trim());
    conds.push(`c.agent_id = $${params.length}`);
  }
  if (req.query.queue) {
    params.push(String(req.query.queue).trim());
    conds.push(`c.queue_name = $${params.length}`);
  }
  if (req.query.direction && ['inbound', 'outbound'].includes(req.query.direction)) {
    params.push(req.query.direction);
    conds.push(`c.direction = $${params.length}`);
  }
  if (req.query.disposition) {
    params.push(String(req.query.disposition).trim());
    conds.push(`c.disposition = $${params.length}`);
  }
  if (req.query.search && String(req.query.search).trim() !== '') {
    params.push(`%${String(req.query.search).trim()}%`);
    const p = `$${params.length}`;
    // F-1b D1: searching by caller number needs view_caller_id (else digits could be probed one by one).
    conds.push(canSeeCallerId(req.user)
      ? `(c.ani ILIKE ${p} OR c.dnis ILIKE ${p} OR c.call_uuid ILIKE ${p})`
      : `(c.dnis ILIKE ${p} OR c.call_uuid ILIKE ${p})`);
  }

  // M5: may this user play the call's recording? Admins: every queue; supervisors:
  // queues assigned to them (supervisor_queues); nobody else. (UNIQUE call_uuid: no extra rows.)
  const filterParams = params.length;
  const role = req.user?.role;
  params.push(role === 'admin', role === 'supervisor' ? (Number(req.user?.id) || 0) : 0);
  const mayPlay = `($${params.length - 1}::boolean OR EXISTS (SELECT 1 FROM supervisor_queues sq
      JOIN queues sqq ON sqq.id = sq.queue_id WHERE sq.user_id = $${params.length}::int AND sqq.name = c.queue_name))`;
  const recJoin = 'LEFT JOIN call_recordings rec ON rec.call_uuid = c.call_uuid';
  const hasRecording = req.query.hasRecording === '1' || req.query.hasRecording === 'true';
  if (hasRecording) conds.push(`rec.id IS NOT NULL AND rec.deleted_at IS NULL AND ${mayPlay}`);
  // QM1: evaluation=scored|unscored — a submitted (non-draft) evaluation this user may see.
  const scoredSql = `(EXISTS (SELECT 1 FROM qm_evaluations qe WHERE qe.call_uuid = c.call_uuid
      AND qe.deleted_at IS NULL AND qe.status <> 'draft') AND ${mayPlay})`;
  const evFilter = req.query.evaluation === 'scored' || req.query.evaluation === 'unscored' ? req.query.evaluation : null;
  if (evFilter === 'scored') conds.push(scoredSql);
  if (evFilter === 'unscored') conds.push(`NOT ${scoredSql}`);

  const where  = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const totalQ = hasRecording
    ? await query(`SELECT COUNT(*)::INT AS total FROM calls c ${recJoin} ${where}`, [...params])
    : evFilter
      ? await query(`SELECT COUNT(*)::INT AS total FROM calls c ${where}`, [...params])
      : await query(`SELECT COUNT(*)::INT AS total FROM calls c ${where}`, params.slice(0, filterParams));

  // QM1: the latest live evaluation of each call (one LATERAL row, no per-row queries) and
  // whether the call is the signed-in user's own (username = agent id, or the agent on the
  // user's monitor extension). The evaluation is shown only for calls in the user's queues.
  params.push(Number(req.user?.id) || 0);
  const me = `$${params.length}::int`;
  params.push(limit, offset);
  const { rows } = await query(
    `SELECT
        c.call_uuid, c.direction, c.ani, c.cid_name AS caller_name, c.dnis, c.queue_name, c.agent_id,
        c.start_time, c.queue_enter_time, c.agent_answer_time, c.end_time,
        c.wait_seconds, c.talk_seconds, c.abandoned, c.disposition,
        CASE WHEN rec.id IS NOT NULL AND ${mayPlay} THEN json_build_object(
          'id', rec.id, 'duration_s', rec.duration_s, 'size_bytes', rec.size_bytes,
          'legal_hold', rec.legal_hold, 'deleted_at', rec.deleted_at) END AS recording,
        ${mayPlay} AS qm_in_scope,
        ev.id AS qm_ev_id, ev.status AS qm_ev_status, ev.score AS qm_ev_score, ev.critical_fail AS qm_ev_critical,
        ev.evaluator_name AS qm_ev_evaluator, ev.evaluator_id AS qm_ev_evaluator_id,
        (c.agent_id IS NOT NULL AND EXISTS (SELECT 1 FROM users qu LEFT JOIN agents qa ON qa.avaya_extension = qu.monitor_extension
            WHERE qu.id = ${me} AND (lower(qu.username) = lower(c.agent_id) OR lower(qa.agent_id) = lower(c.agent_id)))) AS qm_own_call
       FROM calls c
       ${recJoin}
       LEFT JOIN LATERAL (
         SELECT e.id, e.status, e.score, e.critical_fail, e.evaluator_name, e.evaluator_id
           FROM qm_evaluations e
          WHERE e.call_uuid = c.call_uuid AND e.deleted_at IS NULL
          ORDER BY (e.status <> 'draft') DESC, (e.evaluator_id = ${me}) DESC, e.updated_at DESC
          LIMIT 1) ev ON true
       ${where}
       ORDER BY c.start_time DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  const qmCtx = { canEvaluate: hasPermission(req.user, EVALUATE_PERMISSION), userId: req.user?.id };
  res.json({
    data: rows.map((r) => {
      // eslint-disable-next-line no-unused-vars
      const { qm_in_scope, qm_ev_id, qm_ev_status, qm_ev_score, qm_ev_critical, qm_ev_evaluator, qm_ev_evaluator_id, qm_own_call, ...row } = r;
      return { ...row, recording: recordingSummary(r.recording), quality: callHistoryQuality(r, qmCtx) };
    }),
    page, limit, total: totalQ.rows[0].total,
  });
}
