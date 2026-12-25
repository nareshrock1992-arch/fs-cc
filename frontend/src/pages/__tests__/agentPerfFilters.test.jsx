/**
 * Agent Performance filters: queue filter, linked queue/agent lists, period quick picks, Reset, scope line.
 * Fake backend only (mocked API client); "ZZ TEST" data, no real data.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

// Recharts' ResponsiveContainer needs ResizeObserver, which jsdom lacks.
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

vi.mock('../../api/client.js', () => ({
  Stats: { businessDate: vi.fn() },
  Reports: { agentPerformance: vi.fn(), agentDaily: vi.fn(), agentActivity: vi.fn() },
  Agents: { list: vi.fn() },
  Queues: { list: vi.fn() },
}));

const { Stats, Reports, Agents, Queues } = await import('../../api/client.js');
const { default: AgentPerformance, narrowFilters, periodRange } = await import('../AgentPerformanceDashboard.jsx');

const QUEUES = [
  { name: 'CompCommun@ZZTEST', display_name: 'ZZ TEST CompCommun' },
  { name: 'Billing@ZZTEST',    display_name: 'ZZ TEST Billing' },
];
const AGENTS = [
  { agent_id: '1001', full_name: 'ZZ TEST Wednesday', queues: [{ queue: 'CompCommun@ZZTEST', level: 1, position: 1 }] },
  { agent_id: '1002', full_name: 'ZZ TEST Ben', queues: [{ queue: 'Billing@ZZTEST', level: 1, position: 1 }] },
  { agent_id: '1003', full_name: 'ZZ TEST Cara', queues: [
    { queue: 'CompCommun@ZZTEST', level: 1, position: 1 }, { queue: 'Billing@ZZTEST', level: 1, position: 2 }] },
];

let host; let root;
const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
const render = async () => { await act(async () => root.render(createElement(MemoryRouter, null, createElement(AgentPerformance)))); await flush(); };
const sel = (label) => host.querySelector(`select[aria-label="${label}"]`);
const optionTexts = (label) => [...sel(label).options].map(o => o.textContent);
const choose = async (label, value) => {
  const el = sel(label);
  await act(async () => {
    // React tracks the value; set it through the native setter so the change event is seen.
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, value);
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await flush();
};
const typeDate = async (label, value) => {
  const el = host.querySelector(`input[aria-label="${label}"]`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await flush();
};
const button = (text) => [...host.querySelectorAll('button')].find(b => b.textContent.trim() === text);
const lastPerf = () => Reports.agentPerformance.mock.calls.at(-1)[0];
const lastDaily = () => Reports.agentDaily.mock.calls.at(-1)[0];
const scope = () => host.querySelector('[data-testid="ap-scope"]').textContent;

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  Stats.businessDate.mockResolvedValue({ business_timezone: 'Asia/Riyadh', business_date: '2026-12-18' });
  Reports.agentPerformance.mockResolvedValue([]);
  Reports.agentDaily.mockResolvedValue([]);
  Reports.agentActivity.mockResolvedValue({ agents: [] });
  Agents.list.mockResolvedValue(AGENTS);
  Queues.list.mockResolvedValue(QUEUES);
  host = document.createElement('div'); document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); });

describe('default request is unchanged', () => {
  it('Last 7 days, no queue, no agent; no Custom dates and no Reset shown', async () => {
    await render();
    expect(lastPerf()).toEqual({ from: '2026-12-12', to: '2026-12-18' });
    expect(lastDaily()).toEqual({ from: '2026-12-12', to: '2026-12-18', agent: undefined });
    expect(sel('Period').value).toBe('7d');
    expect(host.querySelector('input[type="date"]')).toBeNull();
    expect(button('Reset filters')).toBeUndefined();
    expect(scope()).toContain('All queues');
    expect(scope()).toContain('All agents');
    expect(scope()).toContain('2026-12-12 to 2026-12-18');
  });
  it('every control has an accessible label', async () => {
    await render();
    for (const l of ['Period', 'Queue', 'Agent']) expect(sel(l)).not.toBeNull();
    await choose('Period', 'custom');
    expect(host.querySelector('input[aria-label="From"]')).not.toBeNull();
    expect(host.querySelector('input[aria-label="To"]')).not.toBeNull();
  });
});

describe('queue filter', () => {
  it('lists queues by display name and sends the queue name to both reports', async () => {
    await render();
    expect(optionTexts('Queue')).toEqual(['All queues', 'ZZ TEST Billing', 'ZZ TEST CompCommun']);
    await choose('Queue', 'CompCommun@ZZTEST');
    expect(lastPerf()).toEqual({ from: '2026-12-12', to: '2026-12-18', queue: 'CompCommun@ZZTEST' });
    expect(lastDaily()).toMatchObject({ queue: 'CompCommun@ZZTEST' });
    expect(scope()).toContain('ZZ TEST CompCommun');
    await choose('Queue', '');
    expect(lastPerf()).toEqual({ from: '2026-12-12', to: '2026-12-18' });
  });
  it('still offers queues from agent tiers when the queue list is refused', async () => {
    Queues.list.mockRejectedValue({ response: { status: 403 } });
    await render();
    expect(optionTexts('Queue')).toEqual(['All queues', 'Billing@ZZTEST', 'CompCommun@ZZTEST']);
  });
});

describe('linked queue / agent lists', () => {
  it('queue chosen → Agent list shows only its members', async () => {
    await render();
    await choose('Queue', 'CompCommun@ZZTEST');
    expect(optionTexts('Agent')).toEqual([
      'All agents in ZZ TEST CompCommun', 'ZZ TEST Wednesday (1001)', 'ZZ TEST Cara (1003)']);
  });
  it("agent chosen → Queue list shows only that agent's queues", async () => {
    await render();
    await choose('Agent', '1001');
    expect(optionTexts('Queue')).toEqual(["All of ZZ TEST Wednesday's queues", 'ZZ TEST CompCommun']);
    expect(lastDaily()).toMatchObject({ agent: '1001' });
    expect(scope()).toContain('ZZ TEST Wednesday');
  });
  it('choices that still fit are kept while switching between the narrowed lists', async () => {
    await render();
    await choose('Agent', '1003');                 // Cara is in both queues
    await choose('Queue', 'Billing@ZZTEST');
    expect(sel('Agent').value).toBe('1003');
    await choose('Agent', '');
    await choose('Agent', '1002');                 // Ben, Billing only
    expect(sel('Queue').value).toBe('Billing@ZZTEST');
    await choose('Queue', '');
    await choose('Agent', '1001');                 // Wednesday: CompCommun only
    await choose('Queue', 'CompCommun@ZZTEST');
    expect(sel('Agent').value).toBe('1001');
  });
  it('narrowFilters drops a choice that no longer fits', () => {
    // Agent not in the chosen queue → All agents.
    let r = narrowFilters({ queues: QUEUES, agents: AGENTS, queue: 'Billing@ZZTEST', agent: '1001' });
    expect(r.agent).toBe('');
    expect(r.queue).toBe('Billing@ZZTEST');
    // Unknown queue / agent (removed since) → All.
    r = narrowFilters({ queues: QUEUES, agents: AGENTS, queue: 'Gone@ZZTEST', agent: '9999' });
    expect(r).toMatchObject({ queue: '', agent: '', allQueuesText: 'All queues', allAgentsText: 'All agents' });
    // Lists not loaded yet → keep the choice.
    r = narrowFilters({ queues: [], agents: [], queue: 'Billing@ZZTEST', agent: '1002' });
    expect(r).toMatchObject({ queue: 'Billing@ZZTEST', agent: '1002' });
  });
});

describe('period quick picks', () => {
  it.each([
    ['today',     '2026-12-18', '2026-12-18'],
    ['yesterday', '2026-12-17', '2026-12-17'],
    ['7d',        '2026-12-12', '2026-12-18'],
    ['30d',       '2026-11-19', '2026-12-18'],
    ['month',     '2026-12-01', '2026-12-18'],
  ])('%s → %s to %s', async (period, from, to) => {
    await render();
    await choose('Period', period);
    expect(lastPerf()).toEqual({ from, to });
    expect(lastDaily()).toMatchObject({ from, to });
    expect(scope()).toContain(`${from} to ${to}`);
    expect(host.querySelector('input[type="date"]')).toBeNull();
  });
  it('periodRange handles month starts and year boundaries', () => {
    expect(periodRange('month', '2026-01-01')).toEqual({ from: '2026-01-01', to: '2026-01-01' });
    expect(periodRange('yesterday', '2026-01-01')).toEqual({ from: '2025-12-31', to: '2025-12-31' });
    expect(periodRange('7d', null)).toEqual({ from: '', to: '' });
  });
  it('Custom shows From/To, starts from the range on screen and uses typed dates', async () => {
    await render();
    await choose('Period', '30d');
    await choose('Period', 'custom');
    expect(host.querySelector('input[aria-label="From"]').value).toBe('2026-11-19');
    expect(host.querySelector('input[aria-label="To"]').value).toBe('2026-12-18');
    await typeDate('From', '2026-12-01');
    await typeDate('To', '2026-12-05');
    expect(lastPerf()).toEqual({ from: '2026-12-01', to: '2026-12-05' });
    // A cleared From falls back to To − 6 days (same rule as the server).
    await typeDate('From', '');
    expect(lastPerf()).toEqual({ from: '2026-11-29', to: '2026-12-05' });
  });
});

describe('Reset filters', () => {
  it('returns to Last 7 days, all queues, all agents', async () => {
    await render();
    await choose('Period', 'custom');
    await typeDate('From', '2026-12-01');
    await choose('Queue', 'Billing@ZZTEST');
    await choose('Agent', '1002');
    expect(scope()).toContain('ZZ TEST Billing');
    expect(scope()).toContain('ZZ TEST Ben');
    await act(async () => { button('Reset filters').click(); });
    await flush();
    expect(sel('Period').value).toBe('7d');
    expect(sel('Queue').value).toBe('');
    expect(sel('Agent').value).toBe('');
    expect(lastPerf()).toEqual({ from: '2026-12-12', to: '2026-12-18' });
    expect(button('Reset filters')).toBeUndefined();
    expect(host.querySelector('input[type="date"]')).toBeNull();
  });
});

describe('summary cards for one agent', () => {
  const ROWS = [
    { agent_id: '1001', full_name: 'ZZ TEST Wednesday', calls_offered: 50, calls_answered: 33, calls_missed: 17,
      answer_rate: '66.0', total_talk_seconds: 3727, avg_talk_seconds: 116, total_ring_seconds: 900, avg_ring_seconds: 18 },
    { agent_id: '1003', full_name: 'ZZ TEST Cara', calls_offered: 10, calls_answered: 4, calls_missed: 6,
      answer_rate: '40.0', total_talk_seconds: 400, avg_talk_seconds: 100, total_ring_seconds: 100, avg_ring_seconds: 10 },
  ];
  const card = (label) => {
    // The summary card: a label <p> whose card also holds the big number (.text-metric).
    const cardEl = [...host.querySelectorAll('.text-metric')].map(m => m.parentElement)
      .find(c => [...c.querySelectorAll('p')].some(x => x.textContent.trim() === label));
    return cardEl.querySelector('.text-metric').textContent;
  };

  it('an agent with no calls in the period shows zeros, not the team totals', async () => {
    Reports.agentPerformance.mockResolvedValue(ROWS);
    await render();
    expect(card('Calls Offered')).toBe('60');                 // All agents = team total
    await choose('Agent', '1002');                            // ZZ TEST Ben: no row in this period
    expect(card('Calls Offered')).toBe('0');
    expect(card('Calls Answered')).toBe('0');
    expect(card('Calls Missed')).toBe('0');
    expect(card('Answer Rate')).toBe('—');
    expect(card('Avg Talk')).toBe('—');
    expect(card('Avg Ring')).toBe('—');
    expect(host.textContent).toContain('No calls for ZZ TEST Ben');   // says why, instead of an empty table
    expect(host.textContent).not.toContain('Agent Comparison');
  });

  it('an agent with calls shows only their own numbers', async () => {
    Reports.agentPerformance.mockResolvedValue(ROWS);
    await render();
    await choose('Agent', '1001');
    expect(card('Calls Offered')).toBe('50');
    expect(card('Calls Answered')).toBe('33');
  });
});
