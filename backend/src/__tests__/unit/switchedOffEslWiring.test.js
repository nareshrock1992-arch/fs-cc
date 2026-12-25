/**
 * Behaviour test of the real FreeSWITCH event handler (eslService) for the switched-off rule:
 * a switched-off agent reported Available is neither stored nor broadcast, and one Logged Out
 * command is attempted; an active agent's event is handled exactly as before.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('modesl', () => ({ default: { Connection: vi.fn() } }));
vi.mock('../../../config/index.js', () => ({
  config: { esl: { host: 'localhost', port: 8021, password: 'x', reconnectMs: 3000 }, fs: {} },
}));
vi.mock('../../../db/pool.js', () => ({ query: vi.fn(), pool: { connect: vi.fn() } }));
vi.mock('../../../services/agentSessionService.js', () => ({ handleStatusTransition: vi.fn(), reconcileOnStartup: vi.fn() }));
vi.mock('../../../services/auditService.js', () => ({ writeAudit: vi.fn(async () => {}) }));

const { query } = await import('../../../db/pool.js');
const { writeAudit } = await import('../../../services/auditService.js');
const { handleStatusTransition } = await import('../../../services/agentSessionService.js');
const esl = await import('../../../services/eslService.js');

const evt = (agentId, status) => ({
  getHeader: (h) => ({ 'Event-Subclass': 'callcenter::info', 'CC-Action': 'agent-status-change', 'CC-Agent': agentId, 'CC-Agent-Status': status })[h],
});
const sql = () => query.mock.calls.map(([s]) => String(s));
let emitted;
beforeEach(() => {
  vi.clearAllMocks();
  emitted = [];
  esl.ccEvents.removeAllListeners('agent:status');
  esl.ccEvents.on('agent:status', (p) => emitted.push(p));
});

describe('agent-status-change through the real handler', () => {
  it('switched-off agent reported Available: not stored, not broadcast, correction attempted and audited', async () => {
    query.mockImplementation(async (s) => (/SELECT active FROM agents/.test(String(s)) ? { rows: [{ active: false }] } : { rows: [] }));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await esl._handleCallcenterEventForTests(evt('off@default', 'Available'));
    expect(sql().some((s) => /INSERT INTO agents/.test(s))).toBe(false);
    expect(sql().some((s) => /agent_state_log/.test(s))).toBe(false);
    expect(handleStatusTransition).not.toHaveBeenCalled();
    expect(emitted).toEqual([]);
    // FreeSWITCH is not connected in tests: the attempt fails, is logged and audited as failed.
    expect(writeAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'AGENT_STATUS_CORRECTED', entityId: 'off@default',
      newValue: expect.objectContaining({ status: 'Logged Out', result: 'failed' }) }));
  });

  it('active agent reported Available: stored, logged and broadcast exactly as before', async () => {
    query.mockImplementation(async (s) => (/SELECT active FROM agents/.test(String(s)) ? { rows: [{ active: true }] } : { rows: [] }));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await esl._handleCallcenterEventForTests(evt('on@default', 'Available'));
    expect(sql().some((s) => /INSERT INTO agents/.test(s))).toBe(true);
    expect(sql().some((s) => /INSERT INTO agent_state_log/.test(s))).toBe(true);
    expect(handleStatusTransition).toHaveBeenCalledWith('on@default', 'Available', 'fs_event');
    expect(emitted).toEqual([{ agentId: 'on@default', status: 'Available' }]);
    expect(writeAudit).not.toHaveBeenCalled();
  });

  it('switched-off agent reported Logged Out (the correction\'s echo): stored and broadcast, no lookup', async () => {
    query.mockResolvedValue({ rows: [] });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await esl._handleCallcenterEventForTests(evt('off@default', 'Logged Out'));
    expect(sql().some((s) => /SELECT active FROM agents/.test(s))).toBe(false);
    expect(emitted).toEqual([{ agentId: 'off@default', status: 'Logged Out' }]);
  });
});
