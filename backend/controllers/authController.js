import bcrypt from 'bcryptjs';
import jwt    from 'jsonwebtoken';
import { query }      from '../db/pool.js';
import { JWT_SECRET } from '../middleware/auth.js';
import { writeAudit } from '../services/auditService.js';

const TOKEN_TTL = process.env.JWT_TTL || '8h';

// P7 (F-1a): sign-ins and failed sign-ins go to the activity log — the account, the client
// address and the reason. Never the password, and never a typed name that is not an
// existing account (it could be a password typed into the wrong field): then 'unknown'.
// Best-effort. The address is req.ip (no trust proxy: behind a proxy it is the proxy's).
const clientIp = (req) => req.ip || req.socket?.remoteAddress || null;
const signInFailed = (req, user, reason) => writeAudit({
  actor: user?.username ?? 'unknown', actorRole: user?.role ?? 'unknown', action: 'SIGN_IN_FAILED', entityType: 'user',
  entityId: user?.username ?? 'unknown', newValue: { ip: clientIp(req), reason } });

/** The staff sign-in token (same payload and lifetime as at sign-in). `iat` optional (seconds). */
export function signStaffToken(user, { iat } = {}) {
  const payload = { id: user.id, username: user.username, role: user.role, permissions: user.permissions ?? [] };
  if (Number.isInteger(iat)) payload.iat = iat;
  return jwt.sign(payload, JWT_SECRET, { expiresIn: TOKEN_TTL });
}

export async function login(req, res) {
  const { username, password } = req.body || {};

  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required' });
  }

  const { rows } = await query(
    `SELECT id, username, password_hash, role, permissions FROM users WHERE username = $1`,
    [username.trim().toLowerCase()]
  );

  const user = rows[0];
  if (!user) {
    await signInFailed(req, null, 'unknown_user');
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) {
    await signInFailed(req, user, 'wrong_password');
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  const permissions = user.permissions ?? [];
  const token = signStaffToken(user);

  await writeAudit({ actor: user.username, actorRole: user.role, action: 'SIGN_IN', entityType: 'user',
    entityId: user.username, newValue: { ip: clientIp(req) } });
  res.json({ token, user: { id: user.id, username: user.username, role: user.role, permissions } });
}

export function me(req, res) {
  // req.user is set by requireAuth middleware
  res.json({ user: req.user });
}
