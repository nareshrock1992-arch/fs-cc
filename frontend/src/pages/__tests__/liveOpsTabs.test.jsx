/**
 * LO-3 — Live Operations workspace tabs: Overview (default), Queues, Waiting & ringing, Live calls, IVR,
 * Agent floor. Each tab keeps its own search, chips and sort; tab/chips/sort are saved, search is not.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const T0 = new Date('2026-12-14T10:00:00.000Z').getTime();
const iso = (msAgo) => new Date(T0 - msAgo).toISOString();

const h = vi.hoisted(() => ({ agents: [], calls: [], stats: [], hours: [], listeners: new Map() }));

vi.mock('../../api/client.js', () => ({
  Calls: {
    live: vi.fn(async () => h.calls), prequeue: vi.fn(async () => []), forceHangup: vi.fn(),
    monitorCurrent: vi.fn(async () => ({ session: null })), monitorStart: vi.fn(), monitorMode: vi.fn(), monitorStop: vi.fn(),
  },
  Stats: {
    liveAgents: vi.fn(async () => ({ agents: h.agents, eslConnected: true, server_time: new Date(Date.now()).toISOString() })),
    queues: vi.fn(async () => h.stats),
    callsTrend: vi.fn(async () => []),
  },
  Agents: { setStatus: vi.fn(), history: vi.fn(async () => []) },
  Reports: { agentActivityDetail: vi.fn(async () => ({ call_metrics: { calls_answered: 0, avg_talk_seconds: 0, total_talk_seconds: 0 }, state_durations: { break_seconds: 0 } })) },
  Schedules: { queueStatus: vi.fn(async () => h.hours) },
}));
vi.mock('../../api/socket.js', async () => {
  const { useEffect } = await import('react');
  return {
    useSocketEvent: (evt, handler) => useEffect(() => {
      const set = h.listeners.get(evt) || new Set(); set.add(handler); h.listeners.set(evt, set);
      return () => set.delete(handler);
    }, [evt, handler]),
  };
});
vi.mock('../../hooks/useAuth.js', () => ({ useAuth: () => ({ user: { id: 9, role: 'supervisor', permissions: [] } }) }));
vi.mock('../../components/PhoneStatus.jsx', () => ({ default: () => null }));

const { Calls } = await import('../../api/client.js');
const { default: LiveOperations } = await import('../LiveOperations.jsx');

let host; let root;
const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
const mount = async () => { root = createRoot(host); await act(async () => root.render(createElement(LiveOperations))); await flush(); };
const remount = async () => { act(() => root.unmount()); await mount(); };
const tab = (id) => host.querySelector(`#lo-tab-${id}`);
const open = (id) => act(async () => { tab(id).click(); });
const panel = () => host.querySelector('[role="tabpanel"]');
const rows = () => [...panel().querySelectorAll('tbody tr:not([data-group-row])')];
const count = (id) => tab(id).querySelector('.count-pill:last-child')?.textContent;
const chip = (group, label) => [...host.querySelectorAll(`[role="group"][aria-label="${group}"] button`)].find(b => b.textContent.startsWith(label));
const typeInto = (input, value) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});
const pickSort = (label, value) => act(async () => {
  const sel = panel().querySelector(`select[aria-label="${label}"]`);
  sel.value = value; sel.dispatchEvent(new Event('change', { bubbles: true }));
});
const names = () => rows().map(r => r.querySelector('[data-agent-name]')?.textContent);
const queueNames = () => rows().map(r => [...r.cells].find(c => c.classList.contains('font-medium')).firstChild.textContent);

const Q = (name, extra = {}) => ({ queue_name: `${name}@default`, display_name: name.toUpperCase(), sla_seconds: 30,
  offered_today: 0, answered_today: 0, abandoned_today: 0, ...extra });
const agent = (id, name, state, queues, extra = {}) => ({ agent_id: id, full_name: name, avaya_extension: id.slice(1),
  operational_state: state, queues: queues.map(q => ({ queue: `${q}@default`, display_name: q.toUpperCase() })),
  state_since: iso(60_000), login_at: iso(600_000), current_call: null, phone_status: null, ...extra });
const waiting = (uuid, queue, msAgo) => ({ call_uuid: uuid, ani: uuid, queue_name: `${queue}@default`, agent_id: null,
  disposition: 'waiting', queue_enter_time: iso(msAgo) });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(T0);
  localStorage.clear(); h.listeners.clear();
  // 10 queues: q1 critical (caller waiting, nobody free), q2 attention (caller waiting, one free), q3 closed, rest healthy/no agents.
  h.stats = ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8', 'q9', 'q10'].map(n => Q(n));
  h.stats[3] = Q('q4', { offered_today: 10, answered_today: 6, abandoned_today: 4, sla_pct_today: 40 });
  h.hours = [{ queue: 'q3@default', open: false, reason: 'closed', closure_name: null }];
  h.agents = [
    agent('a1', 'Amy', 'Idle', ['q2']),
    agent('a2', 'Ali', 'On Break', ['q1']),
    agent('a3', 'Bo', 'On Call', ['q4'], { current_call: { call_uuid: 'c-talk', ani: '0599', queue_name: 'q4@default', agent_answer_time: iso(90_000) } }),
    ...['q5', 'q6', 'q7', 'q8', 'q9', 'q10', 'q3'].map((q, i) => agent(`b${i}`, `Agent ${q}`, 'Idle', [q])),
  ];
  h.calls = [
    waiting('0501', 'q1', 12_000),
    waiting('0502', 'q2', 5_000),
    { call_uuid: 'c-talk', ani: '0599', queue_name: 'q4@default', agent_id: 'a3', disposition: 'answered', queue_enter_time: iso(100_000), agent_answer_time: iso(90_000) },
  ];
  host = document.createElement('div'); document.body.appendChild(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.clearAllMocks(); });

describe('Live Operations — LO-3 workspace tabs', () => {
  it('opens on Overview: top 8 queues by urgency, then "View all" goes to the Queues tab', async () => {
    await mount();
    expect([...host.querySelectorAll('[role="tab"]')].map(t => t.textContent.replace(/\d.*$/, '').trim()))
      .toEqual(['Overview', 'Agent floor', 'Waiting & ringing', 'Live calls', 'Queues', 'IVR']);
    expect(tab('overview').getAttribute('aria-selected')).toBe('true');
    expect(queueNames()).toHaveLength(8);
    expect(queueNames().slice(0, 2)).toEqual(['Q1', 'Q2']);                  // critical, then attention
    expect(panel().textContent).toContain('Showing 8 of 10 queues');
    const viewAll = [...panel().querySelectorAll('button')].find(b => b.textContent.startsWith('View all 10 queues'));
    await act(async () => { viewAll.click(); });
    expect(tab('queues').getAttribute('aria-selected')).toBe('true');
    expect(rows()).toHaveLength(10);
    expect(document.activeElement).toBe(tab('queues'));                     // focus follows, not lost to <body>
  });

  it('Queues tab: health chips with counts, Closed from business hours, sorts', async () => {
    await mount();
    await open('queues');
    expect(chip('Queue health', 'Critical').textContent).toBe('Critical1');
    expect(chip('Queue health', 'Closed').textContent).toBe('Closed1');
    await act(async () => { chip('Queue health', 'Closed').click(); });
    expect(queueNames()).toEqual(['Q3']);
    expect(rows()[0].textContent).toContain('Closed');
    expect(count('queues')).toBe('1');                                       // tab count = filtered rows
    expect(panel().textContent).toContain('1 of 10');
    await act(async () => { [...panel().querySelectorAll('button')].find(b => b.textContent === 'Reset').click(); });
    await pickSort('Sort queues', 'sl');
    expect(queueNames()[0]).toBe('Q4');                                      // 40 % is the lowest service level
    await pickSort('Sort queues', 'name');
    expect(queueNames().slice(0, 3)).toEqual(['Q1', 'Q10', 'Q2']);
  });

  it('Queues tab: tick queues → "Show only these 2 queues" sets the screen scope', async () => {
    await mount();
    await open('queues');
    await act(async () => { panel().querySelector('input[aria-label="Select Q1"]').click(); });
    await act(async () => { panel().querySelector('input[aria-label="Select Q4"]').click(); });
    const btn = [...panel().querySelectorAll('button')].find(b => b.textContent === 'Show only these 2 queues');
    await act(async () => { btn.click(); });
    expect(host.querySelector('[data-testid="scope-bar"] button[aria-haspopup]').textContent).toContain('2 of 10 queues');
    expect(rows()).toHaveLength(2);
  });

  it('each tab keeps its search, chips and sort; reload keeps tab, chips and sort but not search', async () => {
    await mount();
    await open('agents');
    await act(async () => { chip('Agent state', 'Available').click(); });
    await pickSort('Sort agents', 'agent');
    await typeInto(panel().querySelector('input[type="search"]'), 'amy');
    expect(names()).toEqual(['Amy']);
    expect(panel().textContent).toContain('1 of 10');
    for (let i = 0; i < 10; i++) { await open(i % 2 ? 'queues' : 'waiting'); }
    await open('agents');
    expect(panel().querySelector('input[type="search"]').value).toBe('amy');
    expect(names()).toEqual(['Amy']);
    await remount();
    expect(tab('agents').getAttribute('aria-selected')).toBe('true');
    expect(chip('Agent state', 'Available').getAttribute('aria-pressed')).toBe('true');
    expect(panel().querySelector('select[aria-label="Sort agents"]').value).toBe('agent');
    expect(chip('Agent state', 'On break').textContent).toBe('On break1');   // chip counts = agents in scope
    expect(panel().querySelector('input[type="search"]').value).toBe('');
    expect(count('agents')).toBe(String(rows().length));                     // 8 available agents
    expect(rows()).toHaveLength(8);
  });

  it('Waiting & ringing and Live calls are separate lists', async () => {
    await mount();
    await open('waiting');
    expect(rows().map(r => r.cells[1].textContent).sort()).toEqual(['0501', '0502']);
    await act(async () => { chip('Call state', 'Ringing').click(); });
    expect(panel().textContent).toContain('No calls match the current filters');
    await open('live');
    expect(rows().map(r => r.cells[1].textContent)).toEqual(['0599']);
    expect(rows()[0].textContent).toContain('1:30');                          // talking for 90 s
  });

  it('Agents summary on Overview opens the Agent floor with that state', async () => {
    await mount();
    const onBreak = [...panel().querySelectorAll('button')].find(b => b.textContent.includes('On break'));
    await act(async () => { onBreak.click(); });
    expect(tab('agents').getAttribute('aria-selected')).toBe('true');
    expect(names()).toEqual(['Ali']);
    expect(document.activeElement).toBe(tab('agents'));
  });

  it('keyboard: arrow keys move between tabs', async () => {
    await mount();
    tab('overview').focus();
    // LO-6c order: Overview · Agent floor · Waiting & ringing · Live calls · Queues · IVR
    await act(async () => { tab('overview').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); });
    expect(tab('agents').getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tab('agents'));
    await act(async () => { tab('agents').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })); });
    expect(tab('ivr').getAttribute('aria-selected')).toBe('true');
    expect(panel().getAttribute('aria-labelledby')).toBe('lo-tab-ivr');
  });

  it('switching tabs adds no request and no socket listener', async () => {
    await mount();
    const before = Calls.live.mock.calls.length;
    for (const id of ['queues', 'waiting', 'live', 'ivr', 'agents', 'overview', 'agents', 'queues', 'live', 'overview']) await open(id);
    expect(Calls.live.mock.calls.length).toBe(before);
    for (const [evt, set] of h.listeners) expect(set.size, evt).toBe(1);
  });

  it('alerts menu "See all in Overview" opens Overview and focuses the Alerts panel', async () => {
    h.calls = ['q5', 'q6', 'q7'].map((q, i) => waiting(`x${i}`, q, 40_000));   // 3 queues over target
    await mount();
    await open('agents');
    await act(async () => { host.querySelector('[data-testid="alerts-button"]').click(); });
    const more = [...host.querySelectorAll('[role="dialog"][aria-label="Alerts"] button')].find(b => b.textContent === 'See all in Overview');
    await act(async () => { more.click(); });
    expect(tab('overview').getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement.textContent).toContain('Alerts');
  });
});
