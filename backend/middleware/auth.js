import jwt from 'jsonwebtoken';
import { config } from '../config/index.js';
import { checkStaff, checkAgent } from '../services/principalService.js';

const { secret } = config.jwt;

// F-1a D3 (immediate revocation, no cache): after the signature/expiry check the person
// is read from the database on EVERY request. req.user carries the LIVE role and
// permissions; a deleted user, a deactivated or deleted agent, or a token issued before
// a password / PIN reset is refused with 401 session_revoked.
export const SESSION_REVOKED = { error: 'Your session has ended. Please sign in again.', code: 'session_revoked' };
export const SESSION_EXPIRED = { error: 'Invalid or expired token', code: 'session_expired' };

const STAFF_CHECKED = Symbol('staffChecked');

function bearer(req) {
  const header = req.headers?.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7) : null;
}

function verify(token) {
  try { return jwt.verify(token, secret); } catch { return null; }
}

export async function requireAuth(req, res, next) {
  // Already checked in this request (e.g. /api/users runs requireAuth after the global one).
  if (req[STAFF_CHECKED] && req.user) return next();
  const token = bearer(req);
  if (!token) {
    return res.status(401).json({ error: 'No token provided' });
  }
  const decoded = verify(token);
  if (!decoded) return res.status(401).json(SESSION_EXPIRED);
  // Agent Desktop tokens (role:'agent') are only valid on /api/agent-desk/*.
  // Without this check any agent could read the admin API (all live calls with
  // caller numbers, all agents, stats) with the token issued at desk login.
  if (decoded.role === 'agent') {
    return res.status(403).json({ error: 'Agent tokens cannot access the admin API' });
  }
  let result;
  try {
    result = await checkStaff(decoded);
  } catch (err) {
    return next(err);   // database down: fail closed (500 through the error handler)
  }
  if (!result.ok) return res.status(401).json(SESSION_REVOKED);
  req.user = result.user;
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
  const decoded = verify(token);
  if (!decoded) return res.status(401).json(SESSION_EXPIRED);
  if (decoded.role !== 'agent') {
    return res.status(403).json({ error: 'Agent token required' });
  }
  let result;
  try {
    result = await checkAgent(decoded);
  } catch (err) {
    return next(err);
  }
  if (!result.ok) return res.status(401).json(SESSION_REVOKED);
  req.agentId       = result.agent.agentId;
  req.agentFullName = result.agent.fullName;
  next();
}

export { secret as JWT_SECRET };
