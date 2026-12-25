// F-1b follow-up — a failed ring (bridge-agent-fail) ends the agent's offer by call id.
// Drives the real eslService event handler through a mocked modesl connection.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { EventEmitter } from 'node:events';

const fake = vi.hoisted(() => ({ conn: null }));
vi.mock('modesl', () => ({
  default: {
    Connection: class extends EventEmitter {
      constructor() { super(); fake.conn = this; this.api = vi.fn(); this.bgapi = vi.fn(); this.subscribe = vi.fn(); this.events = vi.fn(); }
    },
  },
}));
vi.mock('../../../config/index.js', () => ({
  config: { esl: { host: 'localhost', port: 8021, password: 'x', reconnectMs: 3000 }, fs: {} },
}));
vi.mock('../../../db/pool.js', () => ({ query: vi.fn(async () => ({ rows: [] })), pool: { connect: vi.fn() } }));
vi.mock('../../../services/agentSessionService.js', () => ({ handleStatusTransition: vi.fn(), reconcileOnStartup: vi.fn() }));

const { connectESL, ccEvents } = await import('../../../services/eslService.js');
const { query } = await import('../../../db/pool.js');

const evt = (headers) => ({ getHeader: (h) => headers[h] });
const fire = async (headers) => {
  fake.conn.emit('esl::event::CUSTOM::*', evt({ 'Event-Subclass': 'callcenter::info', ...headers }));
  await new Promise((r) => setTimeout(r, 0));
};

beforeAll(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); connectESL(); });

describe('bridge-agent-fail', () => {
  it('closes this agent\'s open ring as missed, then emits agent:no-answer { callUuid, agentId } — no FreeSWITCH command', async () => {
    const got = [];
    const on = (p) => got.push(p);
    ccEvents.on('agent:no-answer', on);
    query.mockClear();
    await fire({ 'CC-Action': 'bridge-agent-fail', 'CC-Member-UUID': 'm-1', 'CC-Agent': '1001', 'CC-Hangup-Cause': 'NO_ANSWER' });
    ccEvents.off('agent:no-answer', on);
    expect(got).toEqual([{ callUuid: 'm-1', agentId: '1001' }]);
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toMatch(/UPDATE agent_history/);
    expect(sql).toMatch(/missed\s+= true/);
    expect(sql).toMatch(/ring_end\s+= now\(\)/);
    expect(sql).toMatch(/WHERE call_uuid = \$1 AND agent_id = \$2 AND talk_start IS NULL AND ring_end IS NULL/);
    expect(sql).not.toMatch(/UPDATE agents|INSERT|DELETE/);
    expect(params).toEqual(['m-1', '1001']);
    expect(fake.conn.api).not.toHaveBeenCalled();
    expect(fake.conn.bgapi).not.toHaveBeenCalled();
  });
  it('a database error still tells the desk', async () => {
    const got = [];
    const on = (p) => got.push(p);
    ccEvents.on('agent:no-answer', on);
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    query.mockRejectedValueOnce(new Error('db down'));
    await fire({ 'CC-Action': 'bridge-agent-fail', 'CC-Member-UUID': 'm-3', 'CC-Agent': '1001', 'CC-Hangup-Cause': 'USER_BUSY' });
    ccEvents.off('agent:no-answer', on);
    expect(got).toEqual([{ callUuid: 'm-3', agentId: '1001' }]);
  });
  it('missing call id or agent → nothing', async () => {
    const got = [];
    const on = (p) => got.push(p);
    ccEvents.on('agent:no-answer', on);
    query.mockClear();
    await fire({ 'CC-Action': 'bridge-agent-fail', 'CC-Agent': '1001' });
    await fire({ 'CC-Action': 'bridge-agent-fail', 'CC-Member-UUID': 'm-2' });
    ccEvents.off('agent:no-answer', on);
    expect(got).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });
});
