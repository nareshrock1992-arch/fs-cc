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
  it('emits the own-agent agent:no-answer { callUuid, agentId } — no database change, no FreeSWITCH command', async () => {
    const got = [];
    const on = (p) => got.push(p);
    ccEvents.on('agent:no-answer', on);
    query.mockClear();
    await fire({ 'CC-Action': 'bridge-agent-fail', 'CC-Member-UUID': 'm-1', 'CC-Agent': '1001', 'CC-Hangup-Cause': 'USER_NOT_REGISTERED' });
    ccEvents.off('agent:no-answer', on);
    expect(got).toEqual([{ callUuid: 'm-1', agentId: '1001' }]);
    expect(query).not.toHaveBeenCalled();
    expect(fake.conn.api).not.toHaveBeenCalled();
    expect(fake.conn.bgapi).not.toHaveBeenCalled();
  });
  it('missing call id or agent → nothing', async () => {
    const got = [];
    const on = (p) => got.push(p);
    ccEvents.on('agent:no-answer', on);
    await fire({ 'CC-Action': 'bridge-agent-fail', 'CC-Agent': '1001' });
    await fire({ 'CC-Action': 'bridge-agent-fail', 'CC-Member-UUID': 'm-2' });
    ccEvents.off('agent:no-answer', on);
    expect(got).toEqual([]);
  });
});
