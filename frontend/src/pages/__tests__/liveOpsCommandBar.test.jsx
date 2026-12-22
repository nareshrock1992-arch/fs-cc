/**
 * LO-6a — Live Operations command bar: alerts menu, KPI strip (Now / Today, choose figures, collapse),
 * one scroll area on desktop-size windows. Same data, requests and socket listeners as before.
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
const { Calls, Stats, Schedules } = await import('../../api/client.js');
const { sanitizeKpi, KPI_DEFAULT } = await import('../liveops/kpis.js');
const { kpiTiles } = await import('../liveops/KpiHeader.jsx');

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

const tileIds = () => [...host.querySelectorAll('[data-kpi]')].map(d => d.getAttribute('data-kpi'));
const choose = async () => { await click(host.querySelector('button[aria-label="Choose figures"]')); return host.querySelector('[role="dialog"][aria-label="Choose figures"]'); };
const box = (pop, label) => [...pop.querySelectorAll('label')].find(l => l.textContent.trim() === label).querySelector('input');
const saved = () => JSON.parse(localStorage.getItem('fscc.liveops.v1:7'));
const ringing = (id, name, msAgo) => agent(id, name, 'Ringing', ['billing'], { state_since: iso(msAgo),
  current_call: { call_uuid: `r-${id}`, ani: '0555', queue_name: 'billing@default', queue_enter_time: iso(msAgo + 5_000) } });

describe('Live Operations — LO-6a command bar and KPI strip', () => {
  it('KPI strip: Now and Today groups with the default figures', async () => {
    await mount();
    const now = host.querySelector('[role="group"][aria-label="Now — live figures"]');
    const today = host.querySelector('[role="group"][aria-label="Today — figures for the business day"]');
    expect([...now.querySelectorAll('[data-kpi]')].map(d => d.dataset.kpi)).toEqual(['waiting', 'longest', 'agents']);
    expect([...today.querySelectorAll('[data-kpi]')].map(d => d.dataset.kpi)).toEqual(['sl', 'avgwait', 'answered', 'abandoned']);
    // The Agents tile names every state count (never colour only) under a bar split by state.
    expect(agentsLegend()).toBe('2 available, 1 on call, 0 ringing, 0 break, 0 offline');
    expect(kpi('Service level').sub).toBe('within target');
    const seg = [...host.querySelectorAll('[data-kpi="agents"] i')].map(i => Math.round(parseFloat(i.style.width)));
    expect(seg).toEqual([67, 33]);   // 2 available, 1 on call; empty states drawn as nothing
    // NOW is wider than TODAY (mockup): the Agents tile weighs more than the others.
    const flex = (g) => parseFloat(g.style.flex);
    expect(flex(now)).toBeGreaterThan(flex(today));
    // Choose figures sits in the command bar next to KPIs, not inside the strip.
    const bar = host.querySelector('[data-testid="command-bar"]');
    expect(bar.querySelector('button[aria-label="Choose figures"]')).not.toBeNull();
    expect(host.querySelector('#lo-kpis button[aria-label="Choose figures"]')).toBeNull();
    // Queue scope is one control: the "Queues" word is inside the button.
    expect(bar.querySelector('button[aria-label^="Queue scope"]').textContent).toMatch(/^QueuesAll queues/);
  });

  it('choose figures: add Active calls and Offered, keep at least one, saved per user', async () => {
    await mount();
    let pop = await choose();
    await act(async () => { box(pop, 'Active calls').click(); });
    await act(async () => { box(pop, 'Offered').click(); });
    expect(kpi('Active calls').value).toBe('1');
    expect(kpi('Offered').value).toBe('40');
    expect(saved().kpi.tiles).toEqual(['waiting', 'longest', 'agents', 'active', 'sl', 'avgwait', 'answered', 'abandoned', 'offered']);
    // Untick all but Waiting: the last one cannot be unticked.
    for (const l of ['Longest wait', 'Agents', 'Active calls', 'Service level', 'Avg wait', 'Answered', 'Abandoned', 'Offered']) {
      await act(async () => { box(pop, l).click(); });
    }
    expect(tileIds()).toEqual(['waiting']);
    expect(box(pop, 'Waiting').disabled).toBe(true);
    // Esc closes and returns focus to the button.
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(host.querySelector('[role="dialog"][aria-label="Choose figures"]')).toBeNull();
    expect(document.activeElement).toBe(host.querySelector('button[aria-label="Choose figures"]'));
    await remount();
    expect(tileIds()).toEqual(['waiting']);
    pop = await choose();
    expect(pop).not.toBeNull();
  });

  it('bad saved KPI settings fall back to the defaults; old saved data without KPI settings still loads', async () => {
    localStorage.setItem('fscc.liveops.v1:7', JSON.stringify({ v: 1, scope: ['billing'], sets: [], kpi: { collapsed: 'yes', tiles: ['nope', 7] } }));
    await mount();
    expect(tileIds()).toEqual(['waiting', 'longest', 'agents', 'sl', 'avgwait', 'answered', 'abandoned']);
    expect(scopeBtn().textContent).toContain('1 of 2 queues');
    localStorage.setItem('fscc.liveops.v1:7', JSON.stringify({ v: 1, scope: [], sets: [] }));   // LO-5 era data
    await remount();
    expect(host.querySelector('#lo-kpis')).not.toBeNull();
  });

  it('collapse: the strip hides, a one-line summary shows, and it stays collapsed after a reload', async () => {
    await mount();
    const toggle = () => host.querySelector('[data-testid="kpi-toggle"]');
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelector('[data-testid="kpi-summary"]')).toBeNull();
    await click(toggle());
    expect(host.querySelector('#lo-kpis')).toBeNull();
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(toggle().getAttribute('aria-controls')).toBeNull();      // the strip is not in the page while collapsed
    expect(toggle().textContent.trim()).toBe('KPIs');                // visible word = accessible name
    expect(host.querySelector('[data-testid="kpi-summary"]').textContent)
      .toBe('· 3 waiting · longest 0:40 · SL today 87.5% · 2 available');
    // The summary sits inside the command bar (LO-6 design), and Choose figures is gone while collapsed.
    expect(host.querySelector('[data-testid="command-bar"] [data-testid="kpi-summary"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="Choose figures"]')).toBeNull();
    // The scope count gives its place to the summary; View and KPIs stay together.
    expect(host.querySelector('[data-testid="scope-bar"]').textContent).not.toContain('in scope');
    expect(toggle().closest('.ml-auto').querySelector('button[aria-label^="Saved views"]')).not.toBeNull();
    expect(saved().kpi.collapsed).toBe(true);
    await remount();
    expect(host.querySelector('#lo-kpis')).toBeNull();
    await click(toggle());
    expect(host.querySelector('#lo-kpis')).not.toBeNull();
  });

  it('collapsed summary is marked "as of" when the feed is stale', async () => {
    localStorage.setItem('fscc.liveops.v1:7', JSON.stringify({ v: 1, scope: [], sets: [], kpi: { collapsed: true } }));
    await mount();
    h.fail = true;
    await advance(18_000);
    expect(host.querySelector('[data-testid="kpi-summary"]').textContent).toContain('(as of 0:18 ago)');
  });

  it('alerts menu: a queue alert opens that queue, an agent alert opens that agent; Esc returns focus', async () => {
    h.agents = [...h.agents, ringing('a9', 'Rita', 40_000)];
    await mount();
    expect(alertsBtn().textContent).toContain('1 critical · 1 warning');
    let menu = await openAlerts();
    expect(document.activeElement).toBe(menu.querySelector('button'));
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(host.querySelector('[role="dialog"][aria-label="Alerts"]')).toBeNull();
    expect(document.activeElement).toBe(alertsBtn());

    menu = await openAlerts();
    const item = (t) => [...menu.querySelectorAll('li button')].find(b => b.textContent.includes(t));
    await click(item('Billing: service level breached'));
    let drawer = host.querySelector('[data-testid="detail-drawer"]');
    expect(drawer.getAttribute('aria-label')).toBe('Queue details');
    expect(drawer.querySelector('h2').textContent).toBe('Billing');
    // Closing the panel puts focus back on the Alerts button (not lost on the page).
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(host.querySelector('[data-testid="detail-drawer"]')).toBeNull();
    expect(document.activeElement).toBe(alertsBtn());

    menu = await openAlerts();
    await click([...menu.querySelectorAll('li button')].find(b => b.textContent.includes('Rita not answering')));
    drawer = host.querySelector('[data-testid="detail-drawer"]');
    expect(drawer.querySelector('h2').textContent).toBe('Rita');
  });

  it('no alerts: a quiet "No critical alerts" and no menu', async () => {
    h.calls = [];
    await mount();
    const line = host.querySelector('[data-testid="status-line"]');
    expect(line.textContent).toContain('No critical alerts');
    expect(alertsBtn()).toBeNull();
  });

  it('warnings only: "No critical alerts · 1 warning", announced politely (status, not alert)', async () => {
    h.calls = [];
    h.agents = [ringing('a9', 'Rita', 40_000)];
    await mount();
    expect(alertsBtn().textContent).toContain('No critical alerts · 1 warning');
    expect(host.querySelector('[role="alert"][data-testid="critical-announce"]').textContent).toBe('');   // nothing announced
  });

  it('one scroll area: on a desktop-size window the page is sized to the window; otherwise left to its content', async () => {
    const mm = window.matchMedia;
    try {
      window.matchMedia = undefined;
      await mount();
      expect(host.firstElementChild.style.height).toBe('');
      act(() => root.unmount());
      window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
      await mount();
      expect(host.firstElementChild.style.height).toBe(`${window.innerHeight}px`);
    } finally { window.matchMedia = mm; }
  });

  it('collapsing, choosing figures and opening alerts add no request', async () => {
    await mount();
    const fns = [Calls.live, Calls.prequeue, Stats.liveAgents, Stats.queues, Stats.callsTrend, Schedules.queueStatus];
    const before = fns.map(f => f.mock.calls.length);
    await click(host.querySelector('[data-testid="kpi-toggle"]'));
    await click(host.querySelector('[data-testid="kpi-toggle"]'));
    const pop = await choose();
    await act(async () => { box(pop, 'Active calls').click(); });
    await openAlerts();
    expect(fns.map(f => f.mock.calls.length)).toEqual(before);
  });

  it('a click outside closes the alerts menu and the figure chooser', async () => {
    await mount();
    await openAlerts();
    await act(async () => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
    expect(host.querySelector('[role="dialog"][aria-label="Alerts"]')).toBeNull();
    await choose();
    await act(async () => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
    expect(host.querySelector('[role="dialog"][aria-label="Choose figures"]')).toBeNull();
  });

  it('the alerts menu closes by itself when every alert clears', async () => {
    await mount();
    await openAlerts();
    h.calls = [];
    await advance(6_000);
    expect(alertsBtn()).toBeNull();
    expect(host.querySelector('[role="dialog"][aria-label="Alerts"]')).toBeNull();
    // The next alert shows the button again, but the menu must not pop open by itself.
    h.calls = [waiting('0502', 'billing', 40_000)];
    await advance(6_000);
    expect(alertsBtn()).not.toBeNull();
    expect(host.querySelector('[role="dialog"][aria-label="Alerts"]')).toBeNull();
  });

  it('the alerts menu lists the same queue and agent alerts as the Overview Alerts panel', async () => {
    h.agents = [...h.agents, ringing('a9', 'Rita', 40_000)];
    await mount();
    const menu = await openAlerts();
    const inMenu = [...menu.querySelectorAll('li .text-sm')].map(e => e.textContent).sort();
    const panel = section('Alerts').textContent;
    expect(inMenu.length).toBe(2);
    for (const t of inMenu) expect(panel).toContain(t);
  });
});

describe('sanitizeKpi — saved KPI settings are untrusted', () => {
  it.each([
    ['missing', undefined, { collapsed: false, tiles: KPI_DEFAULT }],
    ['null', null, { collapsed: false, tiles: KPI_DEFAULT }],
    ['an array', ['waiting'], { collapsed: false, tiles: KPI_DEFAULT }],
    ['empty tiles', { tiles: [] }, { collapsed: false, tiles: KPI_DEFAULT }],
    ['unknown + duplicates, wrong order', { tiles: ['offered', 'x', 'waiting', 'waiting', '__proto__'] }, { collapsed: false, tiles: ['waiting', 'offered'] }],
    ['collapsed as 1', { collapsed: 1 }, { collapsed: false, tiles: KPI_DEFAULT }],
    ['collapsed as "true"', { collapsed: 'true' }, { collapsed: false, tiles: KPI_DEFAULT }],
    ['collapsed true', { collapsed: true, tiles: ['sl'] }, { collapsed: true, tiles: ['sl'] }],
  ])('%s', (_n, raw, want) => { expect(sanitizeKpi(raw)).toEqual(want); });
});

describe('Agents tile — short-staffed signal', () => {
  const render = async (k, asOf) => {
    const el = document.createElement('div');
    const r = createRoot(el);
    await act(async () => { r.render(kpiTiles({ k, sl: null }).agents.body(asOf)); });
    const avail = [...el.querySelectorAll('b')][0];
    r.unmount();
    return avail.className;
  };
  const base = { waiting: 0, longestWait: 0, slaBreached: 0, available: 0, onCall: 2, ringing: 0, onBreak: 1, offline: 0 };
  it('callers waiting and nobody free: the available count is red', async () => {
    expect(await render({ ...base, waiting: 3 })).toContain('text-status-error');
  });
  it('nobody waiting, or someone free, or the feed is stale: not red', async () => {
    expect(await render(base)).not.toContain('text-status-error');
    expect(await render({ ...base, waiting: 3, available: 1 })).not.toContain('text-status-error');
    expect(await render({ ...base, waiting: 3 }, '0:18')).not.toContain('text-status-error');
  });
});

describe('Live Operations — LO-6a views keep the KPI choice', () => {
  it('applying a saved view changes scope and view, not the KPI settings', async () => {
    localStorage.setItem('fscc.liveops.v1:7', JSON.stringify({ v: 1, scope: [], sets: [],
      views: [{ name: 'Billing desk', scope: ['billing'], view: { tab: 'agents' } }], kpi: { collapsed: true, tiles: ['waiting'] } }));
    await mount();
    await click(host.querySelector('button[aria-label^="Saved views"]'));
    const item = [...host.querySelectorAll('[aria-label="Your views"] button')].find(b => b.textContent.trim() === 'Billing desk');
    await click(item);
    expect(scopeBtn().textContent).toContain('1 of 2 queues');
    expect(saved().kpi).toEqual({ collapsed: true, tiles: ['waiting'] });
  });
});
