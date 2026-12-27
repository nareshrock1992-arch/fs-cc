import crypto from 'node:crypto';
import net from 'node:net';
import { pool, query } from '../db/pool.js';
import { COMMAND_TIMEOUT_MS } from './switchedOffGuard.js';
import { config } from '../config/index.js';
import { writeAudit, writeAuditStrict } from './auditService.js';
import { revokeSockets } from './socketRegistry.js';
import { getTicketStore } from './relayTicketStore.js';
import { getPhonePresence } from './phonePresenceService.js';
import { getSipRelay } from './sipRelayService.js';
import { closeLoginPeriodTx } from './agentSessionService.js';
import { modeAllowsWebrtc } from '../utils/telephony.js';
import { REASON_BY_END_KIND, AGENT_CALL_STATES, isSid } from './principalService.js';

// ─────────────────────────────────────────────────────────────────────────────
// 0d PR 1 — sign-in sessions (table login_sessions, migration 029).
// Brief: FS-ENGINEERING/feature-briefs/fscc-0d-sessions-revocation.md (§2a wins over §2, §8 = contract).
//
//   create        sign-in: session row + SIGN_IN / AGENT_SIGN_IN audit in ONE transaction;
//                 an insert error fails the sign-in (no untracked token)          §2.2
//   end           one row, all of a person's rows, or all but one; reason + who   §2.4
//                 → sockets of each sid disconnected, unused relay tickets revoked,
//                   the browser phone of that sid closed (after its call)         §2a.1-2
//   D-S4          agent: on the step "≥1 open desk session → 0" the agent is set Logged Out
//                 (bookkeeping in the ending transaction, FreeSWITCH after commit) §2a.6
//   jobs          every 10 min expired / idle; daily history clean-up            §2.12
//
// Lock order (§2.13): per-agent advisory lock → users | agents row → login_sessions rows.
// One retry on a deadlock (40P01). The check of every request is in principalService.js.
// Tokens and password / PIN hashes are never stored, logged or audited here.
//
// SINGLE BACKEND PROCESS (assumption of PR 1): the after-commit steps reach only what lives in
// THIS process — the Socket.IO sockets (socketRegistry.js), the relay sessions and unused relay
// tickets (sipRelayService.js / relayTicketStore.js, in memory) and the D-S6 guard
// (sessionEndGuard.js, in memory). The database rows and the per-request check are correct for
// any number of processes; a second backend process would NOT get the socket / phone / ticket
// effects of an end made here. Running more than one process needs a shared bus first.
// ─────────────────────────────────────────────────────────────────────────────

export const END_KINDS = ['logout', 'ended', 'expired', 'idle', 'revoked', 'renewed'];
/** Default cap for a phone that finishes a call after its session ended (relay). */
export const JOB_INTERVAL_MS = 10 * 60_000;
export const CLEANUP_INTERVAL_MS = 24 * 3600_000;

const DEFAULTS = { staffMaxHours: 8, agentMaxHours: 12, idleMinutes: 30, historyDays: 90 };
/** Session limits from config (validated there), with safe defaults if absent. */
export function sessionLimits() { return { ...DEFAULTS, ...(config.sessions || {}) }; }

// ── Small helpers ────────────────────────────────────────────────────────────

/** Client address for the row: a valid IP or null (an INET cast must never fail a sign-in). */
export function cleanIp(v) {
  if (typeof v !== 'string') return null;
  const ip = v.trim();
  return net.isIP(ip) ? ip : null;
}
const clip = (v, n) => (typeof v === 'string' && v ? v.slice(0, n) : null);
export const requestIp = (req) => cleanIp(req?.ip || req?.socket?.remoteAddress || '');

/**
 * Approximate browser / OS / device from a User-Agent (0d §2.1 — in-house, no package).
 * Labels only; never used for a security decision.
 */
export function parseUserAgent(ua) {
  const s = typeof ua === 'string' ? ua : '';
  if (!s) return { browser: null, os: null, device: null };
  let browser = 'Other';
  if (/Edg(e|A|iOS)?\//.test(s)) browser = 'Edge';
  else if (/OPR\/|Opera/.test(s)) browser = 'Opera';
  else if (/SamsungBrowser\//.test(s)) browser = 'Samsung Internet';
  else if (/Firefox\/|FxiOS\//.test(s)) browser = 'Firefox';
  else if (/Chrome\/|CriOS\//.test(s)) browser = 'Chrome';
  else if (/Safari\//.test(s) && /Version\//.test(s)) browser = 'Safari';
  let os = 'Other';
  if (/Windows NT/.test(s)) os = 'Windows';
  else if (/iPhone|iPad|iPod/.test(s)) os = 'iOS';
  else if (/Android/.test(s)) os = 'Android';
  else if (/CrOS/.test(s)) os = 'ChromeOS';
  else if (/Mac OS X|Macintosh/.test(s)) os = 'macOS';
  else if (/Linux/.test(s)) os = 'Linux';
  let device = 'Desktop';
  if (/iPad|Tablet/.test(s) || (/Android/.test(s) && !/Mobile/.test(s))) device = 'Tablet';
  else if (/Mobi|iPhone|iPod/.test(s)) device = 'Mobile';
  return { browser, os, device };
}

/** Run fn(client) in one transaction; retried once on a deadlock (40P01). */
export async function withTransaction(fn, { db = pool, retries = 1 } = {}) {
  for (let attempt = 0; ; attempt++) {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (err?.code === '40P01' && attempt < retries) {
        console.warn('[sessions] deadlock, retrying once');
        continue;
      }
      throw err;
    } finally {
      client.release();
    }
  }
}

const hoursFromNow = (h, now = Date.now()) => new Date(now + Math.round(h * 3600_000));

function sessionRowValues(req) {
  const ua = clip(req?.headers?.['user-agent'], 512);
  const { browser, os, device } = parseUserAgent(ua);
  return { ip: requestIp(req), ua, browser, os, device };
}

// ── Sign-in ──────────────────────────────────────────────────────────────────

/**
 * §8 Renew: inside the sign-in transaction, end the person's OLD session (the in-place
 * sign-in sent its current token) with end_kind 'renewed' — only when it is that person's,
 * still open and not past its maximum (staff: not idle either). No D-S4 (the person stays
 * signed in). Returns the old sid when it was renewed, else null (normal sign-in).
 */
async function renewOld(client, { personCol, personId, oldSid, newSid, actor, actorRole, entityType, staff }) {
  if (!isSid(oldSid) || oldSid === newSid) return null;
  const { rows } = await client.query(
    `UPDATE login_sessions SET ended_at = now(), end_kind = 'renewed', ended_by = $3, end_reason = 'renewed'
      WHERE sid = $1::uuid AND ${personCol} = $2 AND ended_at IS NULL AND expires_at > now()
        ${staff ? 'AND last_active_at > now() - make_interval(mins => $4::int)' : ''}
      RETURNING sid`,
    staff ? [oldSid, personId, clip(actor, 128), sessionLimits().idleMinutes] : [oldSid, personId, clip(actor, 128)]);
  if (!rows[0]) return null;
  await writeAuditStrict(client, { actor, actorRole, action: 'SESSION_RENEWED', entityType, entityId: actor,
    newValue: { old_sid: oldSid, sid: newSid } });
  return oldSid;
}

/**
 * After a renew commit: the old sid's live connections re-authenticate with the new token
 * ('client:revoked' { code: 'session_renewed' }, no disconnect); for agents the browser phone
 * and unused tickets move to the new sid — the relay keeps running, calls are untouched.
 */
function afterRenew(oldSid, newSid, agentId = null) {
  try { revokeSockets({ sid: oldSid }, 'renewed', { code: 'session_renewed' }); } catch (e) { console.error('[sessions] renew socket notice failed:', e.message); }
  if (!agentId || !modeAllowsWebrtc(config.telephony?.mode)) return;
  try {
    getTicketStore(config.telephony.ticketTtlMs).moveSid(oldSid, newSid);
    getSipRelay()?.moveSession?.(oldSid, newSid);
  } catch (e) { console.error('[sessions] renew phone move failed:', e.message); }
}

/**
 * Staff (portal) sign-in session: row + SIGN_IN audit in one transaction.
 * @returns {Promise<{ sid: string, expiresAt: Date }>}  throws if the row cannot be written
 */
export async function createStaffSession(user, req, { db = pool, now = Date.now(), renewFrom = null } = {}) {
  const sid = crypto.randomUUID();
  const expiresAt = hoursFromNow(sessionLimits().staffMaxHours, now);
  const v = sessionRowValues(req);
  const renewedFrom = await withTransaction(async (client) => {
    await client.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [user.id]);   // lock order: person → sessions
    await client.query(
      `INSERT INTO login_sessions (sid, kind, user_id, app, expires_at, ip, user_agent, browser, os, device)
       VALUES ($1, 'staff', $2, 'portal', $3, $4::inet, $5, $6, $7, $8)`,
      [sid, user.id, expiresAt, v.ip, v.ua, v.browser, v.os, v.device]);
    await writeAuditStrict(client, { actor: user.username, actorRole: user.role, action: 'SIGN_IN', entityType: 'user',
      entityId: user.username, newValue: { ip: v.ip, sid, browser: v.browser, os: v.os, device: v.device } });
    return renewOld(client, { personCol: 'user_id', personId: user.id, oldSid: renewFrom, newSid: sid,
      actor: user.username, actorRole: user.role, entityType: 'user', staff: true });
  }, { db });
  if (renewedFrom) afterRenew(renewedFrom, sid);
  return { sid, expiresAt, renewedFrom };
}

/**
 * Agent desk sign-in session: row + AGENT_SIGN_IN audit in one transaction.
 * @param {{ id:number, agent_id:string }} agent
 */
export async function createAgentSession(agent, req, { db = pool, now = Date.now(), renewFrom = null } = {}) {
  const sid = crypto.randomUUID();
  const expiresAt = hoursFromNow(sessionLimits().agentMaxHours, now);
  const v = sessionRowValues(req);
  const renewedFrom = await withTransaction(async (client) => {
    await client.query(`SELECT id FROM agents WHERE id = $1 FOR UPDATE`, [agent.id]);
    await client.query(
      `INSERT INTO login_sessions (sid, kind, agent_pk, app, expires_at, ip, user_agent, browser, os, device)
       VALUES ($1, 'agent', $2, 'desk', $3, $4::inet, $5, $6, $7, $8)`,
      [sid, agent.id, expiresAt, v.ip, v.ua, v.browser, v.os, v.device]);
    await writeAuditStrict(client, { actor: agent.agent_id, actorRole: 'agent', action: 'AGENT_SIGN_IN', entityType: 'agent',
      entityId: agent.agent_id, newValue: { ip: v.ip, sid, browser: v.browser, os: v.os, device: v.device } });
    return renewOld(client, { personCol: 'agent_pk', personId: agent.id, oldSid: renewFrom, newSid: sid,
      actor: agent.agent_id, actorRole: 'agent', entityType: 'agent', staff: false });
  }, { db });
  if (renewedFrom) afterRenew(renewedFrom, sid, agent.agent_id);
  return { sid, expiresAt, renewedFrom };
}

// ── Ending ───────────────────────────────────────────────────────────────────

/**
 * Which rows to end (open rows of this person only):
 *   { sids: [...] }        these sessions
 *   { all: true }          every open row
 *   { exceptSid }          with all: every open row but this one (own password reset, end others)
 */
/** B3: the expiry / idle condition, re-checked in the locked ending UPDATE (agents). */
function lapseFilter(lapse, firstParam) {
  if (lapse === 'expired') return { sql: ' AND expires_at <= now()', params: [] };
  if (lapse !== 'idle') return { sql: '', params: [] };
  const m = firstParam;
  return {
    sql: ` AND last_active_at <= now() - make_interval(mins => $${m}::int)
           AND EXISTS (SELECT 1 FROM agents a WHERE a.id = login_sessions.agent_pk AND a.status = 'Logged Out'
                         AND COALESCE(a.state, '') <> ALL($${m + 1}::text[])
                         AND NOT EXISTS (SELECT 1 FROM calls c WHERE c.agent_id = a.agent_id AND c.end_time IS NULL
                                           AND c.start_time > now() - interval '6 hours'))`,
    params: [sessionLimits().idleMinutes, AGENT_CALL_STATES],
  };
}

function targetFilter(target, firstParam) {
  if (Array.isArray(target?.sids)) {
    return { sql: ` AND sid = ANY($${firstParam}::uuid[])`, params: [target.sids.filter(isSid)] };
  }
  if (target?.all) {
    return isSid(target.exceptSid)
      ? { sql: ` AND sid <> $${firstParam}::uuid`, params: [target.exceptSid] }
      : { sql: '', params: [] };
  }
  throw new Error('end target must be { sids } or { all }');
}

function checkEnd({ endKind }) {
  if (!END_KINDS.includes(endKind)) throw new Error(`invalid end kind: ${endKind}`);
}

const END_SET = `ended_at = now(), end_kind = $2, ended_by = $3, ended_by_ip = $4::inet, end_reason = $5`;
const endParams = ({ endKind, endedBy, endedByIp, endReason }) =>
  [endKind, clip(endedBy, 128) ?? 'system', cleanIp(endedByIp ?? ''), clip(endReason, 200)];

/** §2.11: SESSION_ENDED for cut-offs and ends by someone (sign-out has its own SIGN_OUT, jobs SESSION_EXPIRED). */
async function auditEnded(entityType, entityId, sids, end, extra = {}) {
  if (!sids.length || end.audit === false || ['logout', 'expired', 'idle'].includes(end.endKind)) return;
  await writeAudit({ actor: clip(end.endedBy, 128) ?? 'system', actorRole: end.actorRole ?? 'system', action: 'SESSION_ENDED',
    entityType, entityId, newValue: { sids, count: sids.length, end_kind: end.endKind, reason: clip(end.endReason, 200), ...extra } });
}

/** Sockets of sessions that were removed with their person (delete: rows cascade). */
export function revokeSessionSockets(sids, endKind = 'revoked') { afterEndSockets(sids || [], endKind, null); }

/** After commit: live connections of each ended sid (§2.4). */
function afterEndSockets(sids, endKind, endedBy) {
  const reason = REASON_BY_END_KIND[endKind];
  for (const sid of sids) {
    try { revokeSockets({ sid }, reason, { endedBy }); } catch (e) { console.error('[sessions] socket revoke failed:', e.message); }
  }
}

/**
 * End staff sessions of one user. Lock order users row → login_sessions.
 * @returns {Promise<string[]>} the sids that were open and are now ended (idempotent)
 */
export async function endStaffSessions(userId, target, end, { db = pool, client = null, lapse = null } = {}) {
  checkEnd(end);
  const run = async (c) => {
    await c.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [userId]);
    const l = (lapse ?? (end.endKind === 'expired' ? 'expired' : null)) === 'expired' ? { sql: ' AND expires_at <= now()', params: [] }
      : lapse === 'idle' ? { sql: ' AND last_active_at <= now() - make_interval(mins => $6::int)', params: [sessionLimits().idleMinutes] }
        : { sql: '', params: [] };
    const f = targetFilter(target, 6 + l.params.length);
    const { rows } = await c.query(
      `UPDATE login_sessions SET ${END_SET}
        WHERE user_id = $1 AND kind = 'staff' AND ended_at IS NULL${l.sql}${f.sql}
        RETURNING sid`, [userId, ...endParams(end), ...l.params, ...f.params]);
    return rows.map((r) => r.sid);
  };
  const sids = client ? await run(client) : await withTransaction(run, { db });
  if (!client) {
    afterEndSockets(sids, end.endKind, end.endedBy);
    await auditEnded('user', end.entityName ?? userId, sids, end);
  }
  return sids;
}

/**
 * End desk sessions of one agent (by agents.agent_id).
 *
 * D-S4 (§2a.6) — `logout`:
 *   'auto' (default)  on the step "≥1 open desk session → 0" the agent is set Logged Out:
 *                     agents row, state log reason `session_ended`, Live Agents period closed
 *                     — all in THIS transaction — then `agent set status … 'Logged Out'`
 *                     after commit (a bridged call continues; no hang-up is ever sent).
 *   'self'            the same, for the agent's own sign-out (state log reason agent_self).
 *   'none'            never touch the status (the caller handles it, e.g. deactivate / delete).
 * Agents with no open rows are never touched. An agent already Logged Out is left alone.
 * `guardLast` (own sign-out, §2a.7): called INSIDE the locked transaction when this end would
 * leave no open desk session, with the transaction client (any query it makes must use that
 * client — no second pool connection while the locks are held); true = refuse (nothing is
 * ended, { refused: true }).
 * `lapse` (job / request-side expiry, §2.12): 'expired' or 'idle' — the condition is checked
 * again UNDER the locks, in the ending UPDATE itself: expired = expires_at passed; idle = no
 * activity for SESSION_IDLE_MINUTES AND the locked agent is Logged Out with no ringing / queue
 * call state and no open call row; plus `hasLiveCall` (the relay's dialogs) after the lock.
 * A candidate that became active in the meantime is not ended.
 *
 * @returns {Promise<{ sids: string[], lastSession: boolean, loggedOut: boolean, agentId: string }>}
 */
export async function endAgentSessions(agentId, target, end, {
  db = pool, logout = 'auto', guardLast = null, lapse = null,
  hasLiveCall = (id) => Boolean(getSipRelay()?.hasLiveDialog?.(id)),
} = {}) {
  checkEnd(end);
  const none = (id) => ({ sids: [], lastSession: false, loggedOut: false, agentId: id });
  const out = await withTransaction(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [agentId]);   // existing per-agent lock
    const { rows: ag } = await c.query(
      `SELECT id, agent_id, status, state FROM agents WHERE agent_id = $1 FOR UPDATE`, [agentId]);
    const agent = ag[0];
    if (!agent) return { sids: [], lastSession: false, loggedOut: false, agentId };
    const { rows: open } = await c.query(
      `SELECT sid FROM login_sessions WHERE agent_pk = $1 AND kind = 'agent' AND ended_at IS NULL FOR UPDATE`, [agent.id]);
    if (guardLast) {
      const openSids = open.map((r) => r.sid);
      const remaining = Array.isArray(target?.sids) ? openSids.filter((s) => !target.sids.includes(s))
        : openSids.filter((s) => s === target?.exceptSid);
      const hits = openSids.length - remaining.length;
      if (hits > 0 && remaining.length === 0 && await guardLast(c)) {
        return { sids: [], lastSession: false, loggedOut: false, agentId: agent.agent_id, refused: true };
      }
    }
    // B3: an idle candidate with a call on the browser phone (relay dialog) is not ended.
    if (lapse === 'idle' && hasLiveCall(agent.agent_id)) return none(agent.agent_id);
    // An 'expired' end only ever ends rows that are past their maximum (also without `lapse`).
    const l = lapseFilter(lapse ?? (end.endKind === 'expired' ? 'expired' : null), 6);
    const f = targetFilter(target, 6 + l.params.length);
    const { rows } = await c.query(
      `UPDATE login_sessions SET ${END_SET}
        WHERE agent_pk = $1 AND kind = 'agent' AND ended_at IS NULL${l.sql}${f.sql}
        RETURNING sid`, [agent.id, ...endParams(end), ...l.params, ...f.params]);
    const sids = rows.map((r) => r.sid);
    const lastSession = open.length >= 1 && sids.length > 0 && open.length - sids.length === 0;
    let loggedOut = false;
    if (lastSession && logout !== 'none' && agent.status !== 'Logged Out') {
      const reason = logout === 'self' ? 'agent_self' : 'session_ended';
      await c.query(
        `UPDATE agents SET status = 'Logged Out', break_code = NULL, break_started_at = NULL, updated_at = now() WHERE id = $1`,
        [agent.id]);
      await c.query(`INSERT INTO agent_state_log (agent_id, status, reason) VALUES ($1,'Logged Out',$2)`, [agentId, reason]);
      await closeLoginPeriodTx(c, agentId, reason);
      loggedOut = true;
    }
    return { sids, lastSession, loggedOut, agentId: agent.agent_id };
  }, { db });

  // B5 order after commit: sockets first, then FreeSWITCH Logged Out (bounded wait), then the
  // phone — Logged Out before the phone closes, so the phone loss never turns into an
  // On Break PHONE_OFFLINE of an agent who is being logged out.
  afterEndSockets(out.sids, end.endKind, end.endedBy);
  if (out.loggedOut) await sendLoggedOut(out.agentId, end);
  afterEndPhone(out.agentId, out.sids, out.lastSession);
  await auditEnded('agent', out.agentId, out.sids, end, { logged_out: out.loggedOut });
  return out;
}

/**
 * An agent was deleted: the desk session rows went with it (ON DELETE CASCADE). Their live
 * connections are disconnected, unused tickets revoked and each sid's phone closed after its
 * call. No FreeSWITCH status is sent (agentsController.deleteAgent: `agent del` only).
 */
export function releaseRemovedAgentSessions(agentId, sids) {
  afterEndSockets(sids || [], 'revoked', null);
  afterEndPhone(agentId, sids || [], true);
}

/** Browser phone of ended desk sessions: unused tickets revoked, relay of that sid closed (after its call). */
function afterEndPhone(agentId, sids, lastSession) {
  if (!sids.length || !modeAllowsWebrtc(config.telephony?.mode)) return;
  const store = getTicketStore(config.telephony.ticketTtlMs);
  const presence = getPhonePresence();
  for (const sid of sids) {
    try {
      store.revokeSid(sid);
      presence?.sessionEnded(agentId, sid, { lastSession });
    } catch (e) { console.error('[sessions] phone close failed:', e.message); }
  }
}

/**
 * D-S4 after commit: FreeSWITCH stops offering calls (same command as F-1a). A failure is
 * logged and audited (the supervisor sees "could not log out in the phone system", PR 2);
 * the database already says Logged Out and the FreeSWITCH echo is a no-op.
 */
async function sendLoggedOut(agentId, end, { timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
  let result = 'ok';
  let error;
  // Loaded when needed: importing this service never opens the FreeSWITCH module.
  const { cc, ccEvents } = await import('./eslService.js');
  let timer;
  try {
    // B5: never wait longer than the other FreeSWITCH commands; no answer = failed (audited).
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer from FreeSWITCH within ${timeoutMs} ms`)), timeoutMs);
      timer.unref?.();
    });
    const reply = await Promise.race([Promise.resolve().then(() => cc.agentSetStatus(agentId, 'Logged Out')), timeout]);
    if (typeof reply === 'string' && reply.startsWith('-ERR')) throw new Error(reply.trim());
  } catch (err) {
    result = 'failed';
    error = String(err?.message || err).slice(0, 200);
    console.error(`[sessions] FreeSWITCH Logged Out failed for ${agentId}: ${error}`);
  } finally { clearTimeout(timer); }
  try { ccEvents?.emit('agent:status', { agentId, status: 'Logged Out' }); } catch { /* ignore */ }
  await writeAudit({ actor: clip(end.endedBy, 128) ?? 'system', actorRole: end.actorRole ?? 'system', action: 'AGENT_LOGGED_OUT',
    entityType: 'agent', entityId: agentId,
    newValue: { status: 'Logged Out', reason: end.endKind === 'logout' ? 'agent_self' : 'session_ended', result, ...(error ? { error } : {}) } });
}

/**
 * §8 Expiry / idle found on a request: end that row at once through the same path as the job
 * (sockets, relay sessionEnded, D-S4 for agents). Idempotent (an already ended row ends
 * nothing and writes no audit). Called fire-and-forget by the middleware and the sockets.
 * @param {{ kind:'staff'|'agent', userId?:number, agentId?:string, sid:string, endKind:'expired'|'idle' }} p
 */
export async function endLapsedSession({ kind, userId, agentId, sid, endKind }) {
  if (!isSid(sid) || !['expired', 'idle'].includes(endKind)) return [];
  const end = { endKind, endedBy: 'system' };
  if (kind === 'agent') {
    const out = await endAgentSessions(agentId, { sids: [sid] }, end, { lapse: endKind });
    await auditExpired(out.sids.map((s) => ({ sid: s, kind: 'agent', person: agentId })), endKind);
    return out.sids;
  }
  const sids = await endStaffSessions(userId, { sids: [sid] }, end, { lapse: endKind });
  await auditExpired(sids.map((s) => ({ sid: s, kind: 'staff', person: String(userId) })), endKind);
  return sids;
}

// ── Checks used outside the request middleware ───────────────────────────────

/** 0d §2a.1: relay upgrade — the ticket's desk session is open (DB error throws → closed). */
export async function isAgentSessionOpen(sid, agentId, db = query) {
  if (!isSid(sid) || typeof agentId !== 'string') return false;
  const { rows } = await db(
    `SELECT 1 FROM login_sessions l JOIN agents a ON a.id = l.agent_pk
      WHERE l.sid = $1 AND a.agent_id = $2 AND l.kind = 'agent' AND l.ended_at IS NULL AND l.expires_at > now()`,
    [sid, agentId]);
  return rows.length > 0;
}

/** 0d §2a.11: recording playback — the ticket's portal session is open. */
export async function isStaffSessionOpen(sid, userId, db = query) {
  if (!isSid(sid) || userId == null) return false;
  const { rows } = await db(
    `SELECT 1 FROM login_sessions
      WHERE sid = $1 AND user_id = $2 AND kind = 'staff' AND ended_at IS NULL AND expires_at > now()`,
    [sid, Number(userId)]);
  return rows.length > 0;
}

// ── Jobs (§2.12) ─────────────────────────────────────────────────────────────

async function auditExpired(rows, kind) {
  for (const r of rows) {
    await writeAudit({ actor: 'system', actorRole: 'system', action: 'SESSION_EXPIRED',
      entityType: r.kind === 'agent' ? 'agent' : 'user', entityId: r.person, newValue: { sid: r.sid, reason: kind } });
  }
}

/**
 * Mark expired and idle sessions (every 10 min). Idempotent (`ended_at IS NULL … RETURNING`).
 * Staff: idle after SESSION_IDLE_MINUTES without activity. Agents: idle only while Logged Out
 * with no call up (§2a.8: no ringing / queue-call state, no open call row, no live relay
 * dialog). Agents go through endAgentSessions (D-S4 for an expired last session, D-S7).
 * A database error skips the run (nobody is ended on a guess).
 */
export async function runSessionJob({ db = query, hasLiveCall = (agentId) => Boolean(getSipRelay()?.hasLiveDialog?.(agentId)) } = {}) {
  const { idleMinutes } = sessionLimits();
  const summary = { expired: 0, idle: 0 };
  try {
    // Staff: one statement each, then live connections.
    for (const [kind, cond] of [['expired', 'l.expires_at <= now()'],
      ['idle', 'l.last_active_at <= now() - make_interval(mins => $2::int)']]) {
      const { rows } = await db(
        `UPDATE login_sessions l SET ended_at = now(), end_kind = $1, ended_by = 'system'
           FROM users u
          WHERE u.id = l.user_id AND l.kind = 'staff' AND l.ended_at IS NULL AND ${cond}
          RETURNING l.sid, 'staff' AS kind, u.username AS person`, kind === 'idle' ? [kind, idleMinutes] : [kind]);
      afterEndSockets(rows.map((r) => r.sid), kind, null);
      await auditExpired(rows, kind);
      summary[kind] += rows.length;
    }
    // Agents: candidates, then per agent through the locked path — the expiry / idle condition
    // is checked again under the locks (B3: lapse), so an agent who became Available or got a
    // call after this SELECT is not ended.
    const { rows: cand } = await db(
      `SELECT l.sid, a.agent_id,
              CASE WHEN l.expires_at <= now() THEN 'expired' ELSE 'idle' END AS kind
         FROM login_sessions l JOIN agents a ON a.id = l.agent_pk
        WHERE l.kind = 'agent' AND l.ended_at IS NULL
          AND (l.expires_at <= now()
               OR (l.last_active_at <= now() - make_interval(mins => $1::int)
                   AND a.status = 'Logged Out' AND COALESCE(a.state, '') <> ALL($2::text[])
                   AND NOT EXISTS (SELECT 1 FROM calls c WHERE c.agent_id = a.agent_id AND c.end_time IS NULL
                                     AND c.start_time > now() - interval '6 hours')))`,
      [idleMinutes, AGENT_CALL_STATES]);
    const byAgent = new Map();
    for (const r of cand) {
      if (r.kind === 'idle' && hasLiveCall(r.agent_id)) continue;   // the browser phone carries a call
      const k = `${r.agent_id}|${r.kind}`;
      if (!byAgent.has(k)) byAgent.set(k, { agentId: r.agent_id, kind: r.kind, sids: [] });
      byAgent.get(k).sids.push(r.sid);
    }
    for (const { agentId, kind, sids } of byAgent.values()) {
      try {
        const res = await endAgentSessions(agentId, { sids }, { endKind: kind, endedBy: 'system' }, { lapse: kind, hasLiveCall });
        await auditExpired(res.sids.map((sid) => ({ sid, kind: 'agent', person: agentId })), kind);
        summary[kind] += res.sids.length;
      } catch (e) { console.error(`[sessions] could not end ${kind} desk session(s) of ${agentId}: ${e.message}`); }
    }
  } catch (err) {
    console.error('[sessions] expiry job skipped (database):', err?.message);
    return { ...summary, skipped: true };
  }
  if (summary.expired || summary.idle) console.log(`[sessions] ended ${summary.expired} expired, ${summary.idle} idle session(s)`);
  return summary;
}

/** Daily: delete ended rows older than SESSION_HISTORY_DAYS. */
export async function runHistoryCleanup({ db = query } = {}) {
  try {
    const { rowCount } = await db(
      `DELETE FROM login_sessions WHERE ended_at IS NOT NULL AND ended_at < now() - make_interval(days => $1::int)`,
      [sessionLimits().historyDays]);
    if (rowCount) console.log(`[sessions] removed ${rowCount} ended session(s) from history`);
    return rowCount ?? 0;
  } catch (err) {
    console.error('[sessions] history clean-up skipped (database):', err?.message);
    return null;
  }
}

let timers = [];
/** Started next to the other background jobs (server.js). */
export function startSessionJobs() {
  stopSessionJobs();
  const every = (fn, ms) => { const t = setInterval(() => { fn().catch(() => {}); }, ms); t.unref?.(); timers.push(t); };
  every(runSessionJob, JOB_INTERVAL_MS);
  every(runHistoryCleanup, CLEANUP_INTERVAL_MS);
  const first = setTimeout(() => { runSessionJob().catch(() => {}); runHistoryCleanup().catch(() => {}); }, 60_000);
  first.unref?.();
  timers.push(first);
}
export function stopSessionJobs() { for (const t of timers) { clearInterval(t); clearTimeout(t); } timers = []; }
