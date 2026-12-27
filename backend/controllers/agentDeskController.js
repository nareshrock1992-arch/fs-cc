import bcrypt from 'bcryptjs';
import jwt    from 'jsonwebtoken';
import { query }      from '../db/pool.js';
import { config }     from '../config/index.js';
import { cc, isConnected } from '../services/eslService.js';
import * as agentSession from '../services/agentSessionService.js';
import { parsePagination, applyDateRange } from '../utils/queryHelpers.js';
import { businessTodayRange } from '../utils/timezone.js';
import { effectiveWebrtc, modeAllowsWebrtc } from '../utils/telephony.js';
import { getTicketStore, ticketHint } from '../services/relayTicketStore.js';
import { getPhonePresence, PHONE_OFFLINE_CODE } from '../services/phonePresenceService.js';
import { getSipRelay } from '../services/sipRelayService.js';
import { slaPct } from '../services/metricsSql.js';
import { writeAudit, staffActor } from '../services/auditService.js';
import { revokeSockets } from '../services/socketRegistry.js';
import { createAgentSession, endAgentSessions, requestIp } from '../services/loginSessionService.js';
import { AUTH_UNAVAILABLE } from '../middleware/auth.js';
import { renewableSid } from './authController.js';

// Browser-phone permission for response bodies (no secrets).
function webrtcInfo(agent) {
  const eff = effectiveWebrtc(agent, config.telephony?.mode);
  return { allowed: eff.allowed };
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/agent-desk/login
// ─────────────────────────────────────────────────────────────────────────────

export async function agentLogin(req, res) {
  const { agent_id, pin } = req.body || {};
  if (!agent_id || !pin) {
    return res.status(400).json({ error: 'agent_id and pin are required' });
  }

  // Case-INSENSITIVE login lookup (trimmed): an agent may type their email-style
  // ID in any casing. The stored agent_id is the canonical FreeSWITCH mod_callcenter
  // agent name and is used verbatim for every downstream operation (JWT, session,
  // ESL, reports) — only the *lookup* is normalized here, never the stored value.
  // A UNIQUE INDEX ON LOWER(agent_id) (migration 009) prevents case-only duplicates;
  // as defence-in-depth we still reject an ambiguous (>1 row) match rather than
  // silently authenticating an arbitrary account.
  const { rows } = await query(
    `SELECT id, agent_id, full_name, avaya_extension, contact, status, state, pin_hash,
            agent_type, webrtc_enabled, active
     FROM agents WHERE LOWER(agent_id) = LOWER($1) AND active = true`,
    [String(agent_id).trim()]
  );

  // P7 (F-1a): desk sign-in failures go to the activity log (the agent, client address,
  // reason). Never the PIN, and never a typed ID that is not one existing active agent:
  // then 'unknown'. Best-effort. The address is req.ip (no trust proxy).
  const ip = req.ip || req.socket?.remoteAddress || null;
  const failed = (reason, agentId = 'unknown') => writeAudit({ actor: agentId, actorRole: 'agent', action: 'AGENT_SIGN_IN_FAILED',
    entityType: 'agent', entityId: agentId, newValue: { ip, reason } });

  if (rows.length > 1) {
    console.warn(`[agentLogin] ambiguous case-insensitive match for submitted id (${rows.length} rows) — rejecting`);
    await failed('ambiguous_id');   // several agents: none is named
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  const agent = rows[0];
  if (!agent) {
    await failed('unknown_user');   // no such active agent
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  if (!agent.pin_hash) {
    await failed('no_pin', agent.agent_id);
    return res.status(401).json({ error: 'No PIN set — ask your supervisor to set one via the Admin UI' });
  }

  const valid = await bcrypt.compare(String(pin), agent.pin_hash);
  if (!valid) {
    await failed('wrong_pin', agent.agent_id);
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  // 0d §2.2: the desk sign-in session row and the AGENT_SIGN_IN audit are written in one
  // transaction; if that fails there is no token (never an untracked sign-in).
  let session;
  try {
    session = await createAgentSession(agent, req, {
      renewFrom: renewableSid(req, (d) => d.role === 'agent' && d.agentId === agent.agent_id) });   // §8 Renew
  } catch (err) {
    console.error(`[agentLogin] sign-in session could not be written for ${agent.agent_id}: ${err?.message}`);
    return res.status(503).json(AUTH_UNAVAILABLE);
  }

  // Session boundary: close any stale session/state event left by a previous
  // unclean logout and start a fresh session, so the Live Agents timer never
  // carries over the previous session's duration. Best-effort — a failure here
  // must not block a valid login (the session-scoped transition logic is a
  // safety net that will still close a cross-session event on the next status).
  // 0d §8 Renew: an in-place sign-in of the same desk is not a new login period.
  if (!session.renewedFrom) {
    try {
      await agentSession.startLoginSession(agent.agent_id);
    } catch (e) {
      console.warn(`[agentLogin] session reconcile failed for ${agent.agent_id}: ${e.message}`);
    }
  }

  // 0d §8: { agentId, fullName, role:'agent', sid }, exp = the session's expires_at (AGENT_SESSION_MAX_HOURS).
  const token = jwt.sign(
    { agentId: agent.agent_id, fullName: agent.full_name, role: 'agent', sid: session.sid,
      exp: Math.floor(session.expiresAt.getTime() / 1000) },
    config.jwt.secret,
    { algorithm: 'HS256' }
  );

  res.json({
    token,
    session: { sid: session.sid, expiresAt: session.expiresAt.toISOString(), renewed: Boolean(session.renewedFrom) },
    agent: {
      agent_id:        agent.agent_id,
      full_name:       agent.full_name,
      avaya_extension: agent.avaya_extension,
      contact:         agent.contact,
      status:          agent.status,
      state:           agent.state,
      webrtc:          webrtcInfo(agent),
    }
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/agent-desk/me
// ─────────────────────────────────────────────────────────────────────────────

export async function agentMe(req, res) {
  // Includes the current break reason + authoritative server-side break start so
  // the Agent Desktop can render/restore the break timer across reloads without
  // trusting a client clock. break_name is the CURRENT configured name (live
  // break); historical snapshots come from agent_state_events instead.
  const { rows } = await query(
    `SELECT a.agent_id, a.full_name, a.avaya_extension, a.contact, a.status, a.state, a.updated_at,
            a.break_code, a.break_started_at, bc.name AS break_name,
            a.agent_type, a.webrtc_enabled, a.active, a.wrap_up_time
       FROM agents a
       LEFT JOIN break_codes bc ON bc.code = a.break_code
      WHERE a.agent_id = $1`,
    [req.agentId]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Agent not found' });
  const { webrtc_enabled, active, ...me } = rows[0];
  const webrtcAllowed = webrtcInfo(rows[0]).allowed;
  res.json({
    ...me,
    webrtc_allowed: webrtcAllowed,
    // Browser-phone connectivity, separate from status/break (CP3-D).
    phone_status: webrtcAllowed ? (getPhonePresence()?.getPhoneStatus(req.agentId) ?? 'none') : 'none',
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/agent-desk/webrtc/page-reload   (CP3-E)
// Sent by the Agent Desktop (fetch keepalive on 'pagehide') so a browser refresh
// does not count as a lost phone while the agent signs the phone in again.
// Grants a one-time longer grace; rate-limited inside phone presence.
// ─────────────────────────────────────────────────────────────────────────────

export async function agentWebrtcPageReload(req, res) {
  const presence = getPhonePresence();
  const granted = presence ? presence.expectReload(req.agentId) : false;
  res.json({ ok: true, granted });
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/agent-desk/webrtc/ticket   body: { kind?: 'connect' | 'reconnect' }
// Issues a single-use, short-lived relay ticket bound to this agent and the
// extension in their internal contact. Only registered when TELEPHONY_MODE allows
// WebRTC (routes/agentDesk.js); the mode is re-checked here as defence in depth.
// ─────────────────────────────────────────────────────────────────────────────

export async function agentWebrtcTicket(req, res) {
  const mode = config.telephony?.mode;
  if (!modeAllowsWebrtc(mode)) return res.status(404).json({ error: 'Not found' });
  const kind = req.body?.kind === 'reconnect' ? 'reconnect' : 'connect';
  const { rows } = await query(
    `SELECT agent_id, agent_type, webrtc_enabled, active, contact FROM agents WHERE agent_id = $1`,
    [req.agentId]
  );
  const eff = effectiveWebrtc(rows[0] || null, mode);
  if (!eff.allowed) {
    return res.status(403).json({ error: 'Browser phone is not enabled for this agent.', code: 'WEBRTC_NOT_ALLOWED' });
  }
  // The relay locked this phone after repeated refused passwords: say so plainly and
  // issue no ticket (the connection would be refused, and the browser cannot see why).
  const lock = getSipRelay()?.authLock?.(rows[0].agent_id);
  if (lock?.locked) {
    const secs = Math.ceil(lock.retryAfterMs / 1000);
    const mins = Math.max(1, Math.ceil(secs / 60));
    res.set?.('Retry-After', String(secs));
    return res.status(429).json({
      error: `Too many failed phone sign-ins. Check your phone password and try again in ${mins} minute${mins === 1 ? '' : 's'}.`,
      code: 'PHONE_SIGNIN_LOCKED',
      retry_after_seconds: secs,
    });
  }
  const store = getTicketStore(config.telephony.ticketTtlMs);
  // 0d §2a.1: the ticket is bound to this desk sign-in session (the relay re-checks it).
  const { ticket, expiresInMs } = store.issue({ agentId: rows[0].agent_id, extension: eff.extension, kind, sid: req.sessionId });
  console.log(`[webrtc] ${kind} ${ticketHint(ticket)} issued for ${rows[0].agent_id}`);
  res.set?.('Cache-Control', 'no-store');
  res.json({
    ticket,
    kind,
    expires_in: Math.floor(expiresInMs / 1000),
    extension: eff.extension,
    sip_domain: config.fs?.sipDomain || null,
    relay_path: '/api/sip-relay',
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/agent-desk/status
// ─────────────────────────────────────────────────────────────────────────────

// The three base agent statuses. These are NOT break codes — break codes are a
// separate concept (the reason attached to an 'On Break' status). Kept as a
// constant (not DB-backed) per the approved design.
const VALID_STATUSES = ['Available', 'On Break', 'Logged Out'];

// F-1b D2 — states in which mod_callcenter is ringing the agent or has bridged a queue call.
export const CALL_STATES = ['Receiving', 'In a queue call'];

/** True while the agent has a ringing or connected call (server state only).
 *  A database error answers false (sign-out allowed, as before F-1b): never lock an agent in.
 *  0d B9: with `client` (a transaction holding the agent's locks) the check runs on THAT
 *  connection, inside a savepoint so an error cannot abort the transaction. */
export async function agentHasActiveCall(agentId, { client = null } = {}) {
  let rows;
  const run = client ? (sql, p) => client.query(sql, p) : query;
  try {
    if (client) await client.query('SAVEPOINT call_check');
    ({ rows } = await run(
    `SELECT (a.state = ANY($2::text[])) AS ringing_or_queue_call,
            EXISTS (SELECT 1 FROM calls c
                     WHERE c.agent_id = a.agent_id AND c.end_time IS NULL
                       AND c.start_time > now() - interval '6 hours') AS open_call
       FROM agents a WHERE a.agent_id = $1`,
    [agentId, CALL_STATES]
    ));
    if (client) await client.query('RELEASE SAVEPOINT call_check');
  } catch (err) {
    console.error('[agent-desk] call check failed, sign-out allowed:', err?.message);
    if (client) { try { await client.query('ROLLBACK TO SAVEPOINT call_check'); } catch { /* the transaction fails on */ } }
    return false;
  }
  return Boolean(rows?.[0]?.ringing_or_queue_call || rows?.[0]?.open_call);
}

export async function agentSetStatus(req, res) {
  const { status } = req.body || {};
  if (!VALID_STATUSES.includes(status)) {
    return res.status(400).json({ error: `status must be one of: ${VALID_STATUSES.join(', ')}` });
  }

  // ── Optional break reason (backward compatible) ──────────────────────────
  // Existing clients POST { status:'On Break' } with no code — still accepted.
  // New clients may POST { status:'On Break', break_code:'COFFEE' }. When a code
  // is supplied it MUST resolve to an active, agent-selectable break code; its
  // display name is snapshotted onto the state event at break time.
  let breakInfo = null;
  const rawCode = req.body?.break_code;
  if (status === 'On Break' && rawCode != null && String(rawCode).trim() !== '') {
    const code = String(rawCode).trim().toUpperCase();
    // System break reasons are applied only by the backend, never chosen by an
    // agent — even if an installation's own row of that name were selectable.
    if (code === PHONE_OFFLINE_CODE) {
      return res.status(400).json({ error: 'Invalid, inactive, or non-selectable break code' });
    }
    const { rows } = await query(
      `SELECT code, name FROM break_codes
        WHERE code = $1 AND active = true AND agent_selectable = true`,
      [code]
    );
    if (!rows[0]) {
      return res.status(400).json({ error: 'Invalid, inactive, or non-selectable break code' });
    }
    breakInfo = { break_code: rows[0].code, break_name: rows[0].name };
  }

  // CP3-D: an agent whose browser phone is offline cannot become Available until
  // the phone is back (calls would ring a dead phone). A short interruption
  // (grace period) does not block anything.
  if (status === 'Available' && getPhonePresence()?.getPhoneStatus(req.agentId) === 'offline') {
    return res.status(409).json({
      error: 'Your browser phone is offline. Reconnect the phone before becoming Available.',
      code: 'PHONE_OFFLINE',
    });
  }

  // F-1b D2: no sign-out / Logged Out of the agent's own desk during a call. Decided from the
  // server's call state (never the browser's word): FreeSWITCH's live agent state (ringing or
  // in a queue call) or an open call row of this agent (closed by the 30 s ghost reaper).
  // A supervisor can still log the agent out (PUT /api/agents/:id/status, unchanged).
  if (status === 'Logged Out' && await agentHasActiveCall(req.agentId)) {
    return res.status(409).json(CALL_IN_PROGRESS);
  }

  try { await cc.agentSetStatus(req.agentId, status); } catch { /* ESL offline — DB is still updated */ }

  // Reflect current break reason on the agent row: set when entering a coded
  // break, clear whenever the agent is not on a coded break.
  await query(
    `UPDATE agents
        SET status           = $2,
            break_code       = $3::varchar,
            break_started_at = CASE WHEN $3::varchar IS NULL THEN NULL ELSE now() END,
            updated_at       = now()
      WHERE agent_id = $1`,
    [req.agentId, status, breakInfo?.break_code ?? null]
  );
  await query(
    `INSERT INTO agent_state_log (agent_id, status, reason, break_code) VALUES ($1,$2,'agent_self',$3)`,
    [req.agentId, status, breakInfo?.break_code ?? null]
  );
  if (status === 'Logged Out' && modeAllowsWebrtc(config.telephony?.mode)) {
    // Invalidate any unused browser-phone tickets, forget phone presence and
    // close the agent's relay session on logout.
    getTicketStore(config.telephony.ticketTtlMs).revokeAgent(req.agentId);
    getPhonePresence()?.agentLoggedOut(req.agentId);
  }
  try { await agentSession.handleStatusTransition(req.agentId, status, 'agent_self', breakInfo); }
  catch (err) { console.error('[sessions] agentSetStatus transition failed:', err.message); }
  // 0d §3 item 10: signing out through the status keeps working and also ends this desk's
  // sign-in session (the status was set above, so the session end does not set it again).
  if (status === 'Logged Out' && req.sessionId) {
    try {
      await endAgentSessions(req.agentId, { sids: [req.sessionId] },
        { endKind: 'logout', endedBy: req.agentId, endedByIp: requestIp(req), actorRole: 'agent' }, { logout: 'none' });
      await writeAudit({ actor: req.agentId, actorRole: 'agent', action: 'AGENT_SIGN_OUT', entityType: 'agent',
        entityId: req.agentId, newValue: { ip: requestIp(req), sid: req.sessionId, via: 'status' } });
    } catch (err) { console.error('[sessions] desk session end on Logged Out failed:', err.message); }
  }

  if (breakInfo) {
    console.log(`[break] ${req.agentId} On Break (${breakInfo.break_code})`);
  }

  res.json({ agent_id: req.agentId, status, break_code: breakInfo?.break_code ?? null,
             break_name: breakInfo?.break_name ?? null });
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/agent-desk/logout   (0d §8, §2a.7)
//   last open desk session + a call up → 409 call_in_progress (F-1b text);
//   other desk sessions open           → ends this row only, status unchanged;
//   else                               → ends the row and sets Logged Out (as today's sign-out).
// The call check is the server's (queue state, open call row, the relay's own dialogs).
// ─────────────────────────────────────────────────────────────────────────────

export const CALL_IN_PROGRESS = {
  error: 'Finish the call first. You can sign out when the call has ended. If no call is in progress, ask your supervisor to log you out.',
  code: 'call_in_progress',
};

export async function agentLogout(req, res) {
  const sid = req.sessionId;
  // The "other desks open?" decision is made inside the locked transaction (guardLast runs
  // only when this would be the last open desk session), on the transaction's own client (B9).
  // Accepted (B13): a ringing offer (state Receiving) counts as a call here — the agent's own
  // sign-out is refused with 409 until the offer is answered, declined or times out.
  const callUp = async (c) => Boolean(getSipRelay()?.hasLiveDialog?.(req.agentId)) || await agentHasActiveCall(req.agentId, { client: c });
  const out = await endAgentSessions(req.agentId, { sids: [sid] },
    { endKind: 'logout', endedBy: req.agentId, endedByIp: requestIp(req), actorRole: 'agent' }, { logout: 'self', guardLast: callUp });
  if (out.refused) return res.status(409).json(CALL_IN_PROGRESS);
  await writeAudit({ actor: req.agentId, actorRole: 'agent', action: 'AGENT_SIGN_OUT', entityType: 'agent',
    entityId: req.agentId, newValue: { ip: requestIp(req), sid, logged_out: out.loggedOut, other_desks: !out.lastSession } });
  res.json({ ok: true, loggedOut: out.loggedOut, otherSessions: !out.lastSession });
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/agent-desk/break-codes
// Active, agent-selectable break codes for the break selector. Never exposes
// inactive or non-selectable codes to agents.
// ─────────────────────────────────────────────────────────────────────────────

export async function agentBreakCodes(_req, res) {
  const { rows } = await query(
    `SELECT code, name, description, color, icon,
            max_duration_seconds, warn_threshold_seconds
       FROM break_codes
      WHERE active = true AND agent_selectable = true AND code <> $1
      ORDER BY display_order ASC, name ASC`,
    [PHONE_OFFLINE_CODE]
  );
  res.json(rows);
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/agent-desk/break-history
// The authenticated agent's own break history (agent_state_events, On Break),
// server-side paginated. Scope is ALWAYS req.agentId — an agent can never read
// another agent's history.
//   query: page, limit, start_date, end_date, break_code
// ─────────────────────────────────────────────────────────────────────────────

export async function agentBreakHistory(req, res) {
  const { page, limit, offset } = parsePagination(req.query);
  const params = [req.agentId];
  const conds  = [`agent_id = $1`, `status = 'On Break'`];

  const range = applyDateRange(req.query, params, 'started_at');
  conds.push(...range);

  if (req.query.break_code) {
    params.push(String(req.query.break_code).trim().toUpperCase());
    conds.push(`break_code = $${params.length}`);
  }

  const where = `WHERE ${conds.join(' AND ')}`;
  const totalQ = await query(`SELECT COUNT(*)::INT AS total FROM agent_state_events ${where}`, params);

  params.push(limit, offset);
  const { rows } = await query(
    `SELECT id, break_code, break_name, started_at, ended_at,
            COALESCE(duration_seconds,
              CASE WHEN ended_at IS NULL
                   THEN EXTRACT(EPOCH FROM (now() - started_at))::INT END) AS duration_seconds,
            (ended_at IS NULL) AS is_open, source
       FROM agent_state_events
       ${where}
       ORDER BY started_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  res.json({ data: rows, page, limit, total: totalQ.rows[0].total });
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/agent-desk/call-history
// The authenticated agent's own call history over the existing calls +
// agent_history tables (no new capture). Server-side paginated + filtered.
//   query: page, limit, start_date, end_date, direction, disposition, search
// ─────────────────────────────────────────────────────────────────────────────

export async function agentCallHistory(req, res) {
  const { page, limit, offset } = parsePagination(req.query);
  const params = [req.agentId];
  // Base population = agent_history (one row per (call_uuid, agent_id); this is
  // the ONLY table that records THIS agent's participation, including missed
  // rings — calls.agent_id is set only for the answering agent). The unique
  // (call_uuid, agent_id) constraint guarantees one row per agent per call, so
  // no duplicates and no DISTINCT are needed. calls is LEFT JOINed for metadata.
  const conds  = [`ah.agent_id = $1`];

  conds.push(...applyDateRange(req.query, params, 'COALESCE(c.start_time, ah.ring_start)'));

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
    conds.push(`(c.ani ILIKE ${p} OR c.dnis ILIKE ${p} OR ah.call_uuid ILIKE ${p})`);
  }

  const where = `WHERE ${conds.join(' AND ')}`;
  const totalQ = await query(
    `SELECT COUNT(*)::INT AS total
       FROM agent_history ah
       LEFT JOIN calls c ON c.call_uuid = ah.call_uuid
       ${where}`,
    params
  );

  params.push(limit, offset);
  const { rows } = await query(
    `SELECT
        ah.call_uuid, c.direction, c.ani, c.cid_name AS caller_name, c.dnis, c.queue_name, ah.agent_id,
        c.start_time, c.queue_enter_time, c.agent_answer_time, c.end_time,
        c.wait_seconds, c.talk_seconds, c.abandoned, c.disposition,
        ah.ring_seconds, ah.talk_seconds AS agent_talk_seconds, ah.missed,
        w.disposition_code AS outcome_code, w.disposition_name AS outcome_name, w.source AS outcome_source
       FROM agent_history ah
       LEFT JOIN calls c ON c.call_uuid = ah.call_uuid
       LEFT JOIN call_wrapups w ON w.call_uuid = ah.call_uuid AND w.agent_id = ah.agent_id
       ${where}
       ORDER BY COALESCE(c.start_time, ah.ring_start) DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  res.json({ data: rows, page, limit, total: totalQ.rows[0].total });
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/agent-desk/call-history/:callUuid
// Detail for one call — scoped to the authenticated agent (agent can only open
// calls they were part of).
// ─────────────────────────────────────────────────────────────────────────────

export async function agentCallHistoryDetail(req, res) {
  const callUuid = String(req.params.callUuid || '').trim();
  if (!callUuid) return res.status(400).json({ error: 'call id is required' });

  // Ownership is validated through agent_history (agent_history.agent_id), so an
  // agent can open a MISSED call they were rung for even though calls.agent_id
  // points at a different (answering) agent or is NULL. calls is LEFT JOINed for
  // metadata only.
  const { rows } = await query(
    `SELECT
        ah.call_uuid, c.direction, c.ani, c.cid_name AS caller_name, c.dnis, c.vdn, c.queue_name, ah.agent_id,
        c.start_time, c.queue_enter_time, c.agent_answer_time, c.end_time,
        c.wait_seconds, c.talk_seconds, c.abandoned, c.disposition,
        ah.ring_start, ah.ring_end, ah.ring_seconds,
        ah.talk_start, ah.talk_end, ah.talk_seconds AS agent_talk_seconds, ah.missed,
        -- Unknown ("—") when the backend closed the call without seeing its end (restart, outage):
        -- it then leaves the talk time (answered) or the wait (not answered) unknown, and end_time
        -- is the clean-up time.
        CASE WHEN (c.agent_answer_time IS NOT NULL AND c.talk_seconds IS NULL)
               OR (c.agent_answer_time IS NULL AND c.queue_enter_time IS NOT NULL AND c.wait_seconds IS NULL)
             THEN NULL
             ELSE EXTRACT(EPOCH FROM (c.end_time - c.start_time))::INT END AS total_seconds,
        w.disposition_code AS outcome_code, w.disposition_name AS outcome_name,
        w.notes AS outcome_notes, w.source AS outcome_source, w.updated_at AS outcome_saved_at
       FROM agent_history ah
       LEFT JOIN calls c ON c.call_uuid = ah.call_uuid
       LEFT JOIN call_wrapups w ON w.call_uuid = ah.call_uuid AND w.agent_id = ah.agent_id
      WHERE ah.call_uuid = $1 AND ah.agent_id = $2`,
    [callUuid, req.agentId]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Call not found' });
  res.json(rows[0]);
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/agent-desk/queues
// Queues this agent belongs to, with:
//   • live call stats (LATERAL cs)
//   • per-queue agent availability counts (LATERAL ag)
// ─────────────────────────────────────────────────────────────────────────────

export async function agentQueues(req, res) {
  const { fromUTC, toUTC } = businessTodayRange();
  const { rows } = await query(`
    SELECT
      q.name,
      q.display_name,
      q.strategy,
      q.max_wait_time,
      q.sla_seconds,
      t.level,
      t.position,

      -- ── Live call metrics ─────────────────────────────────────────────────
      cs.waiting,
      cs.active,
      cs.offered_today,
      cs.answered_today,
      cs.abandoned_today,
      cs.avg_wait_today,
      cs.sla_pct_today,
      cs.longest_wait_seconds,

      -- ── Per-queue agent availability ──────────────────────────────────────
      ag.total_agents,
      ag.available_agents,
      ag.on_break_agents,
      ag.logged_out_agents

    FROM queues q
    JOIN agent_tiers t  ON t.queue_id  = q.id
    JOIN agents     a   ON a.id        = t.agent_id
                      AND a.agent_id   = $1

    -- ── LATERAL 1: call stats ─────────────────────────────────────────────
    LEFT JOIN LATERAL (
      SELECT
        COUNT(*) FILTER (
          WHERE c.end_time IS NULL AND c.agent_id IS NULL
            AND c.disposition = 'waiting'
            AND c.start_time > now() - interval '6 hours'
        )::INT AS waiting,

        COUNT(*) FILTER (
          WHERE c.end_time IS NULL AND c.agent_id IS NOT NULL
            AND c.disposition = 'answered'
            AND c.start_time > now() - interval '6 hours'
        )::INT AS active,

        COUNT(*) FILTER (WHERE (c.start_time >= $2 AND c.start_time < $3))::INT            AS offered_today,
        COUNT(*) FILTER (WHERE (c.start_time >= $2 AND c.start_time < $3)
                          AND c.disposition = 'answered')::INT               AS answered_today,
        COUNT(*) FILTER (WHERE (c.start_time >= $2 AND c.start_time < $3)
                          AND c.abandoned = true)::INT                       AS abandoned_today,

        COALESCE(AVG(c.wait_seconds) FILTER (
          WHERE (c.start_time >= $2 AND c.start_time < $3) AND c.disposition = 'answered'
        ), 0)::INT AS avg_wait_today,

        ${slaPct({ thr: 'q.sla_seconds', where: 'c.start_time >= $2 AND c.start_time < $3' })} AS sla_pct_today,

        COALESCE(MAX(
          EXTRACT(EPOCH FROM (now() - c.queue_enter_time))::INT
        ) FILTER (WHERE c.end_time IS NULL AND c.agent_id IS NULL
                   AND c.queue_enter_time >= now() - interval '6 hours'), 0) AS longest_wait_seconds   -- F-1b P6: no ghost wait from stuck rows

      FROM calls c
      -- F-1b P6: time-bounded (was every call of the queue ever). Today's rows plus open rows of the
      -- 6-hour live window: every count is unchanged by construction (equivalence test); only
      -- longest_wait_seconds now ignores open rows older than 6 h (the stuck-row fix).
      WHERE c.queue_name = q.name
        AND ((c.start_time >= $2 AND c.start_time < $3)
             OR (c.end_time IS NULL AND (c.start_time > now() - interval '6 hours'
                                         OR c.queue_enter_time >= now() - interval '6 hours')))
    ) cs ON true

    -- ── LATERAL 2: agent counts for this queue ────────────────────────────
    LEFT JOIN LATERAL (
      SELECT
        COUNT(a2.id)::INT                                                    AS total_agents,
        COUNT(a2.id) FILTER (WHERE a2.status = 'Available')::INT            AS available_agents,
        COUNT(a2.id) FILTER (WHERE a2.status = 'On Break')::INT             AS on_break_agents,
        COUNT(a2.id) FILTER (WHERE a2.status = 'Logged Out')::INT           AS logged_out_agents
      FROM agent_tiers t2
      JOIN agents a2 ON a2.id = t2.agent_id
      WHERE t2.queue_id = q.id AND a2.active = true
    ) ag ON true

    WHERE q.active = true
    ORDER BY t.level, t.position, q.display_name
  `, [req.agentId, fromUTC.toISOString(), toUTC.toISOString()]);

  res.json(rows);
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/agent-desk/calls
// Today's calls handled by this agent. Active call is the first row where
// end_time IS NULL.
// ─────────────────────────────────────────────────────────────────────────────

export async function agentCalls(req, res) {
  const { fromUTC, toUTC } = businessTodayRange();
  const { rows } = await query(`
    SELECT
      call_uuid, ani, cid_name AS caller_name, dnis, queue_name,
      start_time, queue_enter_time, agent_answer_time, end_time,
      wait_seconds, talk_seconds, disposition, abandoned,
      CASE
        WHEN end_time IS NULL THEN
          EXTRACT(EPOCH FROM (now() - COALESCE(agent_answer_time, queue_enter_time, start_time)))::INT
        ELSE NULL
      END AS elapsed_seconds
    FROM calls
    WHERE agent_id = $1
      AND start_time >= $2 AND start_time < $3
    ORDER BY start_time DESC
    LIMIT 20
  `, [req.agentId, fromUTC.toISOString(), toUTC.toISOString()]);

  res.json(rows);
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/agent-desk/performance
// Today's performance metrics for the logged-in agent.
// Uses agent_history (ring/talk data per call-agent pair) + calls + state_log.
// ─────────────────────────────────────────────────────────────────────────────

export async function agentPerformance(req, res) {
  const { fromUTC, toUTC } = businessTodayRange();
  const day = [req.agentId, fromUTC.toISOString(), toUTC.toISOString()];
  const [ahRows, stateRows] = await Promise.all([
    // ── From agent_history: talk/ring stats ───────────────────────────────
    query(`
      SELECT
        COUNT(*) FILTER (WHERE missed = false AND talk_start IS NOT NULL)::INT
          AS calls_handled,
        COUNT(*) FILTER (WHERE missed = true)::INT
          AS calls_missed,
        COALESCE(
          AVG(talk_seconds) FILTER (WHERE missed = false AND talk_seconds > 0),
          0
        )::INT AS avg_talk_seconds,
        COALESCE(
          SUM(talk_seconds) FILTER (WHERE missed = false AND talk_seconds > 0),
          0
        )::INT AS total_talk_seconds,
        COALESCE(
          AVG(ring_seconds) FILTER (WHERE missed = true AND ring_seconds > 0),
          0
        )::INT AS avg_ring_seconds_missed
      FROM agent_history
      WHERE agent_id = $1
        AND created_at >= $2 AND created_at < $3
    `, day),

    // ── From agent_state_log: status transitions today ───────────────────
    query(`
      SELECT status, COUNT(*)::INT AS transitions
      FROM agent_state_log
      WHERE agent_id = $1
        AND changed_at >= $2 AND changed_at < $3
        AND status IS NOT NULL
      GROUP BY status
      ORDER BY status
    `, day),
  ]);

  const perf = ahRows.rows[0] || {
    calls_handled: 0, calls_missed: 0,
    avg_talk_seconds: 0, total_talk_seconds: 0, avg_ring_seconds_missed: 0,
  };

  // Derive AHT (Average Handle Time = avg talk + typical wrap-up proxy)
  // We only have talk_seconds here; wait_seconds are on the calls row.
  res.json({
    ...perf,
    status_log: stateRows.rows,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/agent-desk/esl-status
// Returns current FreeSWITCH ESL connection state. Called by the Agent Desktop
// on every Socket.IO connect/reconnect so the UI re-syncs after any outage
// without requiring a browser refresh.
// ─────────────────────────────────────────────────────────────────────────────

export function eslStatus(_req, res) {
  res.json({ connected: isConnected() });
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/agents/:agentId/set-pin   (admin-only, called from Admin Agents UI)
// ─────────────────────────────────────────────────────────────────────────────

export async function setAgentPin(req, res) {
  const { agentId } = req.params;
  const { pin }     = req.body || {};

  if (!pin || String(pin).trim().length < 4) {
    return res.status(400).json({ error: 'PIN must be at least 4 characters' });
  }

  const hash = await bcrypt.hash(String(pin).trim(), 10);
  // F-1a D3: a new PIN ends the agent's older desk sessions (whole seconds, like the
  // token's iat — a sign-in in the same second still works). A call in progress is not
  // touched: no FreeSWITCH command is sent here.
  const { rowCount } = await query(
    `UPDATE agents SET pin_hash = $2, sessions_valid_after = to_timestamp($3::bigint) WHERE agent_id = $1`,
    [agentId, hash, Math.floor(Date.now() / 1000)]   // Node clock, whole seconds — like the token's iat
  );
  if (!rowCount) return res.status(404).json({ error: 'Agent not found' });

  // Activity log (M2): the fact only, never the PIN.
  await writeAudit({ ...staffActor(req), action: 'AGENT_PIN_SET', entityType: 'agent', entityId: agentId });
  // 0d §2.4: the desk sign-in sessions end (sessions_valid_after stays as a second guard);
  // the last one ending sets the agent Logged Out (D-S4); a call in progress continues.
  try {
    await endAgentSessions(agentId, { all: true }, { endKind: 'revoked', endReason: 'pin_reset',
      endedBy: req.user?.username, endedByIp: requestIp(req), actorRole: req.user?.role });
  } catch (err) { console.error(`[agents] desk sessions of ${agentId} not ended after PIN reset: ${err.message}`); }
  revokeSockets({ agentId }, 'pin_reset');
  res.json({ ok: true, message: `PIN updated for ${agentId}` });
}
