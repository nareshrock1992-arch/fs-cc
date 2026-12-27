// 0d test helpers: tokens now carry `sid` and the per-request check reads the session in the
// same row as the person (principalService.js → `session` json column). Stand-in databases
// add OPEN() to their person rows; tokens add SID.
export const SID = '11111111-1111-4111-8111-111111111111';
export const SID_B = '22222222-2222-4222-8222-222222222222';
export const SID_C = '33333333-3333-4333-8333-333333333333';

/** The `session` column of an open session (expires in an hour unless given). */
export const OPEN = (over = {}) => ({
  state: 'open', endKind: null, endedBy: null, expiresAt: new Date(Date.now() + 3600_000).toISOString(), ...over,
});
/** A person row with an open session. */
export const withSession = (row, over) => (row ? { ...row, session: OPEN(over) } : row);
/** Token payload with a sid (kept when one is given; sid: null = an old token without sid). */
export const withSid = (payload, sid = SID) => {
  if (payload && Object.prototype.hasOwnProperty.call(payload, 'sid')) {
    const { sid: s, ...rest } = payload;
    return s == null ? rest : payload;
  }
  return { ...payload, sid };
};

/**
 * A pg Pool stand-in for withTransaction: every client query goes to impl(sql, params)
 * (BEGIN / COMMIT / ROLLBACK included, so a test can see them).
 */
export function fakePool(impl) {
  const calls = [];
  return {
    calls,
    connect: async () => ({
      query: async (sql, p = []) => { calls.push({ sql: String(sql), p }); return (await impl(String(sql), p)) ?? { rows: [], rowCount: 0 }; },
      release() {},
    }),
  };
}
