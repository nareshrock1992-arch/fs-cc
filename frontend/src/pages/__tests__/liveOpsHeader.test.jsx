/**
 * LO-2 — Live Operations header: status line, queue scope (saved in the browser), scoped KPIs and lists.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const T0 = new Date('2026-12-14T10:00:00.000Z').getTime();
const iso = (msAgo) => new Date(T0 - msAgo).toISOString();

const h = vi.hoisted(() => ({ agents: [], calls: [], stats: [], esl: true, fail: false }));

vi.mock('../../api/client.js', () => ({
  Calls: {
    live: vi.fn(async () => { if (h.fail) throw new Error('down'); return h.calls; }),
    prequeue: vi.fn(async () => []), forceHangup: vi.fn(),
    monitorCurrent: vi.fn(async () => ({ session: null })), monitorStart: vi.fn(), monitorMode: vi.fn(), monitorStop: vi.fn(),
  },
  Stats: {
    liveAgents: vi.fn(async () => { if (h.fail) throw new Error('down'); return { agents: h.agents, eslConnected: h.esl, server_time: new Date(Date.now()).toISOString() }; }),
    queues: vi.fn(async () => h.stats),
    callsTrend: vi.fn(async () => []),
  },
  Agents: { setStatus: vi.fn(), history: vi.fn(async () => []) },
  Reports: { agentActivityDetail: vi.fn(async () => ({ call_metrics: { calls_answered: 0, avg_talk_seconds: 0, total_talk_seconds: 0 }, state_durations: { break_seconds: 0 } })) },
  Schedules: { queueStatus: vi.fn(async () => []) },
}));
vi.mock('../../api/socket.js', () => ({ useSocketEvent: () => {} }));
vi.mock('../../hooks/useAuth.js', () => ({ useAuth: () => ({ user: { id: 7, role: 'supervisor', permissions: [] } }) }));
vi.mock('../../components/PhoneStatus.jsx', () => ({ default: () => null }));

const { default: LiveOperations } = await import('../LiveOperations.jsx');

let host; let root;
const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
const mount = async () => { root = createRoot(host); await act(async () => root.render(createElement(LiveOperations))); await flush(); };
const remount = async () => { act(() => root.unmount()); await mount(); };
const advance = async (ms) => { await act(async () => { vi.advanceTimersByTime(ms); }); await flush(); };
const click = (el) => act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const TAB_OF = { 'Agent floor': 'agents', 'Calls waiting & ringing': 'waiting', 'Live calls': 'live', 'Queues': 'queues', 'IVR & Pre-Queue Monitor': 'ivr', 'Queues needing attention': 'overview', 'Alerts': 'overview', 'Calls by hour': 'overview' };
const findSection = (title) => [...host.querySelectorAll('section')].find(s => s.querySelector('h2')?.textContent.trim() === title);
// Lists live in workspace tabs (LO-3): open the tab that holds the section first.
const section = (title) => {
  if (!findSection(title) && TAB_OF[title]) act(() => { host.querySelector('#lo-tab-' + TAB_OF[title])?.click(); });
  return findSection(title);
};
const rowsOf = (title) => [...(section(title)?.querySelectorAll('tbody tr:not([data-group-row])') || [])];
// KPI tiles (LO-6a: grouped Now / Today, each tile marked data-kpi).
const kpi = (label) => {
  const box = [...host.querySelectorAll('[data-kpi]')].find(d => d.firstChild?.textContent === label);
  return { value: box.children[1].textContent, sub: box.children[2]?.textContent };
};
// Agents tile (LO-6 design): a bar split by state + the five counts, e.g. "2 available, 1 on call, …".
const agentsLegend = () => host.querySelector('[data-kpi="agents"]').children[2]?.textContent;
// Alerts are one button in the command bar (LO-6a); the list opens in a menu.
const alertsBtn = () => host.querySelector('[data-testid="alerts-button"]');
const openAlerts = async () => { await click(alertsBtn()); return host.querySelector('[role="dialog"][aria-label="Alerts"]'); };
const scopeBtn = () => host.querySelector('[data-testid="scope-bar"] button[aria-haspopup]');
const openPicker = async () => { await click(scopeBtn()); return host.querySelector('[role="dialog"][aria-label="Choose queues"]'); };
const checkbox = (pop, label) => [...pop.querySelectorAll('label')].find(l => l.textContent.trim() === label).querySelector('input');
const typeInto = (input, value) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});

const Q = (name, display, extra = {}) => ({ queue_name: `${name}@default`, display_name: display, sla_seconds: 30,
  offered_today: 0, answered_today: 0, abandoned_today: 0, ...extra });
const agent = (id, name, state, queues, extra = {}) => ({ agent_id: id, full_name: name, avaya_extension: id.slice(1),
  operational_state: state, queues: queues.map(q => ({ queue: `${q}@default`, display_name: q })),
  state_since: iso(60_000), login_at: iso(600_000), current_call: null, phone_status: null, ...extra });
const waiting = (uuid, queue, msAgo) => ({ call_uuid: uuid, ani: uuid, queue_name: `${queue}@default`, agent_id: null,
  disposition: 'waiting', queue_enter_time: iso(msAgo) });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(T0);
  localStorage.clear();
  h.esl = true; h.fail = false;
  h.stats = [
    Q('support', 'Support', { offered_today: 10, answered_today: 8, abandoned_today: 2, sla_pct_today: 50, avg_wait_today: 20 }),
    Q('billing', 'Billing', { offered_today: 30, answered_today: 30, abandoned_today: 0, sla_pct_today: 100, avg_wait_today: 10 }),
  ];
  h.agents = [
    agent('a1', 'Sam', 'Idle', ['support']),
    agent('a2', 'Bea', 'Idle', ['billing']),
    agent('a3', 'Ben', 'On Call', ['billing'], { current_call: { call_uuid: 'c-talk', ani: '0599', queue_name: 'billing@default', agent_answer_time: iso(30_000) } }),
  ];
  h.calls = [
    waiting('0501', 'support', 10_000),
    waiting('0502', 'billing', 40_000),
    waiting('0503', 'billing', 5_000),
    { call_uuid: 'c-talk', ani: '0599', queue_name: 'billing@default', agent_id: 'a3', disposition: 'answered', queue_enter_time: iso(50_000), agent_answer_time: iso(30_000) },
  ];
  host = document.createElement('div'); document.body.appendChild(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.clearAllMocks(); });

describe('Live Operations — LO-2 header', () => {
  it('all queues: same figures as before, live status, scope shows everything', async () => {
    await mount();
    expect(scopeBtn().textContent).toContain('All queues (2)');
    expect(host.querySelector('[data-testid="scope-bar"]').textContent).toContain('3 agents · 4 open calls in scope');
    expect(kpi('Waiting').value).toBe('3');
    expect(kpi('Answered').value).toBe('38');
    expect(kpi('Answered').sub).toBe('of 40 offered');          // was "Calls today 40"
    expect(kpi('Abandoned').value).toBe('2');
    expect(kpi('Abandoned').sub).toBe('5% of calls');            // 2 ÷ 40
    expect(kpi('Service level').value).toBe('87.5%');   // (0.5×10 + 1×30) / 40
    expect(agentsLegend()).toMatch(/^2 available, /);
    const status = host.querySelector('[data-testid="status-line"]').textContent;
    expect(status).toContain('Live');
    // Billing caller waiting 0:40 over a 30 s target → critical: counted on the button, named in the menu.
    expect(alertsBtn().textContent).toContain('1 critical');
    expect((await openAlerts()).textContent).toContain('Billing: service level breached');
    expect(rowsOf('Queues needing attention')).toHaveLength(2);
  });

  it('scope = one queue: KPIs, queue table, calls and agents follow it', async () => {
    await mount();
    const pop = await openPicker();
    await act(async () => { checkbox(pop, 'Billing').click(); });
    expect(scopeBtn().textContent).toContain('1 of 2 queues');
    expect(host.querySelector('[data-testid="scope-bar"]').textContent).toContain('2 agents · 3 open calls in scope');
    expect(kpi('Waiting').value).toBe('2');
    expect(kpi('Longest wait').value).toBe('0:40');
    expect(kpi('Answered').sub).toBe('of 30 offered');
    expect(kpi('Service level').value).toBe('100%');
    expect(kpi('Avg wait').value).toBe('0:10');
    expect(agentsLegend()).toMatch(/^1 available, /);
    expect(rowsOf('Queues needing attention').map(r => r.cells[0].textContent)).toEqual(['Billing']);
    expect(rowsOf('Calls waiting & ringing').map(r => r.cells[1].textContent).sort()).toEqual(['0502', '0503']);
    expect(rowsOf('Agent floor').map(r => r.querySelector('td [data-agent-name]').textContent).sort()).toEqual(['Bea', 'Ben']);
    // Calls by hour has no per-queue data: says so.
    expect(section('Calls by hour').textContent).toContain('all queues');
    // IVR callers have no queue yet: not scoped, and it says so.
    expect(section('IVR & Pre-Queue Monitor').textContent).toContain('· all queues');
  });

  it('scope survives a reload; a deleted queue is dropped; corrupt storage means all queues', async () => {
    await mount();
    const pop = await openPicker();
    await act(async () => { checkbox(pop, 'Support').click(); });
    expect(JSON.parse(localStorage.getItem('fscc.liveops.v1:7')).scope).toEqual(['support']);
    await remount();
    expect(scopeBtn().textContent).toContain('1 of 2 queues');
    expect(kpi('Waiting').value).toBe('1');

    localStorage.setItem('fscc.liveops.v1:7', JSON.stringify({ v: 1, scope: ['gone'], sets: [] }));
    await remount();
    expect(scopeBtn().textContent).toContain('All queues (2)');

    localStorage.setItem('fscc.liveops.v1:7', '{not json');
    await remount();
    expect(scopeBtn().textContent).toContain('All queues (2)');
    expect(kpi('Waiting').value).toBe('3');
  });

  it('saves a queue set, applies it from the picker and deletes it', async () => {
    await mount();
    let pop = await openPicker();
    await act(async () => { checkbox(pop, 'Billing').click(); });
    await typeInto(pop.querySelector('input[aria-label="Name for this queue set"]'), 'Money');
    await act(async () => { pop.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(JSON.parse(localStorage.getItem('fscc.liveops.v1:7')).sets).toEqual([{ name: 'Money', queues: ['billing'] }]);
    const chip = (name) => [...pop.querySelectorAll('[aria-label="Saved queue sets"] button')].find(b => b.textContent === name);
    await click(chip('All queues'));
    expect(scopeBtn().textContent).toContain('All queues (2)');
    await click(chip('Money'));
    expect(scopeBtn().textContent).toContain('1 of 2 queues');
    expect(chip('Money').getAttribute('aria-pressed')).toBe('true');
    await click(pop.querySelector('[aria-label="Delete set Money"]'));
    expect(chip('Money')).toBeUndefined();
    pop = host.querySelector('[role="dialog"]');
    expect(pop).not.toBeNull();
  });

  it('alerts follow the scope; quiet line when the scope has no critical problem', async () => {
    await mount();
    const pop = await openPicker();
    await act(async () => { checkbox(pop, 'Support').click(); });   // Billing's breached caller is out of scope
    const line = host.querySelector('[data-testid="status-line"]').textContent;
    expect(line).toContain('No critical alerts');
    expect(section('Alerts').textContent).not.toContain('Billing');
  });

  it('saved sets survive a reload; a scope keeps its queues that still exist', async () => {
    localStorage.setItem('fscc.liveops.v1:7', JSON.stringify({ v: 1, scope: ['billing', 'gone'], sets: [{ name: 'Money', queues: ['billing'] }] }));
    await mount();
    expect(scopeBtn().textContent).toContain('1 of 2 queues');
    expect(kpi('Waiting').value).toBe('2');
    const pop = await openPicker();
    const money = [...pop.querySelectorAll('[aria-label="Saved queue sets"] button')].find(b => b.textContent === 'Money');
    expect(money.getAttribute('aria-pressed')).toBe('true');
  });

  it('Esc closes the picker and returns focus to the scope button', async () => {
    await mount();
    await openPicker();
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(scopeBtn());
  });

  it('critical alerts: counted on the button (announced), all of them listed in the menu', async () => {
    h.stats = ['q1', 'q2', 'q3'].map(n => Q(n, n.toUpperCase()));
    h.agents = [];
    h.calls = [waiting('c1', 'q1', 5_000), waiting('c2', 'q2', 5_000), waiting('c3', 'q3', 5_000)];
    await mount();
    const alert = host.querySelector('[role="alert"][data-testid="critical-announce"]');
    expect(alert.textContent.trim()).toBe('3 critical alerts');      // announced, apart from the button
    expect(alertsBtn().textContent.trim()).toBe('3 critical');
    const menu = await openAlerts();
    expect([...menu.querySelectorAll('li')].map(li => li.querySelector('.text-sm').textContent))
      .toEqual(['Q1: no agent available', 'Q2: no agent available', 'Q3: no agent available']);
  });

  it('stale feed: amber status and KPI values marked "as of"', async () => {
    await mount();
    h.fail = true;
    await advance(18_000);
    const status = host.querySelector('[data-testid="status-line"]').textContent;
    expect(status).toContain('Stale — reconnecting');
    expect(status).toContain('last update 0:18 ago');
    expect(kpi('Waiting').sub).toBe('as of 0:18 ago');
    expect(agentsLegend()).toMatch(/^\d+ available, /);             // Agents counts stay (greyed) …
    expect(host.querySelector('[data-kpi="agents"]').firstChild.textContent).toBe('Agents · as of 0:18 ago'); // … dated in the label
  });

  it('disconnected: red status, no duplicate FreeSWITCH alert in the critical line', async () => {
    h.esl = false;
    await mount();
    const line = host.querySelector('[data-testid="status-line"]');
    expect(line.textContent).toContain('Disconnected');
    expect(line.querySelector('[data-testid="critical-announce"]').textContent.trim()).toBe('1 critical alert');
    const menu = await openAlerts();
    expect(menu.textContent).toContain('Billing: service level breached');
    expect(menu.textContent).not.toContain('FreeSWITCH');   // said once, in the health box
    expect(kpi('Waiting').sub).toMatch(/^as of /);
  });
});
