// ─────────────────────────────────────────────────────────────────────────────
// F-1b D1 (owner decision 2026-12-22, Option B) — ONE caller-number rule for the whole
// backend. Applied on the server at the response / emit boundary, never in the browser.
//   • admins see full numbers;
//   • supervisors see full numbers only with the `view_caller_id` permission
//     ("See full caller number"), read live per request (F-1a principalService);
//   • everyone else sees the last four digits: "•••• 4567".
// The caller NAME is masked too when it is itself a number (FreeSWITCH often copies the
// number into the caller-name field). Other text is unchanged.
// ─────────────────────────────────────────────────────────────────────────────

export const MASK = '••••';

/** True when the signed-in staff user may see full caller numbers. */
export function canSeeCallerId(user) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  // Only supervisors can hold the permission; an agent principal never sees full numbers.
  return user.role === 'supervisor' && Array.isArray(user.permissions) && user.permissions.includes('view_caller_id');
}

/** "•••• 4567" (last four digits). Fewer than five digits → "••••". Empty → null. */
export function maskNumber(raw) {
  if (raw === null || raw === undefined) return null;
  const str = String(raw).trim();
  if (!str) return null;
  const digits = str.replace(/\D/g, '');
  if (digits.length <= 4) return MASK;
  return `${MASK} ${digits.slice(-4)}`;
}

/** A caller name that is really a number ("+971 50 123 4567", "0501234567", "1001"). */
export function looksLikeNumber(v) {
  if (v === null || v === undefined) return false;
  const s = String(v).trim();
  return s.length > 0 && /^[+\d][\d\s().\-/]*$/.test(s) && /\d/.test(s);
}

export function maskName(name) {
  return looksLikeNumber(name) ? maskNumber(name) : name;
}

// Field names that carry a caller number in call rows and socket payloads. Generic names
// such as `number` (callbacks) are passed explicitly by the route that owns them.
// cid_number: mod_callcenter's raw member list (GET /api/calls/live/:queue/members).
export const NUMBER_FIELDS = ['ani', 'caller_number', 'callerNumber', 'callback_number', 'caller', 'cid_number'];
export const NAME_FIELDS = ['caller_name', 'cid_name', 'callerName', 'caller_id_name'];

/**
 * Copy of one row/payload with every caller number masked (and number-like names).
 * `fields` narrows which number fields apply (e.g. callbacks: ['number']).
 */
export function maskRow(row, { numberFields = NUMBER_FIELDS, nameFields = NAME_FIELDS } = {}) {
  if (!row || typeof row !== 'object') return row;
  const out = { ...row };
  for (const f of numberFields) if (f in out && out[f] != null) out[f] = maskNumber(out[f]);
  for (const f of nameFields) if (f in out && out[f] != null) out[f] = maskName(out[f]);
  return out;
}

/** Rows for this user: unchanged for admins / view_caller_id, masked copies otherwise. */
export function forUser(user, rows, opts) {
  if (canSeeCallerId(user)) return rows;
  if (Array.isArray(rows)) return rows.map((r) => maskRow(r, opts));
  return maskRow(rows, opts);
}

/** Deep copy of a JSON reply with every caller field masked (objects, arrays, nested rows). */
export function maskDeep(value, opts = {}, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 8) return null;   // fail closed: nothing this deep is sent unmasked
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map((v) => maskDeep(v, opts, depth + 1));
  const numberFields = opts.numberFields || NUMBER_FIELDS;
  const nameFields = opts.nameFields || NAME_FIELDS;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (numberFields.includes(k) && (typeof v === 'string' || typeof v === 'number')) out[k] = maskNumber(v);
    else if (nameFields.includes(k) && typeof v === 'string') out[k] = maskName(v);
    else out[k] = maskDeep(v, opts, depth + 1);
  }
  return out;
}

/**
 * Express middleware for staff routes that return call data: when the signed-in user may not
 * see full caller numbers, every res.json() reply is masked on the way out (D1, server-side).
 * `extraNumberFields` adds route-specific names (callbacks: 'number').
 */
export function maskCallerReplies({ extraNumberFields = [] } = {}) {
  const numberFields = [...NUMBER_FIELDS, ...extraNumberFields];
  return (req, res, next) => {
    if (canSeeCallerId(req.user)) return next();
    const json = res.json.bind(res);
    res.json = (body) => json(maskDeep(body, { numberFields }));
    next();
  };
}
