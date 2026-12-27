import bcrypt from 'bcryptjs';
import { query } from '../db/pool.js';
import { writeAudit, staffActor } from '../services/auditService.js';
import { revokeSockets } from '../services/socketRegistry.js';
import { signStaffToken } from './authController.js';
import { endStaffSessions, revokeSessionSockets, requestIp } from '../services/loginSessionService.js';

const SAFE_COLS = `id, username, role, permissions, monitor_extension, monitor_gateway, created_at`;

// M3: the extension FreeSWITCH rings when this supervisor/admin presses Listen — on this system
// (digits), or on another phone system through a SIP gateway (digits or +E.164).
const MONITOR_EXT_RE = /^[0-9]{2,15}$/;
const MONITOR_GW_NUMBER_RE = /^\+?[0-9]{2,15}$/;
const GATEWAY_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

const DUPLICATE_USERNAME = 'A user with that username already exists';

const VALID_PERMISSIONS = ['view_reports', 'change_agent_state', 'manage_break_codes', 'manage_dispositions', 'view_caller_id', 'view_activity_log', 'manage_business_hours', 'evaluate_calls'];

// Activity log (M2): who changed which account. Never records passwords or hashes.
const auditUser = (req, action, user, oldValue, newValue) =>
  writeAudit({ ...staffActor(req), action, entityType: 'user', entityId: user?.username ?? user?.id, oldValue, newValue });

export async function listUsers(_req, res) {
  const { rows } = await query(`SELECT ${SAFE_COLS} FROM users ORDER BY created_at`);
  res.json(rows);
}

// Server-side password minimum (F-1a). Applies to new passwords only (create, reset);
// existing users keep signing in with what they have.
export const PASSWORD_MIN = 10;
const PASSWORD_ERROR = `Password must be at least ${PASSWORD_MIN} characters`;
const passwordTooShort = (p) => typeof p !== 'string' || p.length < PASSWORD_MIN;

export async function createUser(req, res) {
  const { username, password, role = 'supervisor' } = req.body || {};
  if (!username?.trim() || !password) {
    return res.status(400).json({ error: 'username and password are required' });
  }
  if (!['admin', 'supervisor'].includes(role)) {
    return res.status(400).json({ error: 'role must be admin or supervisor' });
  }
  if (passwordTooShort(password)) return res.status(400).json({ error: PASSWORD_ERROR });
  const hash = await bcrypt.hash(password, 10);
  let rows;
  try {
    ({ rows } = await query(
      `INSERT INTO users (username, password_hash, role) VALUES ($1,$2,$3)
       RETURNING ${SAFE_COLS}`,
      [username.trim().toLowerCase(), hash, role]
    ));
  } catch (err) {
    if (err?.code === '23505') return res.status(409).json({ error: DUPLICATE_USERNAME });
    throw err;
  }
  await auditUser(req, 'USER_CREATED', rows[0], null, { username: rows[0].username, role: rows[0].role });
  res.status(201).json(rows[0]);
}

// F-1a P4: the last admin can be neither demoted nor deleted. The guard is inside the
// same statement as the change: the CTE locks every admin row (FOR UPDATE, fixed order),
// so of two parallel requests the second waits, re-reads the admins and is refused.
export const LAST_ADMIN_ERROR = 'Cannot remove the last admin';
export const UPDATE_USER_SQL =
  `WITH admins AS (SELECT id FROM users WHERE role='admin' ORDER BY id FOR UPDATE),
        prev AS (SELECT username, role FROM users WHERE id=$3)
   UPDATE users SET username=$1, role=$2 WHERE id=$3
      AND (role <> 'admin' OR $2::text = 'admin' OR (SELECT count(*) FROM admins) > 1)
   RETURNING ${SAFE_COLS}, (SELECT username FROM prev) AS previous_username, (SELECT role FROM prev) AS previous_role`;
// 0d §2.4: open_sids = the user's open sign-in sessions, read in the same statement (the rows
// go with the user, ON DELETE CASCADE) so their live connections can be disconnected.
export const DELETE_USER_SQL =
  `WITH admins AS (SELECT id FROM users WHERE role='admin' ORDER BY id FOR UPDATE),
        open AS (SELECT sid FROM login_sessions WHERE user_id=$1 AND ended_at IS NULL)
   DELETE FROM users WHERE id=$1
      AND (role <> 'admin' OR (SELECT count(*) FROM admins) > 1)
   RETURNING id, username, role, (SELECT array_agg(sid) FROM open) AS open_sids`;

const isUniqueViolation = (err) => err?.code === '23505';

export async function updateUser(req, res) {
  const id = parseInt(req.params.id);
  const { username, role } = req.body || {};
  if (!username?.trim()) return res.status(400).json({ error: 'username is required' });
  if (!['admin', 'supervisor'].includes(role)) {
    return res.status(400).json({ error: 'role must be admin or supervisor' });
  }
  // One statement: last-admin guard, read the previous name/role (for the activity log) and update.
  let rows;
  try {
    ({ rows } = await query(UPDATE_USER_SQL, [username.trim().toLowerCase(), role, id]));
  } catch (err) {
    if (isUniqueViolation(err)) return res.status(409).json({ error: DUPLICATE_USERNAME });
    throw err;
  }
  if (!rows[0]) {
    // Nothing changed: either no such user, or the guard refused the last admin.
    const { rows: t } = await query(`SELECT role FROM users WHERE id=$1`, [id]);
    if (t[0]?.role === 'admin') return res.status(400).json({ error: LAST_ADMIN_ERROR });
    return res.status(404).json({ error: 'User not found' });
  }
  const { previous_username, previous_role, ...user } = rows[0];
  await auditUser(req, 'USER_UPDATED', user,
    previous_username ? { username: previous_username, role: previous_role } : null,
    { username: user.username, role: user.role });
  // D3: a changed role applies to the next request already; live connections re-check now
  // (only when something really changed — a no-op save leaves the connection alone).
  if (previous_username !== user.username || previous_role !== user.role) {
    revokeSockets({ userId: user.id }, 'account_changed');
  }
  res.json(user);
}

export async function deleteUser(req, res) {
  const id = parseInt(req.params.id);
  // One statement: the last-admin guard and the delete (see DELETE_USER_SQL).
  const { rows } = await query(DELETE_USER_SQL, [id]);
  if (!rows[0]) {
    const { rows: t } = await query(`SELECT role FROM users WHERE id=$1`, [id]);
    if (t[0]?.role === 'admin') return res.status(400).json({ error: LAST_ADMIN_ERROR });
    return res.status(204).end();   // unknown user: 204 as before
  }
  await auditUser(req, 'USER_DELETED', rows[0], { username: rows[0].username, role: rows[0].role }, null);
  revokeSessionSockets(rows[0].open_sids || [], 'revoked');
  revokeSockets({ userId: rows[0].id }, 'account_removed');
  res.status(204).end();
}

export async function updatePermissions(req, res) {
  const id = parseInt(req.params.id);
  const { permissions } = req.body || {};
  if (!Array.isArray(permissions)) {
    return res.status(400).json({ error: 'permissions must be an array' });
  }
  const invalid = permissions.filter(p => !VALID_PERMISSIONS.includes(p));
  if (invalid.length) {
    return res.status(400).json({ error: `Unknown permissions: ${invalid.join(', ')}` });
  }
  // One statement: read the previous rights (for the activity log) and update.
  const { rows } = await query(
    `WITH prev AS (SELECT permissions FROM users WHERE id=$2)
     UPDATE users SET permissions=$1 WHERE id=$2
     RETURNING ${SAFE_COLS}, (SELECT permissions FROM prev) AS previous_permissions`,
    [permissions, id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'User not found' });
  const { previous_permissions: prev, ...user } = rows[0];
  await auditUser(req, 'USER_PERMISSIONS_SET', user, { permissions: prev ?? [] }, { permissions: user.permissions });
  const same = (a, b) => JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...(b ?? [])].sort());
  if (!same(prev, user.permissions)) revokeSockets({ userId: user.id }, 'permissions_changed');
  res.json(user);
}

// D3: a password reset ends ALL of the user's older sessions (tokens issued before
// sessions_valid_after are refused, middleware/auth.js) — also when an admin resets their
// own password, so a session opened with a stolen password does not survive. The cut-off
// is taken from the Node clock in whole seconds, the same clock and unit as the token's
// iat, so a sign-in in the same second as the reset still works. An own reset answers
// with a fresh token { ok, token } so the admin stays signed in.
export const nowSeconds = () => Math.floor(Date.now() / 1000);

export async function resetPassword(req, res) {
  const id = parseInt(req.params.id);
  const { password } = req.body || {};
  if (passwordTooShort(password)) return res.status(400).json({ error: PASSWORD_ERROR });
  const hash = await bcrypt.hash(password, 10);
  const cutoff = nowSeconds();
  const { rows } = await query(
    `UPDATE users SET password_hash=$1, sessions_valid_after = to_timestamp($3::bigint)
      WHERE id=$2 RETURNING ${SAFE_COLS}`,
    [hash, id, cutoff]
  );
  if (!rows[0]) return res.status(404).json({ error: 'User not found' });
  await auditUser(req, 'USER_PASSWORD_RESET', rows[0], null, null);   // the fact only, never the password
  // 0d §2.4 / §2a.10: the sign-in sessions end too (sessions_valid_after stays as a second
  // guard). An own reset keeps THIS session: the fresh token carries the current sid.
  const own = Number(req.user?.id) === id;
  const keepSid = own ? req.user?.sid : null;
  // B8: the password is already changed and sessions_valid_after already refuses every older
  // token, so a failure to end the rows is logged and the answer (with the own new token) stands.
  try {
    await endStaffSessions(id, { all: true, exceptSid: keepSid }, {
      endKind: 'revoked', endedBy: req.user?.username, endedByIp: requestIp(req), actorRole: req.user?.role,
      endReason: 'password_reset', entityName: rows[0].username });
  } catch (err) {
    console.error(`[users] sign-in sessions of user ${id} not ended after the password reset: ${err?.message}`);
  }
  revokeSockets({ userId: id }, 'password_reset');
  if (own) {
    // Own reset: a new token issued at the cut-off (iat = cutoff is not "before" it), same session.
    const expiresAt = Number.isFinite(Number(req.user?.exp)) ? new Date(Number(req.user.exp) * 1000) : undefined;
    return res.json({ ok: true, token: signStaffToken(rows[0], { iat: cutoff, sid: keepSid, expiresAt }) });
  }
  res.json({ ok: true });
}

// M3: set or clear the "phone for listening" (admin only — the router is requireAdmin).
// Body: { extension: "2001" } on this system; { extension: "5001", gateway: "avaya_gw" } on another
// phone system; { extension: null } or "" to clear (also clears the gateway).
const blankToNull = (v) => (v === null || v === undefined || String(v).trim() === '' ? null : String(v).trim());

export async function setMonitorExtension(req, res) {
  const id = parseInt(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid user id' });
  const ext = blankToNull(req.body?.extension);
  const gateway = ext === null ? null : blankToNull(req.body?.gateway);
  if (gateway !== null && !GATEWAY_NAME_RE.test(gateway)) {
    return res.status(400).json({ error: 'Gateway name may use letters, digits, dot, dash and underscore only' });
  }
  if (ext !== null && gateway === null && !MONITOR_EXT_RE.test(ext)) {
    return res.status(400).json({ error: 'Phone for listening must be an extension of 2–15 digits' });
  }
  if (ext !== null && gateway !== null && !MONITOR_GW_NUMBER_RE.test(ext)) {
    return res.status(400).json({ error: 'Number on the other phone system must be 2–15 digits (a leading + is allowed)' });
  }
  const { rows } = await query(
    `WITH prev AS (SELECT monitor_extension, monitor_gateway FROM users WHERE id=$3)
     UPDATE users SET monitor_extension=$1, monitor_gateway=$2 WHERE id=$3
     RETURNING ${SAFE_COLS}, (SELECT monitor_extension FROM prev) AS previous_monitor_extension,
               (SELECT monitor_gateway FROM prev) AS previous_monitor_gateway`,
    [ext, gateway, id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'User not found' });
  const { previous_monitor_extension: prev, previous_monitor_gateway: prevGw, ...user } = rows[0];
  await auditUser(req, 'USER_MONITOR_EXTENSION_SET', user,
    { monitor_extension: prev ?? null, monitor_gateway: prevGw ?? null },
    { monitor_extension: user.monitor_extension ?? null, monitor_gateway: user.monitor_gateway ?? null });
  res.json(user);
}
