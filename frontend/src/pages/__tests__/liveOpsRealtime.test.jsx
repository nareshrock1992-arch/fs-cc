/**
 * LO-1 — Live Operations real-time internals: one shared clock, durations tick in place, table rows are
 * not re-rendered every second, no extra requests, one listener per socket event, stable "Newest" order.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const T0 = new Date('2026-12-14T10:00:00.000Z').getTime();
const iso = (msAgo) => new Date(T0 - msAgo).toISOString();

const h = vi.hoisted(() => ({
  agents: [], calls: [], prequeue: [], serverOffset: 0,
  listeners: new Map(),          // event → Set(handler) (fake socket)
  phoneRenders: { n: 0 },        // PhoneStatus renders = agent rows rendered
}));

vi.mock('../../api/client.js', () => ({
  Calls: {
    live: vi.fn(async () => h.calls), prequeue: vi.fn(async () => h.prequeue), forceHangup: vi.fn(),
    monitorCurrent: vi.fn(async () => ({ session: null })), monitorStart: vi.fn(), monitorMode: vi.fn(), monitorStop: vi.fn(),
  },
  Stats: {
    liveAgents: vi.fn(async () => ({ agents: h.agents, eslConnected: true, server_time: new Date(Date.now() + h.serverOffset).toISOString() })),
    queues: vi.fn(async () => [{ queue_name: 'support@default', display_name: 'Support', sla_seconds: 30,
      offered_today: 0, answered_today: 0, abandoned_today: 0 }]),
    callsTrend: vi.fn(async () => []),
  },
  Agents: { setStatus: vi.fn(), history: vi.fn(async () => []) },
  Reports: { agentActivityDetail: vi.fn(async () => ({ call_metrics: { calls_answered: 0, avg_talk_seconds: 0, total_talk_seconds: 0 }, state_durations: { break_seconds: 0 } })) },
  Schedules: { queueStatus: vi.fn(async () => []) },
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
vi.mock('../../hooks/useAuth.js', () => ({ useAuth: () => ({ user: { id: 1, role: 'supervisor', permissions: ['change_agent_state'] } }) }));
// Agent rows read the phone status once per render (LO-6c Phone column): the count = agent rows rendered.
vi.mock('../../lib/phoneStatus.js', async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, phoneStatusView: (s) => { h.phoneRenders.n++; return real.phoneStatusView(s); } };
});

const { Calls, Stats } = await import('../../api/client.js');
const { clockStats } = await import('../liveops/clock.js');
const { default: LiveOperations } = await import('../LiveOperations.jsx');

let host; let root;
const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
const mount = async () => { await act(async () => root.render(createElement(LiveOperations))); await flush(); };
const advance = async (ms) => { await act(async () => { vi.advanceTimersByTime(ms); }); await flush(); };
const TAB_OF = { 'Agent floor': 'agents', 'Calls waiting & ringing': 'waiting', 'Live calls': 'live', 'Queues': 'queues', 'IVR & Pre-Queue Monitor': 'ivr', 'Queues needing attention': 'overview', 'Alerts': 'overview', 'Calls by hour': 'overview' };
const findSection = (title) => [...host.querySelectorAll('section')].find(s => s.querySelector('h2')?.textContent.trim() === title);
// Lists live in workspace tabs (LO-3): open the tab that holds the section first.
const section = (title) => {
  if (!findSection(title) && TAB_OF[title]) act(() => { host.querySelector('#lo-tab-' + TAB_OF[title])?.click(); });
  return findSection(title);
};
const rowsOf = (title) => [...(section(title)?.querySelectorAll('tbody tr:not([data-group-row])') || [])];
const cellText = (tr, i) => tr.querySelectorAll('td')[i].textContent;

function agent(id, name, state, extra = {}) {
  return { agent_id: id, full_name: name, avaya_extension: id.slice(1), operational_state: state, queues: [{ queue: 'support@default', display_name: 'Support' }],
    state_since: iso(65_000), login_at: iso(3_600_000), current_call: null, phone_status: null, ...extra };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(T0);
  h.serverOffset = 0; h.listeners.clear(); h.phoneRenders.n = 0; h.prequeue = [];
  h.agents = [
    agent('a1001', 'Ann', 'On Call', { current_call: { call_uuid: 'c-talk', ani: '0501', queue_name: 'support@default', agent_answer_time: iso(125_000), queue_enter_time: iso(140_000) } }),
    agent('a1002', 'Bob', 'Ringing', { state_since: iso(4_000), current_call: { call_uuid: 'c-ring', ani: '0502', queue_name: 'support@default', queue_enter_time: iso(20_000) } }),
    agent('a1003', 'Cid', 'Offline', { login_at: null }),
  ];
  h.calls = [
    { call_uuid: 'c-talk', ani: '0501', queue_name: 'support@default', agent_id: 'a1001', disposition: 'answered', queue_enter_time: iso(140_000), agent_answer_time: iso(125_000) },
    { call_uuid: 'c-old', ani: '0503', queue_name: 'support@default', agent_id: null, disposition: 'waiting', queue_enter_time: iso(30_000) },
    { call_uuid: 'c-new', ani: '0504', queue_name: 'support@default', agent_id: null, disposition: 'waiting', queue_enter_time: iso(10_000) },
    { call_uuid: 'c-edge', ani: '0505', queue_name: 'support@default', agent_id: null, disposition: 'waiting', queue_enter_time: iso(28_000) },
  ];
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.clearAllMocks(); });

describe('Live Operations — LO-1 real-time internals', () => {
  it('shows the same durations as before and they tick every second', async () => {
    // Comfortable rows show "logged in"; Call time is an optional column (LO-6c). Columns: agent, state · time, phone, queues, call, call time.
    localStorage.setItem('fscc.liveops.v1:1', JSON.stringify({ v: 1, view: { agents: { density: 'comfortable', extra: ['calltime'], group: 'none' } } }));
    await mount();
    const ann = rowsOf('Agent floor').find(tr => tr.textContent.includes('Ann'));
    expect(cellText(ann, 0)).toContain('Ext 1001 · logged in 1:00:00');
    expect(cellText(ann, 1)).toContain('1:05');      // in state
    expect(cellText(ann, 5)).toBe('2:05');           // call duration
    const cid = rowsOf('Agent floor').find(tr => tr.textContent.includes('Cid'));
    expect(cellText(cid, 0)).not.toContain('logged in');
    expect(cellText(cid, 5)).toBe('—');
    await advance(3000);
    expect(cellText(ann, 1)).toContain('1:08');
    expect(cellText(ann, 5)).toBe('2:08');
    expect(cellText(ann, 0)).toContain('logged in 1:00:03');
    localStorage.clear();
  });

  it('a clock tick re-renders no agent row (300 agents)', async () => {
    h.agents = Array.from({ length: 300 }, (_, i) => agent(`a${2000 + i}`, `Agent ${i}`, 'Idle'));
    h.calls = [];
    await mount();
    // LO-4: only the visible agent rows are in the page; the table still says 300.
    // 300 agents + 1 group header ("Available") + the header row.
    expect(section('Agent floor').querySelector('table').getAttribute('aria-rowcount')).toBe('302');
    const rendered = section('Agent floor').querySelectorAll('tr[data-agent-row]').length;
    expect(rendered).toBeGreaterThan(10);
    expect(rendered).toBeLessThanOrEqual(60);
    const before = h.phoneRenders.n;
    await advance(1000);
    await advance(1000);
    expect(h.phoneRenders.n).toBe(before);             // rows untouched
    const first = section('Agent floor').querySelector('tr[data-agent-row]');
    expect(cellText(first, 1)).toContain('1:07');      // but the duration cell ticked
  }, 20_000);                                          // 300 rows: slow on a busy CI/PC

  it('marks a waiting call as breached the second it passes the target', async () => {
    await mount();
    const edge = () => rowsOf('Calls waiting & ringing').find(tr => tr.textContent.includes('0505'));
    expect(edge().textContent).toContain('Within');     // 28 s of 30 s
    await advance(3000);
    expect(edge().textContent).toContain('Breached');   // 31 s
  });

  it('"Newest" keeps a ringing call in place (no jump every second)', async () => {
    await mount();
    const sel = section('Calls waiting & ringing').querySelector('select[aria-label="Sort calls"]');
    await act(async () => { sel.value = 'newest'; sel.dispatchEvent(new Event('change', { bubbles: true })); });
    const order = () => rowsOf('Calls waiting & ringing').map(tr => cellText(tr, 1));
    // c-new (10 s) → c-ring (entered queue 20 s ago) → c-edge (28 s) → c-old (30 s)
    expect(order()).toEqual(['0504', '0502', '0505', '0503']);
    await advance(1000); await advance(1000);
    expect(order()).toEqual(['0504', '0502', '0505', '0503']);
  });

  it('the clock makes no requests; polling stays every 6 s', async () => {
    await mount();
    expect(Calls.live).toHaveBeenCalledTimes(1);
    await advance(5000);
    expect(Calls.live).toHaveBeenCalledTimes(1);
    await advance(1000);
    expect(Calls.live).toHaveBeenCalledTimes(2);
    expect(Stats.liveAgents).toHaveBeenCalledTimes(2);
  });

  it('one listener per socket event, one clock interval, stopped on unmount', async () => {
    await mount();
    await advance(3000);
    for (const [evt, set] of h.listeners) expect(set.size, evt).toBe(1);
    expect(h.listeners.has('agent:status')).toBe(true);
    expect(clockStats().running).toBe(true);
    act(() => root.unmount());
    expect(clockStats()).toEqual({ subscribers: 0, running: false });
    root = createRoot(host); // afterEach unmounts again
  });

  it('a burst of socket events causes one reload after 400 ms', async () => {
    await mount();
    expect(Calls.live).toHaveBeenCalledTimes(1);
    await act(async () => {
      for (const evt of ['call:enqueued', 'agent:status', 'call:bridged', 'agent:state']) {
        for (const fn of h.listeners.get(evt)) fn({});
      }
      vi.advanceTimersByTime(399);
    });
    expect(Calls.live).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(Calls.live).toHaveBeenCalledTimes(2);
  });

  it('duration sorts: longest in state / longest call first, missing times last', async () => {
    h.calls = [];
    h.agents = [
      agent('a1', 'Short', 'Idle', { state_since: iso(10_000) }),
      agent('a2', 'NoTime', 'Idle', { state_since: null, status_since: null }),
      agent('a3', 'Long', 'On Call', { state_since: iso(90_000), current_call: { call_uuid: 'x1', agent_answer_time: iso(20_000) } }),
      agent('a4', 'Mid', 'On Call', { state_since: iso(50_000), current_call: { call_uuid: 'x2', agent_answer_time: iso(40_000) } }),
    ];
    await mount();
    const sel = section('Agent floor').querySelector('select[aria-label="Sort agents"]');
    const names = () => rowsOf('Agent floor').map(tr => tr.querySelector('td [data-agent-name]').textContent);
    await act(async () => { sel.value = 'duration'; sel.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(names()).toEqual(['Long', 'Mid', 'Short', 'NoTime']);
    await act(async () => { sel.value = 'calldur'; sel.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(names().slice(0, 2)).toEqual(['Mid', 'Long']);
  });

  it('durations follow the server clock (skew)', async () => {
    h.serverOffset = 60_000;                              // server is 1 min ahead of this PC
    h.agents = [agent('a1009', 'Dee', 'Idle', { state_since: new Date(T0 + 60_000 - 5_000).toISOString() })];
    h.calls = [];
    await mount();
    const dee = rowsOf('Agent floor')[0];
    expect(cellText(dee, 1)).toContain('0:05');
  });
});
