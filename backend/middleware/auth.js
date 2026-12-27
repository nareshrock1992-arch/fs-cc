import jwt from 'jsonwebtoken';
import { config } from '../config/index.js';
import { checkStaff, checkAgent, isSid } from '../services/principalService.js';
import { getSipRelay } from '../services/sipRelayService.js';

const { secret } = config.jwt;

// F-1a D3 (immediate revocation, no cache): after the signature/expiry check the person
// is read from the database on EVERY request. req.user carries the LIVE role and
// permissions; a deleted user, a deactivated or deleted agent, or a token issued before
// a password / PIN reset is refused with 401 session_revoked.
export const SESSION_REVOKED = { error: 'Your session has ended. Please sign in again.', code: 'session_revoked' };
export const SESSION_EXPIRED = { error: 'Invalid or expired token', code: 'session_expired' };
// 0d §8 / §2a.14: the session could not be checked (database error). Nobody is signed out.
export const AUTH_UNAVAILABLE = { error: "Can't check your sign-in right now. Please try again.", code: 'auth_unavailable' };

// 0d §8: the 401 body — reason ended | signed_out | expired | idle | revoked | no_session,
// endedBy (display name) only when someone ended it.
const REVOKED_TEXT = {
  ended: 'Your session was ended. Please sign in again.',
  signed_out: 'You signed out on this device. Please sign in again.',
  expired: 'Your session has reached its time limit. Please sign in again.',
  idle: 'You were signed out after a period of inactivity. Please sign in again.',
  revoked: 'Your session has ended. Please sign in again.',
  no_session: 'Your session has ended. Please sign in again.',
};
export function sessionRevokedBody(result) {
  const reason = REVOKED_TEXT[result?.reason] ? result.reason : 'revoked';
  const body = { error: REVOKED_TEXT[reason], code: 'session_revoked', reason };
  if (reason === 'ended' && result?.endedBy) {
    body.endedBy = result.endedBy;
    body.error = `Your session was ended by ${result.endedBy}. Please sign in again.`;
  }
  return body;
}

// 0d §8: activity = X-User-Active: 1 (a real key / click / focus within 60 s) or any write.
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
export const isUserActivity = (req) => WRITE_METHODS.has(String(req.method || '').toUpperCase())
  || String(req.headers?.['x-user-active'] ?? '') === '1';

/**
 * §8 Expiry / idle found on a request: the row is ended at once through the session service
 * (same path as the job: sockets, browser phone, D-S4). Fire-and-forget — the request still
 * gets its 401; errors are logged. Loaded lazily so this module does not pull the service in.
 */
export function endLapsed(result, who) {
  if (!result?.lapsed) return;
  import('../services/loginSessionService.js')
    .then((m) => m.endLapsedSession({ ...who, endKind: result.reason }))
    .catch((err) => console.error('[auth] could not end a lapsed session:', err?.message));
}

function setExpiresHeader(res, session) {
  if (session?.expiresAt) res.set?.('X-Session-Expires-At', session.expiresAt);
}

const STAFF_CHECKED = Symbol('staffChecked');

function bearer(req) {
  const header = req.headers?.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7) : null;
}

/**
 * 0d B2: the token's exp IS the session maximum (expires_at), so an expired session always
 * fails the signature check first. A token that is correctly signed (HS256) and only past its
 * exp is a lapsed session when it carries a sid: { expired: decoded }. Anything else → null.
 * The signature is checked again (ignoreExpiration), never just decoded. Algorithm pinned
 * to HS256 (0d §2a.12: no 'none', no algorithm confusion).
 */
export function verifyToken(token, key = secret) {
  try { return { decoded: jwt.verify(token, key, { algorithms: ['HS256'] }) }; } catch (err) {
    if (err?.name !== 'TokenExpiredError') return null;
  }
  try {
    const decoded = jwt.verify(token, key, { algorithms: ['HS256'], ignoreExpiration: true });
    return isSid(decoded?.sid) ? { expired: decoded } : null;
  } catch { return null; }
}

/** B2: an expired token with a sid → the row is ended (fire-and-forget) and the 401 says expired. */
export const EXPIRED_RESULT = Object.freeze({ ok: false, reason: 'expired', lapsed: true });

export async function requireAuth(req, res, next) {
  // Already checked in this request (e.g. /api/users runs requireAuth after the global one).
  if (req[STAFF_CHECKED] && req.user) return next();
  const token = bearer(req);
  if (!token) {
    return res.status(401).json({ error: 'No token provided' });
  }
  const v = verifyToken(token);
  if (!v) return res.status(401).json(SESSION_EXPIRED);
  if (v.expired) {
    if (v.expired.role === 'agent') return res.status(403).json({ error: 'Agent tokens cannot access the admin API' });
    endLapsed(EXPIRED_RESULT, { kind: 'staff', userId: v.expired.id, sid: v.expired.sid });
    return res.status(401).json(sessionRevokedBody(EXPIRED_RESULT));
  }
  const { decoded } = v;
  // Agent Desktop tokens (role:'agent') are only valid on /api/agent-desk/*.
  // Without this check any agent could read the admin API (all live calls with
  // caller numbers, all agents, stats) with the token issued at desk login.
  if (decoded.role === 'agent') {
    return res.status(403).json({ error: 'Agent tokens cannot access the admin API' });
  }
  let result;
  try {
    result = await checkStaff(decoded, undefined, { touch: isUserActivity(req), idleMinutes: config.sessions?.idleMinutes });
  } catch (err) {
    console.error('[auth] session check failed:', err?.message);
    return res.status(503).json(AUTH_UNAVAILABLE);   // 0d §2a.14: fail closed, nobody signed out
  }
  if (!result.ok) {
    endLapsed(result, { kind: 'staff', userId: decoded.id, sid: decoded.sid });
    return res.status(401).json(sessionRevokedBody(result));
  }
  setExpiresHeader(res, result.session);
  req.user = result.user;
  req.sessionId = result.session?.sid;
  req[STAFF_CHECKED] = true;
  next();
}

export function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Admin access required' });
  }
  next();
}

// Passes if the user is admin (implicitly all permissions) OR holds the named permission.
export function requirePermission(permission) {
  return function (req, res, next) {
    const u = req.user;
    if (!u) return res.status(401).json({ error: 'Authentication required' });
    if (u.role === 'admin') return next();
    const perms = Array.isArray(u.permissions) ? u.permissions : [];
    if (perms.includes(permission)) return next();
    return res.status(403).json({ error: 'Insufficient permissions' });
  };
}

// Explicit permission check for field-level reveals (e.g. full caller ID in the
// pre-queue monitor). Unlike requirePermission(), this does NOT grant admins an
// implicit pass — the permission must be explicitly present in the user's
// permissions list (Option B: least privilege, no admin bypass). Used to decide,
// per authenticated user, whether to reveal sensitive data; never weakens the
// route-level auth that still gates access.
export function hasExplicitPermission(user, permission) {
  return Array.isArray(user?.permissions) && user.permissions.includes(permission);
}

// Field-level permission check that mirrors the app's standard authorization
// model: admins implicitly hold every permission, otherwise the permission must
// be explicitly present. Used to decide, per authenticated user, whether to
// reveal sensitive data (e.g. the full caller ID in the pre-queue monitor).
export function hasPermission(user, permission) {
  return user?.role === 'admin' || hasExplicitPermission(user, permission);
}

// Passes if the user is a supervisor-class role (admin or supervisor). Used by
// live supervisor-only reads such as the pre-queue monitor. Additive — does not
// change the semantics of any existing route.
export function requireSupervisor(req, res, next) {
  const role = req.user?.role;
  if (role === 'admin' || role === 'supervisor') return next();
  return res.status(403).json({ error: 'Supervisor access required' });
}

// Used by Agent Desktop routes only — tokens carry role:'agent'. The agent is read from
// the database on every request (D3): missing, deactivated or reset → 401 session_revoked.
// A call in progress is not touched by this (no FreeSWITCH command is sent here).
export async function requireAgentAuth(req, res, next) {
  const token = bearer(req);
  if (!token) return res.status(401).json({ error: 'No token provided' });
  const v = verifyToken(token);
  if (!v) return res.status(401).json(SESSION_EXPIRED);
  if (v.expired) {
    if (v.expired.role !== 'agent') return res.status(403).json({ error: 'Agent token required' });
    endLapsed(EXPIRED_RESULT, { kind: 'agent', agentId: v.expired.agentId, sid: v.expired.sid });
    return res.status(401).json(sessionRevokedBody(EXPIRED_RESULT));
  }
  const { decoded } = v;
  if (decoded.role !== 'agent') {
    return res.status(403).json({ error: 'Agent token required' });
  }
  let result;
  try {
    result = await checkAgent(decoded, undefined, {
      touch: isUserActivity(req), idleMinutes: config.sessions?.idleMinutes,
      hasLiveCall: (agentId) => Boolean(getSipRelay()?.hasLiveDialog?.(agentId)),   // §2a.8
    });
  } catch (err) {
    console.error('[auth] desk session check failed:', err?.message);
    return res.status(503).json(AUTH_UNAVAILABLE);
  }
  if (!result.ok) {
    endLapsed(result, { kind: 'agent', agentId: decoded.agentId, sid: decoded.sid });
    return res.status(401).json(sessionRevokedBody(result));
  }
  setExpiresHeader(res, result.session);
  req.sessionId     = result.session?.sid;
  req.agentId       = result.agent.agentId;
  req.agentFullName = result.agent.fullName;
  next();
}

export { secret as JWT_SECRET };
