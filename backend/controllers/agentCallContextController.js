import { query } from '../db/pool.js';

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/agent-desk/calls/:callUuid/context   (M8 S1 — caller context on ring)
//
// Read-only "why did they call, how long did they wait" for the call ringing on /
// answered by the signed-in agent: queue, the IVR choices (call_tags, written at
// queue entry so they exist while ringing), queue entry / answer time and the wait.
// No caller number, no notes (the desk already has the number; history is
// /caller-history). Agent JWT only (router.use(requireAgentAuth)).
//
// Scope: the call must have been offered to this agent (agent_history row, written
// at agent-offering, so it exists while ringing) or answered by them (calls.agent_id).
// Anything else — another agent's call or an unknown id — is the same 404, so the
// endpoint never tells whether a call exists.
//
// Choice order: write order (≈ menu order). call_tags has no position column;
// saveCallTags() inserts one row per statement in the order of the event headers, so
// created_at follows the write order; category_key breaks ties (stable order).
// ─────────────────────────────────────────────────────────────────────────────

const CALL_UUID_RE = /^[0-9A-Za-z][0-9A-Za-z_.-]{0,63}$/;

const CONTEXT_SQL = `
  SELECT c.call_uuid, c.queue_name, c.queue_enter_time, c.agent_answer_time,
         COALESCE(q.display_name, c.queue_name) AS queue
    FROM calls c
    LEFT JOIN queues q ON q.name = c.queue_name
   WHERE c.call_uuid = $1
     AND (c.agent_id = $2 OR EXISTS (
            SELECT 1 FROM agent_history ah WHERE ah.call_uuid = c.call_uuid AND ah.agent_id = $2))`;

const CHOICES_SQL = `
  SELECT COALESCE(t.category, t.category_key) AS category, t.value, t.menu_name AS menu
    FROM call_tags t
   WHERE t.call_uuid = $1
   ORDER BY t.created_at, t.category_key`;

export async function agentCallContext(req, res) {
  res.set('Cache-Control', 'no-store');   // also on 400 / 404
  const callUuid = typeof req.params?.callUuid === 'string' ? req.params.callUuid.trim() : '';
  if (!CALL_UUID_RE.test(callUuid)) {
    return res.status(400).json({ error: 'A valid call id is required' });
  }

  const { rows } = await query(CONTEXT_SQL, [callUuid, req.agentId]);
  const call = rows[0];
  if (!call) return res.status(404).json({ error: 'Call not found' });

  const isQueueCall = Boolean(call.queue_name);
  const choices = isQueueCall
    ? (await query(CHOICES_SQL, [callUuid])).rows.map((r) => ({
        category: r.category, value: r.value, menu: r.menu || null,
      }))
    : [];

  const enter = call.queue_enter_time ? new Date(call.queue_enter_time) : null;
  const answer = call.agent_answer_time ? new Date(call.agent_answer_time) : null;
  // Answer before queue entry (clock skew) → unknown, never a fake 0 (AC5).
  const waited = isQueueCall && enter && answer && answer >= enter
    ? Math.round((answer.getTime() - enter.getTime()) / 1000)
    : null;

  res.json({
    call_uuid: call.call_uuid,
    queue: isQueueCall ? (call.queue || null) : null,
    choices,
    queue_enter_time: call.queue_enter_time || null,
    answered_at: call.agent_answer_time || null,
    waited_seconds: waited,
  });
}
