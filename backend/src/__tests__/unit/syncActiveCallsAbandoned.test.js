/**
 * Start-up call sync must not turn an ended call back into 'waiting'.
 *
 * Lab 2026-12-23 (call 4d7f63cb): FreeSWITCH keeps a caller who hung up in
 * `callcenter_config queue list members` (state Abandoned) until the queue's
 * discard-abandoned-after time (default 60 s). A backend restart inside that window
 * re-imported the caller and rewrote disposition 'abandoned' → 'waiting'. The row
 * already had end_time, so nothing closed it again, and Call History showed "waiting"
 * for good while queue totals counted it abandoned.
 *
 * Here: which statement each member gets, and the SQL guards.
 * Real-database behaviour: src/__tests__/integration/syncActiveCalls.realdb.test.js.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('modesl', () => ({ default: { Connection: vi.fn() } }));
vi.mock('../../../config/index.js', () => ({
  config: { esl: { host: 'localhost', port: 8021, password: 'x', reconnectMs: 3000 }, fs: {} },
}));
const captured = [];
vi.mock('../../../db/pool.js', () => ({
  query: vi.fn(async (sql, params) => {
    captured.push({ sql: String(sql), params });
    if (/SELECT name FROM queues/.test(sql)) return { rows: [{ name: 'sales@default' }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  }),
  pool: { connect: vi.fn() },
}));
vi.mock('../../../services/agentSessionService.js', () => ({
  handleStatusTransition: vi.fn(), reconcileOnStartup: vi.fn(),
}));

const { syncActiveCalls, cc } = await import('../../../services/eslService.js');

// One parsed `callcenter_config queue list members` row (parseFsTable shape).
const member = (uuid, state, extra = {}) => ({
  queue: 'sales@default', uuid, session_uuid: `chan-${uuid}`, cid_number: '1001', cid_name: 'Caller',
  joined_epoch: '1798012000', bridge_epoch: '0', abandoned_epoch: '0', serving_agent: '', state, ...extra,
});
const isInsert = (c) => /INSERT INTO calls/.test(c.sql);
// The in-progress upsert (waiting / answered) vs the "caller who left" statement.
const inProgress = () => captured.filter((c) => isInsert(c) && /agent_answer_time = COALESCE/.test(c.sql));
const leftCallers = () => captured.filter((c) => isInsert(c) && /true, 'abandoned'\)/.test(c.sql));

describe('syncActiveCalls — callers who already left', () => {
  beforeEach(() => { captured.length = 0; });

  it('never imports a member FreeSWITCH lists as Abandoned as an in-progress call', async () => {
    cc.queueListMembers = vi.fn(async () => [
      member('waiting-1', 'Waiting'),
      member('left-1', 'Abandoned', { session_uuid: '', abandoned_epoch: '1798012040' }),
      member('ringing-1', 'Trying', { serving_agent: 'agent_7@default' }),
    ]);
    await syncActiveCalls();
    expect(inProgress().map((u) => u.params[0])).toEqual(['waiting-1', 'ringing-1']);
    expect(leftCallers().map((u) => u.params[0])).toEqual(['left-1']);
  });

  it('records a caller who left as abandoned, with the wait from FreeSWITCH, open rows only', async () => {
    cc.queueListMembers = vi.fn(async () => [
      member('left-1', 'Abandoned', { session_uuid: '', abandoned_epoch: '1798012040' }),
    ]);
    await syncActiveCalls();
    const [l] = leftCallers();
    expect(l.params[0]).toBe('left-1');
    expect(l.params[2]).toBeNull();                                    // no channel any more
    expect(l.params[3]).toBe('sales@default');
    expect(l.params[4]).toBe(new Date(1798012000 * 1000).toISOString()); // queue entry
    expect(l.params[5]).toBe(40);                                      // abandoned − joined
    expect(l.sql).toMatch(/DO UPDATE SET[\s\S]*\bWHERE\s+calls\.end_time\s+IS\s+NULL\b/);
  });

  it('never rewrites a call that has already ended', async () => {
    cc.queueListMembers = vi.fn(async () => [member('waiting-1', 'Waiting')]);
    await syncActiveCalls();
    const [u] = inProgress();
    expect(u).toBeTruthy();
    // The conflict update is limited to open rows: an ended call keeps its outcome.
    expect(u.sql).toMatch(/DO UPDATE SET[\s\S]*\bWHERE\s+calls\.end_time\s+IS\s+NULL\b/);
  });

  it('still imports an answered member with its answer time', async () => {
    cc.queueListMembers = vi.fn(async () => [
      member('answered-1', 'Answered', { serving_agent: 'agent_8@default', bridge_epoch: '1798012010' }),
    ]);
    await syncActiveCalls();
    const [u] = inProgress();
    expect(u.params[0]).toBe('answered-1');
    expect(u.params[5]).toBe('agent_8@default');
    expect(u.params[7]).toBe(new Date(1798012010 * 1000).toISOString());
    expect(u.params[8]).toBe('answered');
  });
});
