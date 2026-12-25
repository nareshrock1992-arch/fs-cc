/**
 * UI Phase 0 PR-A "portal data" — numbers that were wrong or missing on the admin portal.
 * One describe per plan row (A1–A9, A11, A12); A10 formatter units are in lib/__tests__/format.test.js.
 * Fake backend only (mocked API client); no real data.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

// Recharts' ResponsiveContainer needs ResizeObserver, which jsdom lacks.
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

const m = vi.hoisted(() => ({ listeners: new Map() }));
vi.mock('../../api/client.js', () => ({
  Stats: {
    businessDate: vi.fn(), queues: vi.fn(), callsTrend: vi.fn(), utilization: vi.fn(),
  },
  Reports: {
    exportFile: vi.fn(), callVolume: vi.fn(), queuePerformance: vi.fn(), agentPerformance: vi.fn(),
    ivrPaths: vi.fn(), cdr: vi.fn(), callReasons: vi.fn(), agentDaily: vi.fn(),
    agentActivity: vi.fn(), breakHistory: vi.fn(),
  },
  Agents: { list: vi.fn() },
  Queues: { list: vi.fn() },
  BreakCodes: { list: vi.fn() },
}));
vi.mock('../../api/socket.js', async () => {
  const { useEffect } = await import('react');
  return {
    useSocketEvent: (evt, handler) => useEffect(() => {
      const set = m.listeners.get(evt) || new Set(); set.add(handler); m.listeners.set(evt, set);
      return () => set.delete(handler);
    }, [evt, handler]),
  };
});

const { Stats, Reports, Agents, Queues, BreakCodes } = await import('../../api/client.js');
const { resetBusinessZone } = await import('../../lib/format.js');
const { saveFile } = await import('../../lib/quality.js');
const { default: ReportsPage, volumeDayLabel } = await import('../Reports.jsx');
const { default: CDRTable } = await import('../../components/reports/CDRTable.jsx');
const { default: QueueStats } = await import('../QueueStats.jsx');
const { default: Dashboard } = await import('../Dashboard.jsx');
const { fillHours } = await import('../liveops/model.js');
const { default: AgentPerformance, hasRingData } = await import('../AgentPerformanceDashboard.jsx');
const { default: BreakHistory } = await import('../reports/BreakHistoryReport.jsx');

let host; let root;
const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
const render = async (el) => { await act(async () => root.render(createElement(MemoryRouter, null, el))); await flush(); };
const button = (text) => [...host.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
const emit = (evt) => (m.listeners.get(evt) || new Set()).forEach((f) => f());
const text = () => host.textContent.replace(/\s+/g, ' ');

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks(); m.listeners.clear();
  resetBusinessZone();
  Stats.businessDate.mockResolvedValue({ business_timezone: 'Asia/Riyadh', business_date: '2026-12-18' });
  Stats.callsTrend.mockResolvedValue([]); Stats.utilization.mockResolvedValue({ pct: null });
  Reports.callVolume.mockResolvedValue([]); Reports.queuePerformance.mockResolvedValue([]);
  Reports.agentPerformance.mockResolvedValue([]); Reports.ivrPaths.mockResolvedValue({ dtmf: [], queues: [], other: [] });
  Reports.cdr.mockResolvedValue([]); Reports.callReasons.mockResolvedValue({ categories: [] });
  Reports.agentDaily.mockResolvedValue([]); Reports.agentActivity.mockResolvedValue({ agents: [] });
  Reports.breakHistory.mockResolvedValue({ data: [], total: 0 });
  Agents.list.mockResolvedValue([]); Queues.list.mockResolvedValue([]); BreakCodes.list.mockResolvedValue([]);
  host = document.createElement('div'); document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.restoreAllMocks(); });

// ── A1 ──────────────────────────────────────────────────────────────────────
describe('A1 report CSV downloads carry the token and every filter', () => {
  it('Queue / Agent / Volume CSV download through the API client with the date range', async () => {
    const save = vi.spyOn(saveFile, 'save').mockImplementation(() => {});
    Reports.exportFile.mockResolvedValue(new Blob(['a,b\n']));
    await render(createElement(ReportsPage));
    expect(host.querySelector('a[download]')).toBeNull();          // no token-less link left
    for (const [label, type] of [['Queue CSV', 'queue-performance'], ['Agent CSV', 'agent-performance'], ['Volume CSV', 'call-volume']]) {
      await act(async () => { button(label).click(); });
      await flush();
      expect(Reports.exportFile).toHaveBeenLastCalledWith(type, { from: '2026-12-12', to: '2026-12-18' });
      expect(save).toHaveBeenLastCalledWith(expect.any(Blob), `${type}-2026-12-12-2026-12-18.csv`);
    }
  });

  it('a failed export says so', async () => {
    Reports.exportFile.mockRejectedValue({ response: { data: { error: 'No token provided' } } });
    await render(createElement(ReportsPage));
    await act(async () => { button('Queue CSV').click(); });
    await flush();
    expect(host.querySelector('[role="alert"]').textContent).toBe('CSV export failed: No token provided');
  });

  it('the CDR CSV includes the Disposition filter', async () => {
    globalThis.URL.createObjectURL = vi.fn(() => 'blob:x'); globalThis.URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await render(createElement(CDRTable, { from: '2026-12-12', to: '2026-12-18' }));
    const sel = [...host.querySelectorAll('select')].find((s) => s.querySelector('option[value="abandoned_queue"]'));
    await act(async () => { sel.value = 'abandoned_queue'; sel.dispatchEvent(new Event('change', { bubbles: true })); });
    await flush();
    Reports.cdr.mockClear();
    await act(async () => { button('Export CSV').click(); });
    await flush();
    expect(Reports.cdr).toHaveBeenCalledWith(expect.objectContaining({ from: '2026-12-12', to: '2026-12-18', disposition: 'abandoned_queue', limit: 5000 }));
  });

  it('A10: the CDR shows its times in the business zone and says which zone', async () => {
    Reports.cdr.mockResolvedValue([{ call_uuid: 'c1', start_time: '2026-12-18T07:00:00Z', end_time: null, disposition: 'answered' }]);
    await render(createElement(CDRTable, { from: '2026-12-12', to: '2026-12-18' }));
    expect(text()).toContain('Times in Asia/Riyadh');
    expect(text()).toMatch(/10:00:00/);
  });
});

// ── A2 – A5 Queue Stats ─────────────────────────────────────────────────────
const Q = (over = {}) => ({
  queue_name: 'support@default', display_name: 'ZZ TEST Support', strategy: 'longest-idle-agent',
  max_wait_time: 300, sla_seconds: 20, waiting: 0, active: 1, available_agents: 3, longest_wait_seconds: 0,
  offered_today: 4, answered_today: 3, abandoned_today: 1, abandoned_queue_today: 1, abandoned_agent_today: 0,
  avg_wait_today: 0, sla_pct_today: '75.0', ...over,
});

describe('A2 Queue Stats service-level label uses the target, not the max wait', () => {
  it('says "Answered within 20 s"', async () => {
    Stats.queues.mockResolvedValue([Q()]);
    await render(createElement(QueueStats));
    expect(text()).toContain('Answered within 20 s');
    expect(text()).not.toContain('SLA (300s)');
  });
});

describe('A3 Queue Stats "available" says what it counts', () => {
  it('label "In Available status" with the hint', async () => {
    Stats.queues.mockResolvedValue([Q()]);
    await render(createElement(QueueStats));
    expect(text()).toContain('In Available status');
    expect(text()).toContain('includes agents on a call');
    expect(text()).not.toContain('Agents Available');
  });
});

describe('A4 Queue Stats: "—" only when unknown, a real 0 stays 0', () => {
  const stat = (label) => [...host.querySelectorAll('p')].find((p) => p.textContent.trim() === label)?.nextElementSibling?.textContent;
  it('nothing offered → rates "—" (not 0 %)', async () => {
    Stats.queues.mockResolvedValue([Q({ offered_today: 0, answered_today: 0, abandoned_today: 0, abandoned_queue_today: 0, abandoned_agent_today: undefined, sla_pct_today: null })]);
    await render(createElement(QueueStats));
    expect(stat('Answer Rate')).toBe('—');
    expect(stat('Abandon Rate')).toBe('—');
    expect(stat('Avg Wait')).toBe('—');
    expect(stat('Missed by Agent')).toBe('—');
    expect(stat('Offered')).toBe('0');
  });
  it('a real 0 s average wait shows "0:00"; a real 0 missed shows 0', async () => {
    Stats.queues.mockResolvedValue([Q()]);
    await render(createElement(QueueStats));
    expect(stat('Avg Wait')).toBe('0:00');
    expect(stat('Missed by Agent')).toBe('0');
    expect(stat('Answer Rate')).toBe('75%');
  });
});

describe('A5 Queue Stats keeps data on a failed refresh and debounces events', () => {
  it('an error after data keeps the cards and says "could not refresh"', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    Stats.queues.mockResolvedValueOnce([Q()]).mockRejectedValue(new Error('Network Error'));
    await render(createElement(QueueStats));
    expect(text()).toContain('ZZ TEST Support');
    await act(async () => { vi.advanceTimersByTime(8000); });
    await flush();
    expect(text()).toContain('ZZ TEST Support');
    expect(host.querySelector('[data-testid="qs-freshness"]').textContent).toMatch(/^As of .+ · could not refresh \(Network Error\)/);
  });
  it('a burst of socket events makes one request', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    Stats.queues.mockResolvedValue([Q()]);
    await render(createElement(QueueStats));
    Stats.queues.mockClear();
    act(() => { emit('call:enqueued'); emit('agent:state'); emit('call:bridged'); emit('agent:status'); emit('channel:hangup'); });
    expect(Stats.queues).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(400); });
    await flush();
    expect(Stats.queues).toHaveBeenCalledTimes(1);
  });
});

// ── A6 Dashboard ────────────────────────────────────────────────────────────
describe('A6 Dashboard shows when the figures are from and marks them stale', () => {
  it('"Updated hh:mm:ss", then on a failed refresh the data stays and is marked', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    Stats.queues.mockResolvedValueOnce([Q()]).mockRejectedValue(new Error('Network Error'));
    await render(createElement(Dashboard));
    expect(host.querySelector('[data-testid="dash-freshness"]').textContent).toMatch(/^Updated \d{2}:\d{2}:\d{2}( [AP]M)?/);
    await act(async () => { vi.advanceTimersByTime(60_000); });
    await flush();
    expect(text()).toContain('ZZ TEST Support');                    // old numbers still shown…
    expect(host.querySelector('[data-testid="dash-freshness"]').textContent)
      .toMatch(/^As of \d{2}:\d{2}:\d{2}( [AP]M)? · could not refresh \(Network Error\)/);   // …but marked
  });
});

// ── A7 Calls by hour ────────────────────────────────────────────────────────
describe('A7 Calls by hour keeps quiet hours on the axis', () => {
  const r = (hour, offered) => ({ hour, offered, answered: offered, abandoned: 0 });
  it('hours 9 and 11 → 9, 10, 11 with 10 = 0', () => {
    expect(fillHours([r('09:00', 3), r('11:00', 2)])).toEqual([r('09:00', 3), { hour: '10:00', offered: 0, answered: 0, abandoned: 0 }, r('11:00', 2)]);
  });
  it('fills up to the current business hour, never before the first call, nothing when no calls', () => {
    expect(fillHours([r('09:00', 1)], 11).map((x) => x.hour)).toEqual(['09:00', '10:00', '11:00']);
    expect(fillHours([r('09:00', 1)], 7).map((x) => x.hour)).toEqual(['09:00']);
    expect(fillHours([], 11)).toEqual([]);
  });
});

// ── A8 / A9 Agent Performance ───────────────────────────────────────────────
const AG = (over = {}) => ({
  agent_id: '1001', full_name: 'ZZ TEST Ann', calls_offered: 4, calls_answered: 3, calls_missed: 1,
  answer_rate: '75.0', avg_talk_seconds: 60, total_talk_seconds: 180, avg_ring_seconds: 5, total_ring_seconds: 20, ...over,
});

describe('A8 Agent Performance: one period for the whole page', () => {
  it('the top and the Sessions part request the same explicit dates', async () => {
    Reports.agentPerformance.mockResolvedValue([AG()]);
    await render(createElement(AgentPerformance));
    const top = Reports.agentPerformance.mock.calls.at(-1)[0];
    expect(top).toEqual({ from: '2026-12-12', to: '2026-12-18' });
    expect(Reports.agentActivity).toHaveBeenCalledWith({ from: '2026-12-12', to: '2026-12-18' });
    expect(host.querySelector('[data-testid="ap-scope"]').textContent).toContain('2026-12-12 to 2026-12-18');
  });
});

describe('A9 Agent Performance: "—" when there is no data; no ring data is never "fastest"', () => {
  const kpi = (label) => [...host.querySelectorAll('p,span,div')].find((e) => e.children.length === 0 && e.textContent.trim() === label)
    ?.closest('div')?.parentElement?.textContent;
  it('no answered calls → Avg Talk and Avg Ring "—", not 0:00', async () => {
    Reports.agentPerformance.mockResolvedValue([AG({ calls_answered: 0, calls_missed: 4, answer_rate: '0.0', avg_talk_seconds: 0, total_talk_seconds: 0, avg_ring_seconds: 0, total_ring_seconds: 0 })]);
    await render(createElement(AgentPerformance));
    expect(kpi('Avg Talk')).toContain('—');
    expect(kpi('Avg Ring')).toContain('—');
    expect(text()).not.toMatch(/Avg Talk\s*0:00/);
  });
  it('an agent without ring data does not win "Fastest Response"', async () => {
    Reports.agentPerformance.mockResolvedValue([
      AG({ agent_id: '1001', full_name: 'ZZ TEST Nora', avg_ring_seconds: 0, total_ring_seconds: 0 }),
      AG({ agent_id: '1002', full_name: 'ZZ TEST Ben', avg_ring_seconds: 7, total_ring_seconds: 28 }),
    ]);
    await render(createElement(AgentPerformance));
    const card = [...host.querySelectorAll('p')].find((p) => p.textContent === 'Fastest Response').parentElement;
    expect(card.textContent).toContain('ZZ TEST Ben');
    expect(card.textContent).toContain('0:07 avg ring');
    expect(hasRingData({ avg_ring_seconds: 0, total_ring_seconds: 0 })).toBe(false);
    expect(hasRingData({ avg_ring_seconds: null, total_ring_seconds: 5 })).toBe(false);
  });
});

// ── A11 Break History ───────────────────────────────────────────────────────
describe('A11 Break History reason filter when the list is not allowed', () => {
  it('403 → "Reasons list not available" instead of an empty list', async () => {
    BreakCodes.list.mockRejectedValue({ response: { status: 403 } });
    await render(createElement(BreakHistory));
    const sel = host.querySelector('select[aria-label="Break reason"]');
    expect(sel.disabled).toBe(true);
    expect(sel.textContent).toBe('Reasons list not available');
  });
  it('with the right the reasons are listed; times show the business zone', async () => {
    BreakCodes.list.mockResolvedValue([{ code: 'LUNCH', name: 'Lunch' }]);
    await render(createElement(BreakHistory));
    const sel = host.querySelector('select[aria-label="Break reason"]');
    expect(sel.disabled).toBe(false);
    expect(sel.textContent).toContain('Lunch');
    expect(host.querySelector('[data-testid="zone-note"]').textContent).toBe('Times in Asia/Riyadh');
  });
});

// ── A12 (extra) Reports volume chart day labels ─────────────────────────────
describe('A12 Reports volume chart shows "12 Dec", not a raw timestamp', () => {
  it('gives the backend calendar day whatever the backend zone is', () => {
    expect(volumeDayLabel('2026-12-11T21:00:00.000Z')).toBe('12 Dec');   // Riyadh backend (seen on the lab)
    expect(volumeDayLabel('2026-12-12T00:00:00.000Z')).toBe('12 Dec');   // UTC backend
    expect(volumeDayLabel('2026-12-11T18:30:00.000Z')).toBe('12 Dec');   // India backend
    expect(volumeDayLabel('2026-12-12')).toBe('12 Dec');                 // plain date
    expect(volumeDayLabel('2026-12-31T21:00:00.000Z')).toBe('1 Jan');    // year edge, Riyadh
    expect(volumeDayLabel('2026-01-05')).toBe('5 Jan');
    expect(volumeDayLabel('weird')).toBe('weird');
  });
});
