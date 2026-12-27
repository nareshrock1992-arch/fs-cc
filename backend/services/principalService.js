import { query } from '../db/pool.js';

// ─────────────────────────────────────────────────────────────────────────────
// F-1a D3 (owner decision: immediate, no cache) — who is signed in, as the database
// knows them NOW. One query per request / socket sign-in; nothing cached, so a deleted,
// demoted, narrowed or deactivated person is refused or limited on their very next request.
//
// 0d §2.3 / §2a.15: the same single statement now also reads the sign-in session (`sid`
// in the token, table login_sessions) and, when asked (`touch`), moves last_active_at —
// at most once per 60 s per sid. No sid, an unknown sid or another person's sid →
// no_session; ended / expired / idle → that reason; older than sessions_valid_after →
// revoked. A database error is thrown (callers answer 503 auth_unavailable).
// ─────────────────────────────────────────────────────────────────────────────

const isIntId = (v) => Number.isInteger(v) && v > 0 && v <= 2147483647;
const SID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** True for a session id in UUID form (anything else is never sent to the database). */
export const isSid = (v) => typeof v === 'string' && SID_RE.test(v);

/** States in which mod_callcenter rings the agent or has bridged a queue call (= F-1b CALL_STATES). */
export const AGENT_CALL_STATES = ['Receiving', 'In a queue call'];

/** login_sessions.end_kind → the `reason` of the 401 body and of client:revoked (§8). */
// renewed (§8 Renew): the old token of an in-place sign-in — the browser already has the new one.
export const REASON_BY_END_KIND = { logout: 'signed_out', ended: 'ended', expired: 'expired', idle: 'idle', revoked: 'revoked', renewed: 'no_session' };

const DEFAULT_IDLE_MINUTES = 30;
const idleMinutesOf = (v) => (Number.isInteger(v) && v > 0 ? v : DEFAULT_IDLE_MINUTES);

// The session part, shared by both statements. `s` = this person's row for the token's sid
// (none for another person's sid); `touch` only moves an open, not idle row (a refused
// request never revives an idle session) and only when last_active_at is ≥60 s old. The
// `l.ended_at IS NULL` re-check is on the row being updated (B4): a row ended by a parallel
// transaction after the snapshot of `s` is never touched.
const TOUCH_CTE = `
  touch AS (
    UPDATE login_sessions l SET last_active_at = now()
      FROM s
     WHERE $4::bool AND l.sid = s.sid AND s.ended_at IS NULL AND s.expires_at > now() AND NOT s.idle
       AND l.ended_at IS NULL AND l.last_active_at <= now() - interval '60 seconds'
    RETURNING l.sid)`;
const SESSION_JSON = `
  (SELECT json_build_object(
     'state', CASE WHEN s.ended_at IS NOT NULL THEN 'ended'
                   WHEN s.expires_at <= now() THEN 'expired'
                   WHEN s.idle THEN 'idle' ELSE 'open' END,
     'endKind', s.end_kind, 'endedBy', s.ended_by, 'expiresAt', s.expires_at) FROM s) AS session`;

export const STAFF_SQL = `
  WITH s AS (
    SELECT sid, ended_at, end_kind, ended_by, expires_at,
           (last_active_at <= now() - make_interval(mins => $3::int)) AS idle
      FROM login_sessions WHERE sid = $2::uuid AND user_id = $1::int AND kind = 'staff'),
  ${TOUCH_CTE}
  SELECT id, username, role, permissions, sessions_valid_after, ${SESSION_JSON}
    FROM users WHERE id = $1`;

// §2a.8: a desk session is idle only while the agent is Logged Out and no call is up
// (no ringing / queue-call state, no open call row). The relay's own dialogs are checked
// in JavaScript (opts.hasLiveCall) — they are not in the database.
export const AGENT_SQL = `
  WITH s AS (
    SELECT l.sid, l.ended_at, l.end_kind, l.ended_by, l.expires_at,
           (l.last_active_at <= now() - make_interval(mins => $3::int)
             AND a.status = 'Logged Out' AND COALESCE(a.state, '') <> ALL($5::text[])
             AND NOT EXISTS (SELECT 1 FROM calls c
                              WHERE c.agent_id = a.agent_id AND c.end_time IS NULL
                                AND c.start_time > now() - interval '6 hours')) AS idle
      FROM login_sessions l JOIN agents a ON a.id = l.agent_pk
     WHERE l.sid = $2::uuid AND a.agent_id = $1 AND l.kind = 'agent'),
  ${TOUCH_CTE}
  SELECT agent_id, full_name, active, sessions_valid_after, ${SESSION_JSON}
    FROM agents WHERE agent_id = $1`;

/** Staff user (admin / supervisor) with the token's session, or null. */
export async function loadStaff(userId, db = query, { sid = null, touch = false, idleMinutes } = {}) {
  const id = Number(userId);
  if (!isIntId(id)) return null;
  const { rows } = await db(STAFF_SQL, [id, isSid(sid) ? sid : null, idleMinutesOf(idleMinutes), Boolean(touch)]);
  return rows[0] || null;
}

/** Agent by agents.agent_id (the mod_callcenter name in the desk token) with the token's session, or null. */
export async function loadAgent(agentId, db = query, { sid = null, touch = false, idleMinutes } = {}) {
  if (typeof agentId !== 'string' || !agentId) return null;
  const { rows } = await db(AGENT_SQL,
    [agentId, isSid(sid) ? sid : null, idleMinutesOf(idleMinutes), Boolean(touch), AGENT_CALL_STATES]);
  return rows[0] || null;
}

/**
 * True when a token issued at `iat` (JWT seconds) is older than the person's cut-off.
 * Cut-offs are written in whole seconds (password / PIN reset), so a sign-in in the
 * same second as the reset is still valid.
 */
export function issuedBeforeCutoff(iat, validAfter) {
  if (!validAfter) return false;
  const cutoff = Math.floor(new Date(validAfter).getTime() / 1000);
  if (!Number.isFinite(cutoff)) return false;
  return !Number.isFinite(Number(iat)) || Number(iat) < cutoff;
}

const toIso = (v) => { const d = new Date(v); return Number.isFinite(d.getTime()) ? d.toISOString() : null; };

/** The session verdict for a loaded person row (person already accepted). */
function sessionVerdict(row, decoded, { allowIdle = false } = {}) {
  const s = row.session;
  if (!s || !s.state) return { ok: false, reason: 'no_session' };
  if (s.state === 'ended') {
    const reason = REASON_BY_END_KIND[s.endKind] || 'revoked';
    return reason === 'ended' && s.endedBy ? { ok: false, reason, endedBy: String(s.endedBy) } : { ok: false, reason };
  }
  // lapsed: the row is still open in the database — the caller ends it at once (§8 Expiry / idle).
  if (s.state === 'expired') return { ok: false, reason: 'expired', lapsed: true };
  if (s.state === 'idle' && !allowIdle) return { ok: false, reason: 'idle', lapsed: true };
  // Second guard (F-1a): password / PIN reset after this token was issued.
  if (issuedBeforeCutoff(decoded.iat, row.sessions_valid_after)) return { ok: false, reason: 'revoked' };
  return { ok: true, session: { sid: decoded.sid, expiresAt: toIso(s.expiresAt) } };
}

/**
 * Check a verified staff token against the database.
 * @param {object} [opts] { touch: move last_active_at (X-User-Active / write), idleMinutes }
 * @returns {{ ok: true, user: object, session: {sid, expiresAt} } | { ok: false, reason: string, endedBy?: string }}
 */
export async function checkStaff(decoded, db = query, opts = {}) {
  const u = await loadStaff(decoded?.id, db, { ...opts, sid: decoded?.sid });
  if (!u || (u.role !== 'admin' && u.role !== 'supervisor')) return { ok: false, reason: 'revoked' };
  const v = sessionVerdict(u, decoded);
  if (!v.ok) return v;
  return {
    ok: true,
    session: v.session,
    // Same shape as the token payload used before F-1a (id, username, role, permissions,
    // iat, exp) — role and permissions are the live database values — plus sid (0d).
    user: {
      id: u.id, username: u.username, role: u.role,
      permissions: Array.isArray(u.permissions) ? u.permissions : [],
      iat: decoded.iat, exp: decoded.exp, sid: decoded.sid,
    },
  };
}

/**
 * Check a verified agent token against the database (missing, inactive, reset or no open
 * desk session → refused).
 * @param {object} [opts] { touch, idleMinutes, hasLiveCall(agentId) — the relay has a live dialog }
 * @returns {{ ok: true, agent: object, session: {sid, expiresAt} } | { ok: false, reason: string, endedBy?: string }}
 */
export async function checkAgent(decoded, db = query, opts = {}) {
  const a = await loadAgent(decoded?.agentId, db, { ...opts, sid: decoded?.sid });
  if (!a || a.active === false) return { ok: false, reason: 'revoked' };
  // §2a.8: never idle while the browser phone still carries a call.
  let allowIdle = false;
  if (a.session?.state === 'idle' && typeof opts.hasLiveCall === 'function') {
    try { allowIdle = Boolean(opts.hasLiveCall(a.agent_id)); } catch { allowIdle = true; }
  }
  const v = sessionVerdict(a, decoded, { allowIdle });
  if (!v.ok) return v;
  return { ok: true, session: v.session, agent: { agentId: a.agent_id, fullName: a.full_name, sid: decoded.sid } };
}
