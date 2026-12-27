import { query } from '../db/pool.js';
import { cc, isConnected } from '../services/eslService.js';
import { config } from '../config/index.js';
import * as agentSession from '../services/agentSessionService.js';
import { writeAudit, staffActor } from '../services/auditService.js';
import { revokeSockets } from '../services/socketRegistry.js';
import { modeAllowsWebrtc, effectiveWebrtc } from '../utils/telephony.js';
import { getPhonePresence, phoneStatusOf } from '../services/phonePresenceService.js';
import { endAgentSessions, releaseRemovedAgentSessions, requestIp } from '../services/loginSessionService.js';
import { noteStaffStatus } from '../services/sessionEndGuard.js';

// ─────────────────────────────────────────────────────────────────────────────
// Browser phone (WebRTC) per-agent permission — CP3.
// The customer mode (TELEPHONY_MODE) always wins: enabling is refused when the
// mode prohibits WebRTC, and gateway agents can never be enabled (also enforced
// by the DB constraint agents_webrtc_internal_only, migration 014).
// Returns an error message, or null when the requested value is acceptable.
// ─────────────────────────────────────────────────────────────────────────────
export function validateWebrtcSetting({ webrtcEnabled, agentType, mode }) {
  if (webrtcEnabled === undefined || webrtcEnabled === null) return null;
  if (typeof webrtcEnabled !== 'boolean') return 'webrtcEnabled must be a boolean';
  if (webrtcEnabled === false) return null;
  if (!modeAllowsWebrtc(mode)) return 'The browser phone is disabled for this installation (TELEPHONY_MODE=EXTERNAL_PBX).';
  if (agentType !== 'internal') return 'Only internal agents can use the browser phone; gateway agents cannot.';
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Contact builder — single canonical location for PAI prefix enforcement
// ─────────────────────────────────────────────────────────────────────────────

// Every mod_callcenter agent contact that should carry P-Asserted-Identity must
// start with {sip_cid_type=pid}.  This causes FreeSWITCH sofia to generate the
// PAI header from effective_caller_id_name/number on the B-leg INVITE.
//
// Two endpoint types are supported:
//
//   internal — SIP user registered on the FreeSWITCH internal profile:
//     {sip_cid_type=pid}user/<extension>@<FS_SIP_DOMAIN>
//
//   gateway  — SIP call via a named gateway:
//     {sip_cid_type=pid}sofia/gateway/<gateway>/<destination>
//
// The function is deterministic and idempotent:
//   - Calling it twice with the same inputs produces the same output.
//   - An input that already contains {sip_cid_type=pid} is not double-prefixed.
export function buildContact({ agentType, extension, gateway, destination, contact, ringTimeout }) {
  // The channel-var block always carries sip_cid_type=pid (PAI). A per-agent ring
  // timeout is added as leg_timeout=<seconds> in the SAME block (never a second
  // block, so PAI is never duplicated). ringTimeout null/absent → no leg_timeout,
  // i.e. exactly the previous behaviour (backward compatible).
  const rt = (ringTimeout === undefined || ringTimeout === null || ringTimeout === '')
    ? null
    : Number(ringTimeout);
  const PREFIX = rt ? `{sip_cid_type=pid,leg_timeout=${rt}}` : '{sip_cid_type=pid}';

  if (agentType === 'internal') {
    if (!extension || !String(extension).trim()) {
      throw Object.assign(new Error('extension is required for internal agents'), { status: 400 });
    }
    const sipDomain = config.fs.sipDomain;
    if (!sipDomain) {
      throw Object.assign(
        new Error('FS_SIP_DOMAIN is not configured — cannot build internal agent contact'),
        { status: 500 }
      );
    }
    return `${PREFIX}user/${String(extension).trim()}@${sipDomain}`;
  }

  if (agentType === 'gateway') {
    if (!gateway || !String(gateway).trim()) {
      throw Object.assign(new Error('gateway is required for gateway agents'), { status: 400 });
    }
    if (!destination || !String(destination).trim()) {
      throw Object.assign(new Error('destination is required for gateway agents'), { status: 400 });
    }
    return `${PREFIX}sofia/gateway/${String(gateway).trim()}/${String(destination).trim()}`;
  }

  // Legacy / direct-contact path: caller supplied a raw contact string.
  // Normalize by stripping any existing {key=val} prefix blocks (idempotent),
  // then prepend the canonical prefix.
  if (contact && String(contact).trim()) {
    const raw     = String(contact).trim();
    const stripped = raw.replace(/^(\{[^}]*\})+/, '');
    return `${PREFIX}${stripped}`;
  }

  throw Object.assign(
    new Error('agentType (internal|gateway) or contact string is required'),
    { status: 400 }
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Config validation — additive; rejects invalid values with HTTP 400.
//   fs_agent_type : FreeSWITCH mod_callcenter agent type (callback | uuid-standby)
//                   — DISTINCT from agents.agent_type (internal | gateway endpoint).
//   ring_timeout  : NULL (no per-agent override) or 1..600 seconds (matches the DB CHECK).
//   timing fields : non-negative integers.
// ─────────────────────────────────────────────────────────────────────────────
export const FS_AGENT_TYPES = ['callback', 'uuid-standby'];

export function validateAgentConfig({
  fsAgentType, ringTimeout,
  maxNoAnswer, wrapUpTime, rejectDelayTime, busyDelayTime, noAnswerDelayTime,
}) {
  const errors = [];
  if (fsAgentType !== undefined && fsAgentType !== null && !FS_AGENT_TYPES.includes(fsAgentType)) {
    errors.push(`fs_agent_type must be one of: ${FS_AGENT_TYPES.join(', ')}`);
  }
  if (ringTimeout !== undefined && ringTimeout !== null && ringTimeout !== '') {
    if (!Number.isInteger(ringTimeout) || ringTimeout < 1 || ringTimeout > 600) {
      errors.push('ring_timeout must be an integer between 1 and 600 (or null for no override)');
    }
  }
  const timing = { maxNoAnswer, wrapUpTime, rejectDelayTime, busyDelayTime, noAnswerDelayTime };
  for (const [k, v] of Object.entries(timing)) {
    if (v !== undefined && v !== null && (!Number.isInteger(v) || v < 0 || v > 86400)) {
      errors.push(`${k} must be a non-negative integer (0..86400)`);
    }
  }
  return errors;
}

// ─────────────────────────────────────────────────────────────────────────────
// Agents CRUD
// ─────────────────────────────────────────────────────────────────────────────

// P7 (F-1a): agent fields recorded old → new in AGENT_UPDATED. Never pin_hash or
// sessions_valid_after; status/state are runtime (own events); webrtc_enabled has
// AGENT_WEBRTC_CHANGED.
export const AGENT_AUDIT_FIELDS = [
  'full_name', 'avaya_extension', 'agent_type', 'contact', 'fs_agent_type', 'ring_timeout',
  'max_no_answer', 'wrap_up_time', 'reject_delay_time', 'busy_delay_time', 'no_answer_delay_time', 'active',
];
export function agentChanges(before, after) {
  if (!before || !after) return null;
  const oldValue = {}; const newValue = {};
  for (const f of AGENT_AUDIT_FIELDS) {
    const a = before[f] ?? null; const b = after[f] ?? null;
    if (JSON.stringify(a) !== JSON.stringify(b)) { oldValue[f] = a; newValue[f] = b; }
  }
  return Object.keys(newValue).length ? { oldValue, newValue } : null;
}

/** Agent row as the API returns it: pin_hash only as "a PIN exists", no session cut-off. */
export function publicAgent(row) {
  if (!row) return row;
  const { sessions_valid_after: _cut, ...rest } = row;
  return { ...rest, pin_hash: row.pin_hash != null };
}

// Returns all agents with their assigned queues in a `queues` array
export async function listAgents(req, res) {
  const { rows } = await query(`
    SELECT
      a.id,
      a.agent_id,
      a.full_name,
      a.avaya_extension,
      a.agent_type,
      a.fs_agent_type,
      a.contact,
      a.status,
      a.state,
      a.max_no_answer,
      a.wrap_up_time,
      a.reject_delay_time,
      a.busy_delay_time,
      a.no_answer_delay_time,
      a.ring_timeout,
      a.webrtc_enabled,
      a.active,
      a.created_at,
      a.updated_at,
      (a.pin_hash IS NOT NULL) AS pin_hash,   -- boolean: does an Agent Desktop PIN exist?
      ase.started_at           AS status_since, -- start of the current status segment (for idle timer)
      COALESCE(
        json_agg(
          json_build_object(
            'queue',    q.name,
            'level',    t.level,
            'position', t.position
          )
        ) FILTER (WHERE q.id IS NOT NULL),
        '[]'
      ) AS queues
    FROM agents a
    LEFT JOIN agent_tiers t ON t.agent_id = a.id
    LEFT JOIN queues q       ON q.id       = t.queue_id
    LEFT JOIN LATERAL (
      SELECT started_at
      FROM   agent_state_events
      WHERE  agent_id = a.agent_id AND ended_at IS NULL
      LIMIT  1
    ) ase ON true
    GROUP BY a.id, ase.started_at
    ORDER BY a.full_name ASC
  `);
  // Browser-phone status next to the agent status (null for desk-phone agents).
  const mode = config.telephony?.mode;
  res.json(rows.map((r) => ({ ...r, phone_status: phoneStatusOf(r, mode) })));
}

export async function getAgent(req, res) {
  const { rows } = await query(`SELECT * FROM agents WHERE agent_id = $1`, [req.params.agentId]);
  if (!rows[0]) return res.status(404).json({ error: 'Agent not found' });
  // Never return the bcrypt PIN hash. Same shape as listAgents: pin_hash is a
  // boolean "an Agent Desktop PIN exists" flag.
  res.json(publicAgent(rows[0]));
}

export async function getAgentHistory(req, res) {
  const { agentId } = req.params;
  const { rows } = await query(
    `SELECT * FROM agent_state_log WHERE agent_id = $1 ORDER BY changed_at DESC LIMIT 200`,
    [agentId]
  );
  res.json(rows);
}

// GET /api/agents/:agentId/live — LIVE FreeSWITCH snapshot for one agent.
// Runtime only (never historical). Degrades gracefully when ESL is offline or
// the agent is not present in FreeSWITCH: 200 with { live: null, esl_connected }.
export async function getAgentLive(req, res) {
  const { agentId } = req.params;
  const { rows } = await query(`SELECT agent_id FROM agents WHERE agent_id = $1`, [agentId]);
  if (!rows[0]) return res.status(404).json({ error: 'Agent not found' });

  if (!isConnected()) {
    return res.json({ agent_id: agentId, esl_connected: false, live: null });
  }
  try {
    const live = await cc.agentLive(agentId);
    res.json({ agent_id: agentId, esl_connected: true, live });
  } catch (err) {
    console.error('[agents] live read failed:', err.message);
    res.json({ agent_id: agentId, esl_connected: false, live: null, error: 'live read failed' });
  }
}

export async function createAgent(req, res) {
  const {
    agentId,
    fullName,
    avayaExtension,
    // Structured fields (preferred)
    agentType,
    extension,
    gateway,
    destination,
    // Legacy raw contact (still accepted; normalized server-side)
    contact: rawContact,
    // FreeSWITCH mod_callcenter agent type (distinct from agent_type endpoint kind)
    fsAgentType    = 'callback',
    ringTimeout    = null,
    // Call behavior
    maxNoAnswer    = 3,
    wrapUpTime     = 20,
    rejectDelayTime = 2,
    busyDelayTime   = 60,
    noAnswerDelayTime = 10,
    // Browser phone (CP3) — optional, default false
    webrtcEnabled = false,
  } = req.body;

  if (!agentId || !fullName || !avayaExtension) {
    return res.status(400).json({ error: 'agentId, fullName, and avayaExtension are required' });
  }

  const cfgErrors = validateAgentConfig({
    fsAgentType, ringTimeout, maxNoAnswer, wrapUpTime, rejectDelayTime, busyDelayTime, noAnswerDelayTime,
  });
  if (cfgErrors.length) return res.status(400).json({ error: cfgErrors.join('; ') });

  let builtContact;
  try {
    builtContact = buildContact({ agentType, extension, gateway, destination, contact: rawContact, ringTimeout });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }

  const resolvedType = agentType || (rawContact && rawContact.includes('sofia/gateway') ? 'gateway' : 'internal');

  const webrtcErr = validateWebrtcSetting({ webrtcEnabled, agentType: resolvedType, mode: config.telephony?.mode });
  if (webrtcErr) return res.status(400).json({ error: webrtcErr });

  let rows;
  try {
    ({ rows } = await query(
      `INSERT INTO agents
         (agent_id, full_name, avaya_extension, agent_type, fs_agent_type, contact,
          max_no_answer, wrap_up_time, reject_delay_time, busy_delay_time,
          no_answer_delay_time, ring_timeout, webrtc_enabled)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING *`,
      [agentId, fullName, avayaExtension, resolvedType, fsAgentType, builtContact,
       maxNoAnswer, wrapUpTime, rejectDelayTime, busyDelayTime,
       noAnswerDelayTime, (ringTimeout === '' ? null : ringTimeout), webrtcEnabled === true]
    ));
  } catch (err) {
    // agent_id is unique (also case-insensitively, migration 009). Nothing was sent to FreeSWITCH.
    if (err?.code === '23505') return res.status(409).json({ error: 'An agent with that ID already exists' });
    throw err;
  }

  try {
    // fs_agent_type is honored at agent-add time (mod_callcenter sets type on add).
    await cc.agentAdd(agentId, builtContact, fsAgentType);
    await cc.agentSetParam(agentId, 'max_no_answer',        maxNoAnswer);
    await cc.agentSetParam(agentId, 'wrap_up_time',         wrapUpTime);
    await cc.agentSetParam(agentId, 'reject_delay_time',    rejectDelayTime);
    await cc.agentSetParam(agentId, 'busy_delay_time',      busyDelayTime);
    await cc.agentSetParam(agentId, 'no_answer_delay_time', noAnswerDelayTime);
  } catch (err) {
    console.error('[agents] FreeSWITCH sync failed on create:', err.message);
  }

  await writeAudit({ ...staffActor(req), action: 'AGENT_CREATED', entityType: 'agent', entityId: agentId,
    newValue: { full_name: rows[0]?.full_name, contact: rows[0]?.contact } });
  res.status(201).json(publicAgent(rows[0]));
}

export async function updateAgent(req, res) {
  const { agentId } = req.params;
  const {
    fullName, avayaExtension,
    // Structured fields
    agentType,
    extension,
    gateway,
    destination,
    // Legacy raw contact
    contact: rawContact,
    // FreeSWITCH agent type + per-agent ring timeout
    fsAgentType, ringTimeout,
    // Call behavior
    maxNoAnswer, wrapUpTime, rejectDelayTime, busyDelayTime, noAnswerDelayTime, active,
    // Browser phone (CP3)
    webrtcEnabled,
  } = req.body;

  const cfgErrors = validateAgentConfig({
    fsAgentType, ringTimeout, maxNoAnswer, wrapUpTime, rejectDelayTime, busyDelayTime, noAnswerDelayTime,
  });
  if (cfgErrors.length) return res.status(400).json({ error: cfgErrors.join('; ') });

  // Build normalized contact when contact-related fields OR ring_timeout change.
  // Ring-only change: rebuild from the CURRENT stored contact (buildContact's
  // legacy path strips the old {…} block and re-prefixes), preserving the exact
  // endpoint + PAI while updating leg_timeout. Never duplicates PAI.
  let builtContact = undefined;
  const hasContactChange = agentType || extension || gateway || destination || rawContact;
  const ringTimeoutProvided = Object.prototype.hasOwnProperty.call(req.body, 'ringTimeout');
  if (hasContactChange) {
    try {
      builtContact = buildContact({ agentType, extension, gateway, destination, contact: rawContact, ringTimeout });
    } catch (err) {
      return res.status(err.status || 400).json({ error: err.message });
    }
  } else if (ringTimeoutProvided) {
    const cur = await query(`SELECT contact FROM agents WHERE agent_id = $1`, [agentId]);
    if (cur.rows[0]?.contact) {
      builtContact = buildContact({ contact: cur.rows[0].contact, ringTimeout });
    }
  }

  // Browser phone permission. Switching an agent to gateway always turns it off.
  let webrtcValue = null; // null = leave unchanged
  let webrtcBefore = null;
  if ((webrtcEnabled !== undefined && webrtcEnabled !== null) || agentType === 'gateway') {
    const cur = await query(`SELECT agent_type, webrtc_enabled FROM agents WHERE agent_id = $1`, [agentId]);
    if (!cur.rows[0]) return res.status(404).json({ error: 'Agent not found' });
    webrtcBefore = cur.rows[0].webrtc_enabled === true;
    const effType = agentType || cur.rows[0].agent_type;
    const webrtcErr = validateWebrtcSetting({ webrtcEnabled, agentType: effType, mode: config.telephony?.mode });
    if (webrtcErr) return res.status(400).json({ error: webrtcErr });
    webrtcValue = effType === 'gateway' ? false : (typeof webrtcEnabled === 'boolean' ? webrtcEnabled : null);
  }

  const normRingTimeout = ringTimeout === '' ? null : ringTimeout;
  const { rows } = await query(
    `WITH prev AS (SELECT * FROM agents WHERE agent_id = $1)
     UPDATE agents SET
       full_name            = COALESCE($2, full_name),
       avaya_extension      = COALESCE($3, avaya_extension),
       agent_type           = COALESCE($4, agent_type),
       contact              = COALESCE($5, contact),
       max_no_answer        = COALESCE($6, max_no_answer),
       wrap_up_time         = COALESCE($7, wrap_up_time),
       reject_delay_time    = COALESCE($8, reject_delay_time),
       busy_delay_time      = COALESCE($9, busy_delay_time),
       active               = COALESCE($10, active),
       fs_agent_type        = COALESCE($11, fs_agent_type),
       no_answer_delay_time = COALESCE($12, no_answer_delay_time),
       -- ring_timeout is nullable-with-meaning: only overwrite when the key was
       -- present in the request body (so an omitted field never wipes it, and an
       -- explicit null clears the override).
       ring_timeout         = CASE WHEN $14::bool THEN $13 ELSE ring_timeout END,
       webrtc_enabled       = COALESCE($15::bool, webrtc_enabled)
     WHERE agent_id = $1
     RETURNING agents.*, (SELECT row_to_json(prev) FROM prev) AS previous_values`,
    [agentId, fullName, avayaExtension,
     agentType || null, builtContact || null,
     maxNoAnswer, wrapUpTime, rejectDelayTime, busyDelayTime, active,
     fsAgentType || null, noAnswerDelayTime,
     normRingTimeout, Object.prototype.hasOwnProperty.call(req.body, 'ringTimeout'),
     webrtcValue]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Agent not found' });
  const { previous_values: previous, ...updated } = rows[0];
  rows[0] = updated;

  if (webrtcValue !== null && webrtcBefore !== null && webrtcValue !== webrtcBefore) {
    const { actor, actorRole } = staffActor(req);
    await writeAudit({
      actor, actorRole, action: 'AGENT_WEBRTC_CHANGED',
      entityType: 'agent', entityId: agentId,
      oldValue: { webrtc_enabled: webrtcBefore }, newValue: { webrtc_enabled: webrtcValue },
    }).catch((e) => console.error('[agents] audit failed:', e.message));
  }

  // Browser-phone permission may have changed (flag, active, type or contact):
  // tell phone presence (CP3-D). Never cuts an active call.
  const presence = getPhonePresence();
  const permissionTouched = webrtcValue !== null || active !== undefined || hasContactChange;
  if (presence && permissionTouched) {
    const allowed = effectiveWebrtc(rows[0], config.telephony?.mode).allowed;
    const changed = webrtcValue !== null && webrtcBefore !== null && webrtcValue !== webrtcBefore;
    if (changed || (!allowed && presence.isTracked(agentId))) {
      presence.permissionChanged(agentId, allowed)
        .catch((e) => console.error('[agents] phone permission update failed:', e.message));
    }
  }

  try {
    if (builtContact)                    await cc.agentSetParam(agentId, 'contact',              builtContact);
    if (maxNoAnswer      !== undefined)  await cc.agentSetParam(agentId, 'max_no_answer',        maxNoAnswer);
    if (wrapUpTime       !== undefined)  await cc.agentSetParam(agentId, 'wrap_up_time',         wrapUpTime);
    if (rejectDelayTime  !== undefined)  await cc.agentSetParam(agentId, 'reject_delay_time',    rejectDelayTime);
    if (busyDelayTime    !== undefined)  await cc.agentSetParam(agentId, 'busy_delay_time',      busyDelayTime);
    if (noAnswerDelayTime !== undefined) await cc.agentSetParam(agentId, 'no_answer_delay_time', noAnswerDelayTime);
    // NOTE: fs_agent_type and ring_timeout are NOT live-settable via `agent set`
    // (mod_callcenter fixes type at add-time; ring_timeout is applied via the
    // agent contact channel var). They persist to the DB now and are applied to
    // FreeSWITCH on contact rebuild / XML regen — Phases 3–5.
  } catch (err) {
    console.error('[agents] FreeSWITCH sync failed on update:', err.message);
  }

  // P7: what changed, old → new (never the PIN hash; the browser-phone flag has its own event).
  const changes = agentChanges(previous, updated);
  if (changes) {
    await writeAudit({ ...staffActor(req), action: 'AGENT_UPDATED', entityType: 'agent', entityId: agentId,
      oldValue: changes.oldValue, newValue: changes.newValue });
    // D3: the agent's live connection re-checks at once (deactivated → refused). Calls are not touched.
    revokeSockets({ agentId }, updated.active === false ? 'account_deactivated' : 'account_changed');
  }
  // F-1a (owner 2026-12-23): a deactivated agent is set Logged Out so no new call is offered.
  if (previous?.active !== false && updated.active === false) {
    // 0d §2.4: the desk sign-in sessions end (status: logOutRemovedAgent below, also for
    // agents who never had a desk session). A call in progress continues.
    try {
      await endAgentSessions(agentId, { all: true }, { endKind: 'revoked', endReason: 'deactivated',
        endedBy: req.user?.username, endedByIp: requestIp(req), actorRole: req.user?.role }, { logout: 'none' });
    } catch (err) { console.error(`[agents] desk sessions of ${agentId} not ended on deactivate: ${err.message}`); }
    await logOutRemovedAgent(agentId, 'deactivated');
    updated.status = 'Logged Out';
  }

  res.json(publicAgent(rows[0]));
}

// 0d §2.4: the desk sessions go with the agent (ON DELETE CASCADE); the open ones are read
// in the same statement so their sockets and phones can be released.
export const DELETE_AGENT_SQL =
  `WITH open AS (SELECT l.sid FROM login_sessions l JOIN agents a ON a.id = l.agent_pk
                 WHERE a.agent_id = $1 AND l.ended_at IS NULL)
   DELETE FROM agents WHERE agent_id = $1 RETURNING (SELECT array_agg(sid) FROM open) AS open_sids`;

export async function deleteAgent(req, res) {
  const { agentId } = req.params;
  const { rowCount, rows: deleted } = await query(DELETE_AGENT_SQL, [agentId]);
  if (!rowCount) return res.status(404).json({ error: 'Agent not found' });
  releaseRemovedAgentSessions(agentId, deleted?.[0]?.open_sids || []);
  // F-1a (owner 2026-12-23, no new call after delete): `agent del` removes the agent and its
  // tiers from mod_callcenter, so nothing new is offered; a bridged call continues. Do NOT send
  // `agent set status` here: its agent-status-change echo upserts the agents row
  // (eslService upsertAgentStatus) and would bring the deleted agent back.
  try {
    await cc.agentDel(agentId);
  } catch (err) {
    console.error('[agents] FreeSWITCH sync failed on delete:', err.message);
  }
  await writeAudit({ ...staffActor(req), action: 'AGENT_DELETED', entityType: 'agent', entityId: agentId });
  revokeSockets({ agentId }, 'account_removed');
  res.status(204).end();
}

/**
 * F-1a (owner decision 2026-12-23): an agent who may no longer sign in is set Logged Out in
 * mod_callcenter with the same command a supervisor uses, so no NEW call is offered.
 * `agent set status` does not touch a bridged call: a call in progress continues.
 * The browser phone is NOT closed here (that would cut a live browser call); phone presence
 * closes it after the current call (permissionChanged → pendingClose).
 */
async function logOutRemovedAgent(agentId, reason) {
  try { await cc.agentSetStatus(agentId, 'Logged Out'); }
  catch (err) { console.error(`[agents] FreeSWITCH Logged Out failed (${reason}):`, err.message); }
  try {
    await query(`UPDATE agents SET status = 'Logged Out', break_code = NULL, break_started_at = NULL WHERE agent_id = $1`, [agentId]);
    await query(`INSERT INTO agent_state_log (agent_id, status, reason) VALUES ($1,'Logged Out',$2)`, [agentId, reason]);
    await agentSession.handleStatusTransition(agentId, 'Logged Out', reason);
  } catch (err) {
    console.error(`[agents] Logged Out bookkeeping failed (${reason}):`, err.message);
  }
}

const VALID_STATUSES = ['Available', 'On Break', 'Logged Out'];
const VALID_STATES   = ['Waiting', 'Receiving', 'In a queue call'];

export async function setAgentStatus(req, res) {
  const { agentId } = req.params;
  const { status }  = req.body;
  if (!VALID_STATUSES.includes(status)) {
    return res.status(400).json({ error: `status must be one of: ${VALID_STATUSES.join(', ')}` });
  }
  const { rows: before } = await query(`SELECT status, active FROM agents WHERE agent_id = $1`, [agentId]);
  if (!before[0]) return res.status(404).json({ error: 'Agent not found' });
  // Owner decision 2026-12-23: a switched-off agent can only be Logged Out. Refused before
  // any FreeSWITCH command or database change.
  if (before[0].active === false && status !== 'Logged Out') {
    return res.status(409).json({
      error: 'This agent is switched off. Switch the agent on in Edit Agent first.',
      code: 'agent_switched_off',
    });
  }
  if (status === 'On Break') noteStaffStatus(agentId);   // 0d D-S6: a supervisor's On Break is never "corrected"
  try { await cc.agentSetStatus(agentId, status); } catch (e) { /* ESL offline */ }
  // Admin-forced status changes carry no break reason. Keep the agent's current
  // break_code / break_started_at consistent: cleared unless forced On Break.
  // `active OR Logged Out`: if the agent was switched off after the check above (a parallel
  // save), the database is not set Available; FreeSWITCH is corrected by the event guard.
  const upd = await query(
    `UPDATE agents
        SET status           = $2,
            break_code       = NULL,
            break_started_at = CASE WHEN $3::bool THEN now() ELSE NULL END
      WHERE agent_id = $1 AND (active IS NOT FALSE OR $4::bool)`,
    // $3 is separate on purpose: reusing $2 in "$2 = 'On Break'" made PostgreSQL deduce two
    // types for $2 (varchar column vs text literal) and every call failed with HTTP 500.
    [agentId, status, status === 'On Break', status === 'Logged Out']
  );
  if (upd?.rowCount === 0) {
    return res.status(409).json({
      error: 'This agent is switched off. Switch the agent on in Edit Agent first.',
      code: 'agent_switched_off',
    });
  }
  await query(
    `INSERT INTO agent_state_log (agent_id, status, reason) VALUES ($1,$2,'manual')`,
    [agentId, status]
  );
  try { await agentSession.handleStatusTransition(agentId, status, 'manual'); }
  catch (err) { console.error('[sessions] setAgentStatus transition failed:', err.message); }
  if (status === 'Logged Out') getPhonePresence()?.agentLoggedOut(agentId);
  await writeAudit({ ...staffActor(req), action: 'AGENT_STATUS_SET', entityType: 'agent', entityId: agentId,
    oldValue: before[0] ? { status: before[0].status } : null, newValue: { status } });
  res.json({ agentId, status });
}

export async function setAgentState(req, res) {
  const { agentId } = req.params;
  const { state }   = req.body;
  if (!VALID_STATES.includes(state)) {
    return res.status(400).json({ error: `state must be one of: ${VALID_STATES.join(', ')}` });
  }
  const { rows: before } = await query(`SELECT state FROM agents WHERE agent_id = $1`, [agentId]);
  try { await cc.agentSetState(agentId, state); } catch (e) { /* ESL offline */ }
  await query(`UPDATE agents SET state = $2 WHERE agent_id = $1`, [agentId, state]);
  await writeAudit({ ...staffActor(req), action: 'AGENT_STATE_SET', entityType: 'agent', entityId: agentId,
    oldValue: before?.[0] ? { state: before[0].state } : null, newValue: { state } });
  res.json({ agentId, state });
}
