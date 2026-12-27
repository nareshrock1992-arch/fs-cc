import { query } from '../db/pool.js';
import { writeAudit } from './auditService.js';
import { COOLDOWN_MS, COMMAND_TIMEOUT_MS } from './switchedOffGuard.js';

// ─────────────────────────────────────────────────────────────────────────────
// 0d D-S6 (§2a.5): when an agent's desk session is ended while an offer rings, the ended
// desk declines it, but mod_callcenter may still put the agent On Break (max-no-answer).
// The backend then corrects ONCE to Logged Out (the status D-S4 already set) — same
// command and the same no-storm rules as switchedOffGuard.js:
//   • only agents with no open desk session whose session ended within JUST_ENDED_MINUTES
//     by someone, by the maximum or by a cut-off (end_kind ended / expired / revoked);
//     everyone else is untouched;
//   • never when the On Break came from a staff action (supervisor PUT /agents/:id/status):
//     noteStaffStatus() is called by that API BEFORE its FreeSWITCH command (the event can
//     arrive before the API writes its state-log row), and its 'manual' On Break row within
//     the window is checked as well;
//   • at most one correction in flight per agent; at most one per agent per window
//     (a second On Break later is stored as reported — it is then a real choice);
//   • a command that does not answer in COMMAND_TIMEOUT_MS or answers -ERR counts as failed;
//   • a database error never blocks the event (the existing handling runs).
// In memory (single backend process, see loginSessionService.js). Lab check required (brief §2a.5).
// ─────────────────────────────────────────────────────────────────────────────

export const JUST_ENDED_MINUTES = 5;

export const JUST_ENDED_SQL = `
  SELECT EXISTS (SELECT 1 FROM login_sessions l
                  WHERE l.agent_pk = a.id AND l.kind = 'agent' AND l.end_kind IN ('ended', 'expired', 'revoked')
                    AND l.ended_at > now() - make_interval(mins => $2::int)) AS just_ended,
         EXISTS (SELECT 1 FROM login_sessions l
                  WHERE l.agent_pk = a.id AND l.kind = 'agent' AND l.ended_at IS NULL) AS has_open,
         EXISTS (SELECT 1 FROM agent_state_log g
                  WHERE g.agent_id = a.agent_id AND g.status = 'On Break' AND g.reason = 'manual'
                    AND g.changed_at > now() - make_interval(mins => $2::int)) AS staff_break
    FROM agents a WHERE a.agent_id = $1`;

// agentId → time a staff member set this agent's status through the API (see header).
const staffActions = new Map();
/** Called by the supervisor status API before its FreeSWITCH command. */
export function noteStaffStatus(agentId, at = Date.now()) {
  if (agentId) staffActions.set(agentId, at);
}

export function createSessionEndGuard({ setStatus, db = query, audit = writeAudit, now = Date.now, log = console,
  schedule = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; }, cancel = clearTimeout,
  windowMs = JUST_ENDED_MINUTES * 60_000, staff = staffActions } = {}) {
  const inFlight = new Set();
  const corrected = new Map();   // agentId → time of the one correction
  const keepMs = Math.max(windowMs, COOLDOWN_MS);

  /** Forget entries older than the window, so the maps never grow with every agent ever ended. */
  function prune(t) {
    for (const [k, at] of corrected) if (t - at >= keepMs) corrected.delete(k);
    for (const [k, at] of staff) if (t - at >= windowMs) staff.delete(k);
  }

  /**
   * Called for every agent-status-change event (after the switched-off guard).
   * @returns {Promise<boolean>} true = do not store the reported On Break (a correction was sent
   *   successfully, or one is running); false = existing handling.
   */
  async function onStatusEvent(agentId, status) {
    if (!agentId || status !== 'On Break') return false;
    if (inFlight.has(agentId)) return true;
    prune(now());
    if (corrected.has(agentId)) return false;   // once per window
    if (staff.has(agentId)) return false;       // a supervisor chose this status
    let row;
    try {
      ({ rows: [row] } = await db(JUST_ENDED_SQL, [agentId, Math.ceil(windowMs / 60_000)]));
    } catch (err) {
      log.error?.(`[sessions] just-ended check failed for ${agentId}: ${err?.message}`);
      return false;
    }
    if (!row || !row.just_ended || row.has_open || row.staff_break) return false;
    if (inFlight.has(agentId)) return true;
    inFlight.add(agentId);
    corrected.set(agentId, now());
    let result = 'ok';
    try {
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = schedule(() => reject(new Error(`no answer from FreeSWITCH within ${COMMAND_TIMEOUT_MS} ms`)), COMMAND_TIMEOUT_MS);
      });
      let reply;
      try { reply = await Promise.race([setStatus(agentId, 'Logged Out'), timeout]); }
      finally { cancel(timer); }
      if (typeof reply === 'string' && reply.startsWith('-ERR')) throw new Error(reply.trim());
      log.warn?.(`[sessions] ${agentId}: desk session just ended, FreeSWITCH set On Break — set Logged Out again`);
    } catch (err) {
      result = 'failed';
      log.error?.(`[sessions] could not set ${agentId} Logged Out after the session end: ${err?.message}`);
    } finally {
      inFlight.delete(agentId);
    }
    try {
      await audit({ actor: 'system', actorRole: 'system', action: 'AGENT_STATUS_CORRECTED', entityType: 'agent',
        entityId: agentId, oldValue: { status }, newValue: { status: 'Logged Out', reason: 'session_ended', result } });
    } catch { /* best effort */ }
    return result === 'ok';
  }

  return { onStatusEvent, _size: () => corrected.size, _reset: () => { inFlight.clear(); corrected.clear(); staff.clear(); } };
}
