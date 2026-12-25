import { query } from '../db/pool.js';
import { writeAudit } from './auditService.js';

// ─────────────────────────────────────────────────────────────────────────────
// Owner decision 2026-12-23: an agent who is switched off (agents.active = false) can
// never be Available (or On Break) — on any path, not only in the portal.
//
// API path: agentsController.setAgentStatus refuses with 409 before any FreeSWITCH command.
// Event path (this file): when FreeSWITCH reports a switched-off agent in any status other
// than Logged Out (e.g. someone ran `callcenter_config agent set status … Available` in
// fs_cli), the backend sets the agent Logged Out again with the same command a supervisor
// uses. That command never touches a call: mod_callcenter keeps a bridged call up and only
// stops offering new ones (verified on the lab for F-1a deactivation).
//
// No loops, no command storms:
//   • the correction's own result is a 'Logged Out' event, which needs no correction;
//   • at most one correction per agent is in flight;
//   • at most one correction per agent per COOLDOWN_MS (a script fighting us is logged,
//     not answered with a command flood);
//   • a status reported while a correction is in flight or cooling down is not lost: ONE
//     re-check runs when the cooldown ends (at most one pending per agent; never sooner than
//     MIN_RECHECK_MS; while a command runs, the re-check is only scheduled after it ends) and
//     corrects again if the agent is still switched off;
//   • a command that does not answer within COMMAND_TIMEOUT_MS counts as failed, so an agent
//     is never stuck "in flight" (eslApi itself has no timeout).
// A FreeSWITCH reply starting with -ERR counts as a failed correction (logged and audited).
// A database error never blocks the event (fail open for calls: the existing handling runs).
// ─────────────────────────────────────────────────────────────────────────────

export const COOLDOWN_MS = 5000;
/** A correction command that has not answered by then counts as failed (eslApi has no timeout). */
export const COMMAND_TIMEOUT_MS = 5000;
/** Never re-check sooner than this (no tight timer loop, whatever the clock says). */
export const MIN_RECHECK_MS = 1000;

/**
 * @param {{ setStatus: (agentId:string, status:string)=>Promise<any>, db?: Function,
 *           audit?: Function, now?: ()=>number, log?: Console }} deps
 */
export function createSwitchedOffGuard({ setStatus, db = query, audit = writeAudit, now = Date.now, log = console,
  schedule = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; }, cancel = clearTimeout } = {}) {
  const inFlight = new Set();
  const lastSent = new Map();
  const recheck = new Map();   // agentId → timer: one delayed re-check per agent
  const pendingAfterFlight = new Map();   // agentId → status reported while a command was running

  function scheduleRecheck(agentId, status) {
    if (recheck.has(agentId)) return;
    const wait = Math.max(MIN_RECHECK_MS, COOLDOWN_MS - (now() - (lastSent.get(agentId) ?? now())));
    recheck.set(agentId, schedule(() => {
      recheck.delete(agentId);
      onStatusEvent(agentId, status).catch(() => {});
    }, wait));
  }

  /**
   * Called for every mod_callcenter agent-status-change event, before the status is stored.
   * @returns {Promise<boolean>} true = the agent is switched off and the reported status must
   *   NOT be stored or broadcast (a correction was sent, or one is already pending / cooling down).
   */
  async function onStatusEvent(agentId, status) {
    if (!agentId || !status || status === 'Logged Out') return false;
    let active;
    try {
      const { rows } = await db(`SELECT active FROM agents WHERE agent_id = $1`, [agentId]);
      if (!rows[0]) return false;          // unknown agent: existing handling (unchanged)
      active = rows[0].active;
    } catch (err) {
      log.error?.(`[agents] switched-off check failed for ${agentId}: ${err?.message}`);
      return false;
    }
    if (active !== false) return false;

    // A command is still running: remember the status; the re-check is scheduled when it ends
    // (never a timer that fires while the command is in flight → no polling loop).
    if (inFlight.has(agentId)) { pendingAfterFlight.set(agentId, status); return true; }
    const t = now();
    const last = lastSent.get(agentId);
    if (last != null && t - last < COOLDOWN_MS) {
      log.warn?.(`[agents] ${agentId} is switched off but FreeSWITCH reports "${status}" again; correcting again after the cooldown`);
      scheduleRecheck(agentId, status);
      return true;
    }
    inFlight.add(agentId);
    lastSent.set(agentId, t);
    try {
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
      } catch (err) {
        result = 'failed';
        log.error?.(`[agents] could not set switched-off ${agentId} Logged Out: ${err?.message}`);
      }
      if (result === 'ok') log.warn?.(`[agents] ${agentId} is switched off: FreeSWITCH reported "${status}", set Logged Out again`);
      try {
        await audit({ actor: 'system', actorRole: 'system', action: 'AGENT_STATUS_CORRECTED', entityType: 'agent',
          entityId: agentId, oldValue: { status }, newValue: { status: 'Logged Out', reason: 'agent_switched_off', result } });
      } catch { /* best effort */ }
    } finally {
      inFlight.delete(agentId);
      if (pendingAfterFlight.has(agentId)) {
        const later = pendingAfterFlight.get(agentId);
        pendingAfterFlight.delete(agentId);
        scheduleRecheck(agentId, later);
      }
    }
    return true;
  }

  return { onStatusEvent, _reset: () => { inFlight.clear(); lastSent.clear(); pendingAfterFlight.clear(); for (const t of recheck.values()) cancel(t); recheck.clear(); } };
}
