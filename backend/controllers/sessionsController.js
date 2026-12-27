// ─────────────────────────────────────────────────────────────────────────────
// FS-CC 0d PR 2a — sign-in session APIs (brief fscc-0d-sessions-revocation.md §2.8, §2.10, §2a.17).
//
//   Security (staff):  GET  /api/security/sessions?status=open|ended&kind=staff|agent&person=
//                      GET  /api/security/sessions/:sid
//                      POST /api/security/sessions/:sid/end          { reason? }
//                      POST /api/security/people/:kind/:id/end-sessions { reason? }
//   Own (portal):      GET  /api/auth/sessions,       POST /api/auth/sessions/end-others
//   Own (desk):        GET  /api/agent-desk/sessions, POST /api/agent-desk/sessions/end-others
//
// Who sees / ends what (§2.8):
//   admin                                  every staff and desk session (own current one: Sign out)
//   supervisor with change_agent_state     desk sessions + own sessions
//   supervisor without it                  own sessions only
// A session outside the caller's scope and an unknown sid answer the same 404 (§2a.17), and the
// scope check comes before the 409 "already ended". Responses never contain tokens.
// Ends are limited to 60 per 5 minutes per person (not per IP: nginx is one IP).
// ─────────────────────────────────────────────────────────────────────────────
import { query } from '../db/pool.js';
import { writeAudit } from '../services/auditService.js';
import { endStaffSessions, endAgentSessions, requestIp } from '../services/loginSessionService.js';
import { AGENT_CALL_STATES, isSid } from '../services/principalService.js';
import { getSipRelay } from '../services/sipRelayService.js';

export const END_LIMIT = { max: 60, windowMs: 5 * 60_000 };
const NOT_FOUND = { error: 'Session not found', code: 'not_found' };
const ALREADY_ENDED = { error: 'This session has already ended.', code: 'already_ended' };
const OWN_SESSION = { error: 'This is your current session — use Sign out.', code: 'own_session' };
const PERSON_NOT_FOUND = { error: 'Person not found', code: 'not_found' };

const clipReason = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : null);
const canSeeAgents = (u) => u?.role === 'admin' || (Array.isArray(u?.permissions) && u.permissions.includes('change_agent_state'));

// ── End-action limit (per actor, sliding window) ─────────────────────────────
const hits = new Map();
export function _resetEndLimit() { hits.clear(); }
function overLimit(key, now = Date.now()) {
  const list = (hits.get(key) || []).filter((t) => t > now - END_LIMIT.windowMs);
  if (list.length >= END_LIMIT.max) { hits.set(key, list); return Math.ceil((list[0] + END_LIMIT.windowMs - now) / 1000); }
  list.push(now); hits.set(key, list);
  return 0;
}
function limited(res, key) {
  const wait = overLimit(key);
  if (!wait) return false;
  res.set?.('Retry-After', String(Math.max(1, wait)));
  res.status(429).json({ error: 'Too many sign-out actions. Try again in a few minutes.', code: 'rate_limited' });
  return true;
}

// ── Reading ──────────────────────────────────────────────────────────────────
const SELECT = `
  SELECT s.sid, s.kind, s.app, s.user_id, u.username, u.role AS staff_role,
         a.agent_id, a.full_name, a.state AS agent_state,
         s.browser, s.os, s.device, host(s.ip) AS ip, s.created_at, s.last_active_at, s.expires_at,
         s.ended_at, s.end_kind, s.ended_by, s.end_reason
    FROM login_sessions s
    LEFT JOIN users  u ON u.id = s.user_id
    LEFT JOIN agents a ON a.id = s.agent_pk`;

/** SQL condition + params for the caller's scope (§2.8). `p` = first free parameter number. */
function scopeOf(user, p) {
  if (user.role === 'admin') return { sql: 'TRUE', params: [] };
  if (canSeeAgents(user)) return { sql: `(s.kind = 'agent' OR (s.kind = 'staff' AND s.user_id = $${p}))`, params: [user.id] };
  return { sql: `(s.kind = 'staff' AND s.user_id = $${p})`, params: [user.id] };
}

function onCall(r) {
  if (r.kind !== 'agent' || r.ended_at) return false;
  return AGENT_CALL_STATES.includes(r.agent_state) || Boolean(getSipRelay()?.hasLiveDialog?.(r.agent_id));
}

/** The public shape of one row (no tokens; `current` = the caller's own session). */
export function toSession(r, currentSid = null) {
  const staff = r.kind === 'staff';
  return {
    sid: r.sid,
    kind: r.kind,
    app: r.app,
    person: staff
      ? { kind: 'staff', id: r.user_id, name: r.username, role: r.staff_role }
      : { kind: 'agent', id: r.agent_id, name: r.full_name || r.agent_id, role: 'agent' },
    device: { browser: r.browser, os: r.os, type: r.device },
    ip: r.ip,
    signedInAt: r.created_at,
    lastActiveAt: r.last_active_at,
    expiresAt: r.expires_at,
    status: r.ended_at ? 'ended' : (new Date(r.expires_at) <= new Date() ? 'expired' : 'open'),
    endedAt: r.ended_at,
    endKind: r.end_kind,
    endedBy: r.ended_by,
    endReason: r.end_reason,
    onCall: onCall(r),
    current: Boolean(currentSid) && r.sid === currentSid,
  };
}

async function loadInScope(user, sid) {
  if (!isSid(sid)) return null;
  const sc = scopeOf(user, 2);
  const { rows } = await query(`${SELECT} WHERE s.sid = $1::uuid AND ${sc.sql}`, [sid, ...sc.params]);
  return rows[0] || null;
}

// GET /api/security/sessions
export async function listSessions(req, res) {
  const status = req.query.status === 'ended' ? 'ended' : 'open';
  const where = []; const params = [];
  const sc = scopeOf(req.user, 1);
  where.push(sc.sql); params.push(...sc.params);
  where.push(status === 'open' ? 's.ended_at IS NULL' : `s.ended_at IS NOT NULL AND s.ended_at > now() - interval '7 days'`);
  if (req.query.kind === 'staff' || req.query.kind === 'agent') { params.push(req.query.kind); where.push(`s.kind = $${params.length}`); }
  const person = typeof req.query.person === 'string' ? req.query.person.trim().slice(0, 64) : '';
  if (person) {
    params.push(`%${person.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    const n = params.length;
    where.push(`(u.username ILIKE $${n} OR a.agent_id ILIKE $${n} OR a.full_name ILIKE $${n})`);
  }
  const order = status === 'open' ? 's.last_active_at DESC' : 's.ended_at DESC';
  const { rows } = await query(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT 500`, params);
  res.json({ status, sessions: rows.map((r) => toSession(r, req.user.sid)) });
}

// GET /api/security/sessions/:sid
export async function getSession(req, res) {
  const r = await loadInScope(req.user, req.params.sid);
  if (!r) return res.status(404).json(NOT_FOUND);
  res.json({ session: toSession(r, req.user.sid) });
}

const staffEnd = (req, extra = {}) => ({
  endKind: 'ended', endedBy: req.user.username, endedByIp: requestIp(req), actorRole: req.user.role,
  endReason: clipReason(req.body?.reason), ...extra,
});

// POST /api/security/sessions/:sid/end
export async function endSession(req, res) {
  const r = await loadInScope(req.user, req.params.sid);   // scope before the 409 (§2a.17)
  if (!r) return res.status(404).json(NOT_FOUND);
  if (r.ended_at) return res.status(409).json(ALREADY_ENDED);
  if (r.sid === req.user.sid) return res.status(400).json(OWN_SESSION);
  if (limited(res, `staff:${req.user.id}`)) return;
  const wasOnCall = onCall(r);
  let ended; let loggedOut = false;
  if (r.kind === 'staff') {
    ended = await endStaffSessions(r.user_id, { sids: [r.sid] }, staffEnd(req, { audit: false }));
  } else {
    const out = await endAgentSessions(r.agent_id, { sids: [r.sid] }, staffEnd(req, { audit: false }));
    ended = out.sids; loggedOut = out.loggedOut;
  }
  if (!ended.length) return res.status(409).json(ALREADY_ENDED);   // ended by someone else meanwhile
  // §2.11: SESSION_ENDED with who, IP, target, reason and whether the agent was on a call.
  await writeAudit({ actor: req.user.username, actorRole: req.user.role, action: 'SESSION_ENDED',
    entityType: r.kind === 'staff' ? 'user' : 'agent', entityId: r.kind === 'staff' ? r.username : r.agent_id,
    newValue: { sids: ended, count: ended.length, end_kind: 'ended', reason: clipReason(req.body?.reason),
      ip: requestIp(req), app: r.app, on_call: wasOnCall, logged_out: loggedOut } });
  res.json({ ok: true, ended: ended.length, loggedOut, onCall: wasOnCall });
}

// POST /api/security/people/:kind/:id/end-sessions
export async function endPersonSessions(req, res) {
  const { kind, id } = req.params;
  const reason = clipReason(req.body?.reason);
  if (kind === 'staff') {
    // Only admins end staff sessions of others; for a supervisor the route answers 404 (§2a.17).
    const uid = Number(id);
    if (req.user.role !== 'admin' || !Number.isInteger(uid) || uid <= 0 || uid > 2147483647) return res.status(404).json(PERSON_NOT_FOUND);
    const { rows } = await query(`SELECT id, username FROM users WHERE id = $1`, [uid]);
    if (!rows[0]) return res.status(404).json(PERSON_NOT_FOUND);
    if (limited(res, `staff:${req.user.id}`)) return;
    const self = uid === req.user.id;
    const ended = await endStaffSessions(uid, { all: true, exceptSid: self ? req.user.sid : null },
      staffEnd(req, { audit: false, entityName: rows[0].username }));
    await writeAudit({ actor: req.user.username, actorRole: req.user.role, action: 'SESSIONS_ENDED_ALL', entityType: 'user',
      entityId: rows[0].username, newValue: { count: ended.length, sids: ended, reason, kept_own: self, ip: requestIp(req) } });
    return res.json({ ok: true, ended: ended.length });
  }
  if (kind === 'agent') {
    if (!canSeeAgents(req.user) || typeof id !== 'string' || !id || id.length > 64) return res.status(404).json(PERSON_NOT_FOUND);
    const { rows } = await query(`SELECT agent_id FROM agents WHERE agent_id = $1`, [id]);
    if (!rows[0]) return res.status(404).json(PERSON_NOT_FOUND);
    if (limited(res, `staff:${req.user.id}`)) return;
    const out = await endAgentSessions(rows[0].agent_id, { all: true }, staffEnd(req, { audit: false }));
    await writeAudit({ actor: req.user.username, actorRole: req.user.role, action: 'SESSIONS_ENDED_ALL', entityType: 'agent',
      entityId: rows[0].agent_id, newValue: { count: out.sids.length, sids: out.sids, reason, logged_out: out.loggedOut, ip: requestIp(req) } });
    return res.json({ ok: true, ended: out.sids.length, loggedOut: out.loggedOut });
  }
  return res.status(404).json(PERSON_NOT_FOUND);
}

// ── Own sessions ─────────────────────────────────────────────────────────────
async function ownRows(kindSql, param) {
  const { rows } = await query(`${SELECT} WHERE ${kindSql} AND s.ended_at IS NULL ORDER BY s.last_active_at DESC LIMIT 50`, [param]);
  return rows;
}

// GET /api/auth/sessions
export async function mySessions(req, res) {
  const rows = await ownRows(`s.kind = 'staff' AND s.user_id = $1`, req.user.id);
  res.json({ sessions: rows.map((r) => toSession(r, req.user.sid)) });
}

// POST /api/auth/sessions/end-others
export async function myEndOthers(req, res) {
  if (limited(res, `staff:${req.user.id}`)) return;
  const ended = await endStaffSessions(req.user.id, { all: true, exceptSid: req.user.sid },
    { endKind: 'ended', endedBy: req.user.username, endedByIp: requestIp(req), actorRole: req.user.role,
      endReason: 'other_device', audit: false });
  await writeAudit({ actor: req.user.username, actorRole: req.user.role, action: 'SESSIONS_ENDED_ALL', entityType: 'user',
    entityId: req.user.username, newValue: { count: ended.length, sids: ended, self: true, ip: requestIp(req) } });
  res.json({ ok: true, ended: ended.length });
}

// GET /api/agent-desk/sessions
export async function agentSessions(req, res) {
  const rows = await ownRows(`s.kind = 'agent' AND a.agent_id = $1`, req.agentId);
  res.json({ sessions: rows.map((r) => toSession(r, req.sessionId)) });
}

// POST /api/agent-desk/sessions/end-others
// The current desk stays signed in, so the agent's status is never touched ('none'). The other
// desks are told "ended by <me>" (end kind 'ended'), not "you signed out on this device".
export async function agentEndOthers(req, res) {
  if (limited(res, `agent:${req.agentId}`)) return;
  const out = await endAgentSessions(req.agentId, { all: true, exceptSid: req.sessionId },
    { endKind: 'ended', endedBy: req.agentId, endedByIp: requestIp(req), actorRole: 'agent', endReason: 'other_device', audit: false },
    { logout: 'none' });
  await writeAudit({ actor: req.agentId, actorRole: 'agent', action: 'SESSIONS_ENDED_ALL', entityType: 'agent',
    entityId: req.agentId, newValue: { count: out.sids.length, sids: out.sids, self: true, ip: requestIp(req) } });
  res.json({ ok: true, ended: out.sids.length });
}
