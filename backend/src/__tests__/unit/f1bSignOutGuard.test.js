// F-1b D2 — an agent cannot sign out / go Logged Out of their own desk during a call.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../config/index.js', () => ({ config: { jwt: { secret: 'test' }, telephony: { mode: 'HYBRID' } } }));
vi.mock('../../../db/pool.js', () => ({ query: vi.fn() }));
vi.mock('../../../services/eslService.js', () => ({
  cc: { agentSetStatus: vi.fn().mockResolvedValue(undefined) },
  isConnected: vi.fn(() => true),
}));
vi.mock('../../../services/agentSessionService.js', () => ({
  handleStatusTransition: vi.fn().mockResolvedValue(undefined),
  reconcileOnStartup: vi.fn(),
}));

import { query } from '../../../db/pool.js';
import { cc } from '../../../services/eslService.js';
import { agentSetStatus, agentHasActiveCall, CALL_STATES } from '../../../controllers/agentDeskController.js';

const res = () => ({ statusCode: 200, body: undefined, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });
const req = (status) => ({ agentId: 'alice', agentFullName: 'Alice', body: { status }, params: {}, query: {} });

// Answers the guard query from the given call state; every other query → no rows.
function callState({ ringing = false, open = false } = {}) {
  query.mockImplementation(async (sql) => (/ringing_or_queue_call/.test(sql)
    ? { rows: [{ ringing_or_queue_call: ringing, open_call: open }] } : { rows: [] }));
}
const guardSql = () => query.mock.calls.find((c) => /ringing_or_queue_call/.test(c[0]));

beforeEach(() => { vi.clearAllMocks(); });

describe('Logged Out during a call → 409 call_in_progress, nothing sent to FreeSWITCH', () => {
  it.each([
    ['ringing (Receiving)', { ringing: true }],
    ['in a queue call', { ringing: true }],
    ['open direct / consult / conference call row', { open: true }],
  ])('%s', async (_n, st) => {
    callState(st);
    const r = res();
    await agentSetStatus(req('Logged Out'), r);
    expect(r.statusCode).toBe(409);
    expect(r.body).toEqual({ error: 'Finish the call first. You can sign out when the call has ended. If no call is in progress, ask your supervisor to log you out.', code: 'call_in_progress' });
    expect(cc.agentSetStatus).not.toHaveBeenCalled();
    expect(query.mock.calls.some((c) => /UPDATE agents/.test(c[0]))).toBe(false);
  });
});

describe('allowed', () => {
  it('Logged Out with no call', async () => {
    callState();
    const r = res();
    await agentSetStatus(req('Logged Out'), r);
    expect(r.statusCode).toBe(200);
    expect(cc.agentSetStatus).toHaveBeenCalledWith('alice', 'Logged Out');
  });
  it('On Break during a call (applies after the call; no hang-up), and the check is not even made', async () => {
    callState({ ringing: true, open: true });
    const r = res();
    await agentSetStatus(req('On Break'), r);
    expect(r.statusCode).toBe(200);
    expect(cc.agentSetStatus).toHaveBeenCalledWith('alice', 'On Break');
    expect(guardSql()).toBeUndefined();
  });
});

describe('only Logged Out is guarded', () => {
  it.each(['Available', 'On Break'])('%s during a ringing or live call is allowed and sent to FreeSWITCH as a status only', async (status) => {
    callState({ ringing: true, open: true });
    const r = res();
    await agentSetStatus(req(status), r);
    expect(r.statusCode).toBe(200);
    expect(cc.agentSetStatus).toHaveBeenCalledWith('alice', status);
    expect(guardSql()).toBeUndefined();
  });
});

describe('agentHasActiveCall — server state only', () => {
  it('asks for this agent, the mod_callcenter call states and a 6 h bound on open rows', async () => {
    callState();
    expect(await agentHasActiveCall('alice')).toBe(false);
    const [sql, params] = guardSql();
    expect(params).toEqual(['alice', CALL_STATES]);
    expect(CALL_STATES).toEqual(['Receiving', 'In a queue call']);
    expect(sql).toMatch(/c\.agent_id = a\.agent_id AND c\.end_time IS NULL/);
    expect(sql).toMatch(/interval '6 hours'/);
  });
  it('unknown agent → false (the route itself only serves signed-in agents)', async () => {
    query.mockResolvedValue({ rows: [] });
    expect(await agentHasActiveCall('ghost')).toBe(false);
  });
});

describe('never lock an agent in', () => {
  it('a database error in the call check allows sign-out (as before F-1b) instead of a 500', async () => {
    query.mockImplementation(async (sql) => { if (/ringing_or_queue_call/.test(sql)) throw new Error('db down'); return { rows: [] }; });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await agentHasActiveCall('alice')).toBe(false);
    const r = res();
    await agentSetStatus(req('Logged Out'), r);
    expect(r.statusCode).toBe(200);
  });
});
