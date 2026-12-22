/**
 * LO-5 — saved views (the whole screen under a name) and the view the page opens on.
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

const { Calls, Stats } = await import('../../api/client.js');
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

const KEY = 'fscc.liveops.v1:9';
const viewsBtn = () => host.querySelector('[data-testid="views-menu"] > button');
const menu = () => host.querySelector('[role="dialog"][aria-label="Saved views"]');
const btn = (label) => host.querySelector(`button[aria-label="${label}"]`);
const click = (el) => act(async () => { el.click(); });
const scopeLabel = () => host.querySelector('[data-testid="scope-bar"] button[aria-haspopup]').textContent;
const saveAs = async (name) => {
  if (!menu()) await click(viewsBtn());
  await typeInto(menu().querySelector('#lo-view-name'), name);
  await act(async () => { menu().querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
};
const apply = async (name) => {
  if (!menu()) await click(viewsBtn());
  await click([...menu().querySelectorAll('li > button:first-child')].find(b => b.textContent === name));
};
const pickScope = async (names_) => {
  await click(host.querySelector('[data-testid="scope-bar"] button[aria-haspopup]'));
  for (const n of names_) {
    await click([...host.querySelectorAll('[role="dialog"][aria-label="Choose queues"] input[type="checkbox"]')].find(i => i.closest('label').textContent.includes(n)));
  }
  await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
};

describe('Live Operations — LO-5 saved views', () => {
  it('saves the whole screen, shows its name, and switches between views in one click', async () => {
    await mount();
    expect(viewsBtn().textContent).toContain('Custom');
    await click(viewsBtn());
    expect(menu().textContent).toContain('No saved views yet');
    await pickScope(['Q1', 'Q2']);
    await open('waiting');
    await click(chip('Call state', 'Waiting'));
    await saveAs('Billing waiting');
    expect(viewsBtn().textContent).toContain('Billing waiting');

    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    await click(host.querySelector('[data-testid="scope-bar"] button.text-primary'));   // Clear scope
    await open('agents');
    await act(async () => { const sel = panel().querySelector('select[aria-label="Row density"]'); sel.value = 'compact'; sel.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(viewsBtn().textContent).toContain('Custom');
    await saveAs('Floor compact');

    await apply('Billing waiting');
    expect(tab('waiting').getAttribute('aria-selected')).toBe('true');
    expect(scopeLabel()).toContain('2 of 10 queues');
    expect(chip('Call state', 'Waiting').getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(viewsBtn());
    await apply('Floor compact');
    expect(tab('agents').getAttribute('aria-selected')).toBe('true');
    expect(scopeLabel()).toContain('All queues');
    expect(panel().querySelector('tr[data-agent-row]').style.height).toBe('32px');
  });

  it('the same name replaces; delete removes it and its ★', async () => {
    await mount();
    await saveAs('Mine');
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    await open('queues');
    await click(viewsBtn());
    await typeInto(menu().querySelector('#lo-view-name'), 'Mine');
    expect(menu().querySelector('button[type="submit"]').textContent).toBe('Replace');
    await act(async () => { menu().querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(menu().querySelectorAll('li')).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(KEY)).views[0].view.tab).toBe('queues');
    await click(btn('Open the page on Mine'));
    expect(JSON.parse(localStorage.getItem(KEY)).landing).toBe('Mine');
    await click(btn('Delete view Mine'));
    const saved = JSON.parse(localStorage.getItem(KEY));
    expect(saved.views).toEqual([]);
    expect(saved.landing).toBeNull();
  });

  it('opens on the ★ view; with no ★ it opens where it was left', async () => {
    await mount();
    await open('queues');
    await saveAs('Queues view');
    await click(btn('Open the page on Queues view'));
    expect(menu().textContent).toContain('The page opens on Queues view');
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    await open('live');
    await remount();
    expect(tab('queues').getAttribute('aria-selected')).toBe('true');
    expect(viewsBtn().textContent).toContain('Queues view');

    await click(viewsBtn());
    await click(btn('Stop opening on Queues view'));
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    await open('live');
    await remount();
    expect(tab('live').getAttribute('aria-selected')).toBe('true');
  });

  it('a view whose queues were deleted: missing queues are dropped when applied', async () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, views: [
      { name: 'Old', scope: ['q1', 'gone'], view: { tab: 'queues' } },
      { name: 'All gone', scope: ['gone'], view: { tab: 'live' } },
    ] }));
    await mount();
    await apply('Old');
    expect(scopeLabel()).toContain('1 of 10 queues');
    expect(viewsBtn().textContent).toContain('Old');            // still named, not "Custom"
    await apply('All gone');
    expect(scopeLabel()).toContain('All queues');
    expect(tab('live').getAttribute('aria-selected')).toBe('true');
    expect(viewsBtn().textContent).toContain('All gone');
  });

  it('after a delete, focus moves to the next view, then to the name field', async () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, views: [{ name: 'One' }, { name: 'Two' }] }));
    await mount();
    await click(viewsBtn());
    btn('Delete view One').focus();
    await click(btn('Delete view One'));
    expect(document.activeElement.textContent).toBe('Two');
    await click(btn('Delete view Two'));
    expect(document.activeElement.id).toBe('lo-view-name');
    expect(menu()).not.toBeNull();
  });

  it('the same hidden columns in any click order count as the same view', async () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, view: { tab: 'agents', agents: { hidden: ['call', 'queues'] } },
      views: [{ name: 'Lean', view: { tab: 'agents', agents: { hidden: ['queues', 'call'] } } }] }));
    await mount();
    expect(viewsBtn().textContent).toContain('Lean');
  });

  it('bad saved data is cleaned: max 10 views, names trimmed to 40, duplicates and junk dropped, ★ must exist', async () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, landing: 'nope', views: [
      { name: 'x'.repeat(60), scope: 'q1', view: { tab: 'bogus' } }, { name: '  ' }, 7, null, { name: 'Dup' }, { name: 'Dup' },
      ...Array.from({ length: 12 }, (_, i) => ({ name: `V${i}` })),
    ] }));
    await mount();
    expect(tab('overview').getAttribute('aria-selected')).toBe('true');
    await click(viewsBtn());
    const items = [...menu().querySelectorAll('li > button:first-child')].map(b => b.textContent);
    expect(items).toHaveLength(10);
    expect(items[0]).toBe('x'.repeat(40));
    expect(items.filter(n => n === 'Dup')).toHaveLength(1);
    expect(menu().textContent).toContain('The page opens where you left it');
    await typeInto(menu().querySelector('#lo-view-name'), 'Eleventh');
    expect(menu().querySelector('button[type="submit"]').disabled).toBe(true);
    expect(menu().textContent).toContain('You have 10 views');
  });

  it('keyboard: Esc closes and focus returns; no new request or listener', async () => {
    await mount();
    const before = [Calls.live.mock.calls.length, Stats.queues.mock.calls.length];
    for (let i = 0; i < 5; i++) {
      await click(viewsBtn());
      expect(viewsBtn().getAttribute('aria-expanded')).toBe('true');
      await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })); });
      expect(menu()).toBeNull();
      expect(document.activeElement).toBe(viewsBtn());
    }
    await saveAs('A'); await apply('A');
    expect([Calls.live.mock.calls.length, Stats.queues.mock.calls.length]).toEqual(before);
    for (const [evt, set] of h.listeners) expect(set.size, evt).toBe(1);
  });
});
