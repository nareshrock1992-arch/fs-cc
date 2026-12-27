// F-1a D3 (review round 1): a recording play ticket from a session that ended (password
// reset after the ticket was issued) no longer plays; a deleted user's ticket neither.
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../db/pool.js', () => ({ query: vi.fn(), pool: { connect: vi.fn() } }));
vi.mock('../../../services/eslService.js', async (orig) => ({ ...(await orig()), eslApi: vi.fn() }));

const rs = await import('../../../services/recordingService.js');
const ctl = await import('../../../controllers/recordingsController.js');

const U = '0b6f8c1e-1d2a-4c3b-9e8f-7a6b5c4d3e2f';
const NOW = Math.floor(Date.now() / 1000);

const SID = '11111111-1111-4111-8111-111111111111';
function setup(user, open = new Set([SID])) {
  const db = vi.fn(async (sql, p = []) => {
    if (/FROM users WHERE id = \$1/.test(sql)) return { rows: user ? [user] : [] };
    if (/FROM login_sessions/.test(sql)) return { rows: open.has(p[0]) ? [{ x: 1 }] : [] };   // 0d §2a.11
    if (/FROM call_recordings r JOIN calls c/.test(sql)) {
      return { rows: [{ id: 5, call_uuid: U, queue_name: 'q', rel_path: `cc/${U}.wav`, storage: null, duration_s: 2, end_time: new Date(), deleted_at: null }] };
    }
    return { rows: [] };
  });
  const tickets = rs.createRecordingTicketStore();
  const openRead = vi.fn(async () => ({ ok: false, reason: 'missing' }));
  const serve = ctl.makeServe('stream', { db, tickets: () => tickets, audit: vi.fn(), storage: () => ({ name: 'local', openRead }) });
  return { tickets, serve, openRead };
}
const res = () => { const r = { code: 200 }; r.status = (c) => { r.code = c; return r; }; r.json = () => r; r.set = () => r; return r; };

describe('recording tickets and ended sessions', () => {
  it('ticket issued by a session before the password reset → 404, the file is not opened', async () => {
    const { tickets, serve, openRead } = setup({ id: 1, username: 'boss', role: 'admin', sessions_valid_after: new Date((NOW - 10) * 1000) });
    const t = tickets.issue({ callUuid: U, userId: 1, sessionIat: NOW - 3600, sid: SID });
    const r = res();
    await serve({ params: { callUuid: U }, query: { t }, headers: {} }, r);
    expect(r.code).toBe(404);
    expect(openRead).not.toHaveBeenCalled();
  });

  it('ticket from a session after the reset (or no reset at all) goes on to the file', async () => {
    for (const cut of [new Date((NOW - 10) * 1000), null]) {
      const { tickets, serve, openRead } = setup({ id: 1, username: 'boss', role: 'admin', sessions_valid_after: cut });
      const t = tickets.issue({ callUuid: U, userId: 1, sessionIat: NOW, sid: SID });
      await serve({ params: { callUuid: U }, query: { t }, headers: {} }, res());
      expect(openRead).toHaveBeenCalledOnce();
    }
  });

  it('0d §2a.11: ticket of a sign-in session that has ended (signed out, ended, expired) → 404; no sid → 404', async () => {
    for (const sid of [SID, null]) {
      const { tickets, serve, openRead } = setup({ id: 1, username: 'boss', role: 'admin', sessions_valid_after: null }, new Set());
      const t = tickets.issue({ callUuid: U, userId: 1, sessionIat: NOW, sid });
      const r = res();
      await serve({ params: { callUuid: U }, query: { t }, headers: {} }, r);
      expect(r.code).toBe(404);
      expect(openRead).not.toHaveBeenCalled();
    }
  });

  it('0d B8: the session check fails (database error) → 503 auth_unavailable, the file is not opened', async () => {
    const { tickets, openRead } = setup({ id: 1, username: 'boss', role: 'admin', sessions_valid_after: null });
    const db = vi.fn(async (sql) => {
      if (/FROM login_sessions/.test(sql)) throw new Error('db down');
      if (/FROM users WHERE id = \$1/.test(sql)) return { rows: [{ id: 1, username: 'boss', role: 'admin', sessions_valid_after: null }] };
      if (/FROM call_recordings r JOIN calls c/.test(sql)) {
        return { rows: [{ id: 5, call_uuid: U, queue_name: 'q', rel_path: `cc/${U}.wav`, storage: null, duration_s: 2, end_time: new Date(), deleted_at: null }] };
      }
      return { rows: [] };
    });
    const serve = ctl.makeServe('stream', { db, tickets: () => tickets, audit: vi.fn(), storage: () => ({ name: 'local', openRead }) });
    const t = tickets.issue({ callUuid: U, userId: 1, sessionIat: NOW, sid: SID });
    const r = res();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await serve({ params: { callUuid: U }, query: { t }, headers: {} }, r);
    err.mockRestore();
    expect(r.code).toBe(503);
    expect(openRead).not.toHaveBeenCalled();
  });

  it('0d: the ticket stores the sid of the request that asked for it', async () => {
    const tickets = rs.createRecordingTicketStore();
    const db = vi.fn(async (sql) => (/FROM users WHERE id/.test(sql) ? { rows: [{ id: 1, username: 'boss', role: 'admin' }] }
      : /FROM call_recordings/.test(sql) ? { rows: [{ id: 5, call_uuid: U, end_time: new Date(), duration_s: 1, deleted_at: null }] } : { rows: [] }));
    const issue = ctl.makeIssueTicket({ db, tickets: () => tickets, storage: () => ({ name: 'local' }) });
    const r = res(); r.json = (b) => { r.body = b; return r; };
    await issue({ params: { callUuid: U }, body: {}, user: { id: 1, iat: NOW, sid: SID } }, r);
    const t = decodeURIComponent(r.body.url.split('t=')[1]);
    expect(tickets.use(t, { callUuid: U, kind: 'stream' })).toMatchObject({ sid: SID, userId: 1 });
  });

  it('deleted user → 404 (as before)', async () => {
    const { tickets, serve, openRead } = setup(null);
    const t = tickets.issue({ callUuid: U, userId: 1, sessionIat: NOW, sid: SID });
    const r = res();
    await serve({ params: { callUuid: U }, query: { t }, headers: {} }, r);
    expect(r.code).toBe(404);
    expect(openRead).not.toHaveBeenCalled();
  });
});
