// F-1a D3 (review round 1): a recording play ticket from a session that ended (password
// reset after the ticket was issued) no longer plays; a deleted user's ticket neither.
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../db/pool.js', () => ({ query: vi.fn(), pool: { connect: vi.fn() } }));
vi.mock('../../../services/eslService.js', async (orig) => ({ ...(await orig()), eslApi: vi.fn() }));

const rs = await import('../../../services/recordingService.js');
const ctl = await import('../../../controllers/recordingsController.js');

const U = '0b6f8c1e-1d2a-4c3b-9e8f-7a6b5c4d3e2f';
const NOW = Math.floor(Date.now() / 1000);

function setup(user) {
  const db = vi.fn(async (sql) => {
    if (/FROM users WHERE id = \$1/.test(sql)) return { rows: user ? [user] : [] };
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
    const t = tickets.issue({ callUuid: U, userId: 1, sessionIat: NOW - 3600 });
    const r = res();
    await serve({ params: { callUuid: U }, query: { t }, headers: {} }, r);
    expect(r.code).toBe(404);
    expect(openRead).not.toHaveBeenCalled();
  });

  it('ticket from a session after the reset (or no reset at all) goes on to the file', async () => {
    for (const cut of [new Date((NOW - 10) * 1000), null]) {
      const { tickets, serve, openRead } = setup({ id: 1, username: 'boss', role: 'admin', sessions_valid_after: cut });
      const t = tickets.issue({ callUuid: U, userId: 1, sessionIat: NOW });
      await serve({ params: { callUuid: U }, query: { t }, headers: {} }, res());
      expect(openRead).toHaveBeenCalledOnce();
    }
  });

  it('deleted user → 404 (as before)', async () => {
    const { tickets, serve, openRead } = setup(null);
    const t = tickets.issue({ callUuid: U, userId: 1, sessionIat: NOW });
    const r = res();
    await serve({ params: { callUuid: U }, query: { t }, headers: {} }, r);
    expect(r.code).toBe(404);
    expect(openRead).not.toHaveBeenCalled();
  });
});
