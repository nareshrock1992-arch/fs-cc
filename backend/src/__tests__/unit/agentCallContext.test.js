/**
 * M8 S1 — GET /api/agent-desk/calls/:callUuid/context (unit; the real-DB scope test is
 * src/__tests__/integration/agentCallContext.realdb.test.js).
 *
 * Run: cd backend && npx vitest run src/__tests__/unit/agentCallContext.test.js
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../db/pool.js', () => ({ query: vi.fn() }));

import { query } from '../../../db/pool.js';
import { agentCallContext } from '../../../controllers/agentCallContextController.js';

function makeRes() {
  return {
    statusCode: 200, body: undefined, headers: {},
    set(k, v) { this.headers[k] = v; return this; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}
const UUID = 'c0ffee00-0000-4000-8000-000000000001';

describe('GET /agent-desk/calls/:callUuid/context', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('400 for a missing, oversized or odd call id — no query', async () => {
    for (const callUuid of [undefined, '', '  ', 'x'.repeat(65), "a' OR 1=1", '-abc', ['x']]) {
      const res = makeRes();
      await agentCallContext({ agentId: 'alice', params: { callUuid } }, res);
      expect(res.statusCode).toBe(400);
      expect(res.headers['Cache-Control']).toBe('no-store');
    }
    expect(query).not.toHaveBeenCalled();
  });

  it('scopes the lookup to the signed-in agent (calls.agent_id or agent_history)', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const res = makeRes();
    await agentCallContext({ agentId: 'alice', params: { callUuid: UUID } }, res);
    const [sql, params] = query.mock.calls[0];
    expect(params).toEqual([UUID, 'alice']);
    expect(sql).toMatch(/c\.agent_id = \$2 OR EXISTS/);
    expect(sql).toMatch(/agent_history ah WHERE ah\.call_uuid = c\.call_uuid AND ah\.agent_id = \$2/);
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: 'Call not found' });
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(query).toHaveBeenCalledTimes(1);                 // no tag lookup for a call we may not see
  });

  it('returns only the listed fields; wait = answer − queue entry', async () => {
    query
      .mockResolvedValueOnce({ rows: [{
        call_uuid: UUID, queue_name: 'billing@default', queue: 'Billing',
        queue_enter_time: '2026-12-25T10:00:00.000Z', agent_answer_time: '2026-12-25T10:01:05.000Z',
        ani: '0501234567',
      }] })
      .mockResolvedValueOnce({ rows: [{ category: 'Language', value: 'Arabic', menu: 'Main' }] });
    const res = makeRes();
    await agentCallContext({ agentId: 'alice', params: { callUuid: UUID } }, res);
    expect(res.body).toEqual({
      call_uuid: UUID, queue: 'Billing',
      choices: [{ category: 'Language', value: 'Arabic', menu: 'Main' }],
      queue_enter_time: '2026-12-25T10:00:00.000Z', answered_at: '2026-12-25T10:01:05.000Z',
      waited_seconds: 65,
    });
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(query.mock.calls[1][0]).toMatch(/ORDER BY t\.created_at, t\.category_key/);
  });

  it('answer before queue entry (clock skew) → waited_seconds null, never 0', async () => {
    query
      .mockResolvedValueOnce({ rows: [{
        call_uuid: UUID, queue_name: 'billing@default', queue: 'Billing',
        queue_enter_time: '2026-12-25T10:01:00.000Z', agent_answer_time: '2026-12-25T10:00:58.000Z',
      }] })
      .mockResolvedValueOnce({ rows: [] });
    const res = makeRes();
    await agentCallContext({ agentId: 'alice', params: { callUuid: UUID } }, res);
    expect(res.body.waited_seconds).toBeNull();
    expect(res.body.answered_at).toBe('2026-12-25T10:00:58.000Z');
  });
});
