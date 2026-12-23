import { query } from '../db/pool.js';

// ─────────────────────────────────────────────────────────────────────────────
// F-1a D3 (owner decision: immediate, no cache) — who is signed in, as the database
// knows them NOW. One primary-key lookup per request / socket sign-in; nothing cached,
// so a deleted, demoted, narrowed or deactivated person is refused or limited on
// their very next request.
// ─────────────────────────────────────────────────────────────────────────────

const isIntId = (v) => Number.isInteger(v) && v > 0 && v <= 2147483647;

/** Staff user (admin / supervisor) by users.id, or null. */
export async function loadStaff(userId, db = query) {
  const id = Number(userId);
  if (!isIntId(id)) return null;
  const { rows } = await db(
    `SELECT id, username, role, permissions, sessions_valid_after FROM users WHERE id = $1`, [id]);
  return rows[0] || null;
}

/** Agent by agents.agent_id (the mod_callcenter name in the desk token), or null. */
export async function loadAgent(agentId, db = query) {
  if (typeof agentId !== 'string' || !agentId) return null;
  const { rows } = await db(
    `SELECT agent_id, full_name, active, sessions_valid_after FROM agents WHERE agent_id = $1`, [agentId]);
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

/**
 * Check a verified staff token against the database.
 * @returns {{ ok: true, user: object } | { ok: false }}
 */
export async function checkStaff(decoded, db = query) {
  const u = await loadStaff(decoded?.id, db);
  if (!u || (u.role !== 'admin' && u.role !== 'supervisor')) return { ok: false };
  if (issuedBeforeCutoff(decoded.iat, u.sessions_valid_after)) return { ok: false };
  return {
    ok: true,
    // Same shape as the token payload used before F-1a (id, username, role, permissions,
    // iat, exp) — but role and permissions are the live database values.
    user: {
      id: u.id, username: u.username, role: u.role,
      permissions: Array.isArray(u.permissions) ? u.permissions : [],
      iat: decoded.iat, exp: decoded.exp,
    },
  };
}

/**
 * Check a verified agent token against the database (missing, inactive or reset → refused).
 * @returns {{ ok: true, agent: object } | { ok: false }}
 */
export async function checkAgent(decoded, db = query) {
  const a = await loadAgent(decoded?.agentId, db);
  if (!a || a.active === false) return { ok: false };
  if (issuedBeforeCutoff(decoded.iat, a.sessions_valid_after)) return { ok: false };
  return { ok: true, agent: { agentId: a.agent_id, fullName: a.full_name } };
}
