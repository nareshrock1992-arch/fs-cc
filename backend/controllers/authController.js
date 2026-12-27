import bcrypt from 'bcryptjs';
import jwt    from 'jsonwebtoken';
import { query }      from '../db/pool.js';
import { JWT_SECRET } from '../middleware/auth.js';
import { writeAudit } from '../services/auditService.js';
import { createStaffSession, endStaffSessions, requestIp } from '../services/loginSessionService.js';
import { AUTH_UNAVAILABLE } from '../middleware/auth.js';

const TOKEN_TTL = process.env.JWT_TTL || '8h';

// P7 (F-1a): sign-ins and failed sign-ins go to the activity log — the account, the client
// address and the reason. Never the password, and never a typed name that is not an
// existing account (it could be a password typed into the wrong field): then 'unknown'.
// Best-effort. The address is req.ip (no trust proxy: behind a proxy it is the proxy's).
const clientIp = (req) => req.ip || req.socket?.remoteAddress || null;
const signInFailed = (req, user, reason) => writeAudit({
  actor: user?.username ?? 'unknown', actorRole: user?.role ?? 'unknown', action: 'SIGN_IN_FAILED', entityType: 'user',
  entityId: user?.username ?? 'unknown', newValue: { ip: clientIp(req), reason } });

/**
 * The staff sign-in token. 0d §8: payload { id, username, role, permissions, sid } and
 * exp = the session's expires_at. `iat` optional (seconds). Without expiresAt (old callers)
 * the lifetime is JWT_TTL as before.
 */
export function signStaffToken(user, { iat, sid, expiresAt } = {}) {
  const payload = { id: user.id, username: user.username, role: user.role, permissions: user.permissions ?? [] };
  if (sid) payload.sid = sid;
  if (Number.isInteger(iat)) payload.iat = iat;
  const exp = expiresAt ? Math.floor(new Date(expiresAt).getTime() / 1000) : NaN;
  if (Number.isFinite(exp)) return jwt.sign({ ...payload, exp }, JWT_SECRET, { algorithm: 'HS256' });
  return jwt.sign(payload, JWT_SECRET, { expiresIn: TOKEN_TTL, algorithm: 'HS256' });
}

/**
 * §8 Renew: the in-place sign-in sends its current token. Its sid is used only when the token
 * verifies (HS256, not expired) and `samePerson` holds; the session service then checks the
 * row is open and this person's. Anything else → null (a normal sign-in).
 */
export function renewableSid(req, samePerson) {
  const header = req.headers?.authorization || '';
  if (!header.startsWith('Bearer ')) return null;
  try {
    const d = jwt.verify(header.slice(7), JWT_SECRET, { algorithms: ['HS256'] });
    return d?.sid && samePerson(d) ? d.sid : null;
  } catch { return null; }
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
  // 0d §2.2: the session row and the SIGN_IN audit are written in one transaction; if that
  // fails there is no token (never an untracked sign-in).
  let session;
  try {
    session = await createStaffSession(user, req, { renewFrom: renewableSid(req, (d) => d.role !== 'agent' && Number(d.id) === Number(user.id)) });
  } catch (err) {
    console.error('[auth] sign-in session could not be written:', err?.message);
    return res.status(503).json(AUTH_UNAVAILABLE);
  }
  const token = signStaffToken(user, { sid: session.sid, expiresAt: session.expiresAt });
  res.json({ token, user: { id: user.id, username: user.username, role: user.role, permissions },
    session: { sid: session.sid, expiresAt: session.expiresAt.toISOString(), renewed: Boolean(session.renewedFrom) } });
}

/**
 * POST /api/auth/logout (0d §8) — ends THIS sign-in session (requireAuth ran, so it is open).
 * The browser then clears its token. Other devices stay signed in.
 */
export async function logout(req, res) {
  const sid = req.user?.sid;
  let ended;
  try {
    ended = await endStaffSessions(req.user.id, { sids: [sid] },
      { endKind: 'logout', endedBy: req.user.username, endedByIp: requestIp(req), actorRole: req.user.role });
  } catch (err) {
    // 0d B8: the row could not be ended — say so (try again); never claim a sign-out that did not happen.
    console.error('[auth] sign-out failed:', err?.message);
    return res.status(503).json(AUTH_UNAVAILABLE);
  }
  await writeAudit({ actor: req.user.username, actorRole: req.user.role, action: 'SIGN_OUT', entityType: 'user',
    entityId: req.user.username, newValue: { ip: clientIp(req), sid } });
  res.json({ ok: true, ended: ended.length });
}

export function me(req, res) {
  // req.user is set by requireAuth middleware
  res.json({ user: req.user });
}
