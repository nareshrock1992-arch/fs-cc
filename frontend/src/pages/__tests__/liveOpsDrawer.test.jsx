/**
 * LO-4 — detail drawer (queue / agent / call), Agent floor density + columns + virtual rows.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const T0 = new Date('2026-12-15T10:00:00.000Z').getTime();
const iso = (msAgo) => new Date(T0 - msAgo).toISOString();

const h = vi.hoisted(() => ({ agents: [], calls: [], stats: [], listeners: new Map(), user: null }));

vi.mock('../../api/client.js', () => ({
  Calls: {
    live: vi.fn(async () => h.calls), prequeue: vi.fn(async () => []), forceHangup: vi.fn(async () => ({})),
    monitorCurrent: vi.fn(async () => ({ session: null })),
    monitorStart: vi.fn(async (uuid) => ({ session: { callUuid: uuid, agentId: 'a3', extension: '3', mode: 'listen' } })),
    monitorMode: vi.fn(), monitorStop: vi.fn(),
  },
  Stats: {
    liveAgents: vi.fn(async () => ({ agents: h.agents, eslConnected: true, server_time: new Date(Date.now()).toISOString() })),
    queues: vi.fn(async () => h.stats),
    callsTrend: vi.fn(async () => []),
  },
  Agents: { setStatus: vi.fn(async () => ({})), history: vi.fn(async () => []) },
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
vi.mock('../../hooks/useAuth.js', () => ({ useAuth: () => ({ user: h.user }) }));
vi.mock('../../components/PhoneStatus.jsx', () => ({ default: () => null }));

const { Calls, Agents } = await import('../../api/client.js');
const { default: LiveOperations } = await import('../LiveOperations.jsx');

let host; let root;
const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
const mount = async () => { root = createRoot(host); await act(async () => root.render(createElement(LiveOperations))); await flush(); };
const remount = async () => { act(() => root.unmount()); await mount(); };
const advance = async (ms) => { await act(async () => { vi.advanceTimersByTime(ms); }); await flush(); };
const open = (id) => act(async () => { host.querySelector(`#lo-tab-${id}`).click(); });
const click = (el) => act(async () => { el.click(); });
const btn = (label, root_ = host) => root_.querySelector(`button[aria-label="${label}"]`);
const byText = (text, root_ = host) => [...root_.querySelectorAll('button')].find(b => b.textContent.trim() === text);
const drawer = () => host.querySelector('[data-testid="detail-drawer"]');
const agentRows = () => [...host.querySelectorAll('tr[data-agent-row]')];
const headers = () => [...host.querySelectorAll('[role="tabpanel"] thead th')].map(t => t.textContent);

const Q = (name, extra = {}) => ({ queue_name: `${name}@default`, display_name: name[0].toUpperCase() + name.slice(1), sla_seconds: 30,
  offered_today: 12, answered_today: 10, abandoned_today: 2, sla_pct_today: 75, avg_wait_today: 14, ...extra });
const agent = (id, name, state, queues, extra = {}) => ({ agent_id: id, full_name: name, avaya_extension: id.slice(1),
  operational_state: state, queues: queues.map(q => ({ queue: `${q}@default`, display_name: q[0].toUpperCase() + q.slice(1) })),
  state_since: iso(60_000), login_at: iso(600_000), current_call: null, phone_status: null, ...extra });
const TALK = { call_uuid: 'c-talk', ani: '0599', queue_name: 'sales@default', agent_answer_time: iso(90_000) };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(T0);
  localStorage.clear(); h.listeners.clear();
  h.user = { id: 11, role: 'admin', permissions: [] };
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  h.stats = [Q('sales'), Q('support')];
  h.agents = [
    agent('a1', 'Ann', 'Idle', ['sales']),
    agent('a2', 'Ben', 'On Break', ['sales', 'support', 'vip'], { break_name: 'Lunch' }),
    agent('a3', 'Cat', 'On Call', ['sales'], { current_call: TALK }),
    agent('a4', 'Dan', 'Idle', ['support']),
  ];
  h.calls = [
    { call_uuid: 'w1', ani: '0501', queue_name: 'sales@default', agent_id: null, disposition: 'waiting', queue_enter_time: iso(45_000) },
    { call_uuid: 'w2', ani: '0502', queue_name: 'sales@default', agent_id: null, disposition: 'waiting', queue_enter_time: iso(10_000) },
    { ...TALK, agent_id: 'a3', disposition: 'answered', queue_enter_time: iso(100_000) },
  ];
  host = document.createElement('div'); document.body.appendChild(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks(); });

describe('Live Operations — LO-4 detail drawer', () => {
  it('queue drawer: figures, waiting callers (longest first), agents; "See its agents" filters the Agent floor', async () => {
    await mount();
    await click(btn('Details for Sales'));
    const d = drawer();
    expect(d.getAttribute('aria-label')).toBe('Queue details');
    expect(d.querySelector('h2').textContent).toBe('Sales');
    expect(document.activeElement).toBe(d.querySelector('h2'));
    expect(d.textContent).toContain('Waiting callers (2)');
    expect([...d.querySelectorAll('li')].slice(0, 2).map(li => li.textContent)).toEqual(['05010:45', '05020:10']);
    expect(d.textContent).toContain('Agents (3 assigned)');
    expect(d.textContent).toContain('Avg wait0:14');
    await click(byText('See its agents', d));
    expect(drawer()).toBeNull();
    expect(host.querySelector('#lo-tab-agents').getAttribute('aria-selected')).toBe('true');
    expect(agentRows().map(r => r.querySelector('button').getAttribute('aria-label'))).toEqual(['Details of Cat', 'Details of Ann', 'Details of Ben']);
    await click(btn('Remove queue filter sales'));
    expect(agentRows()).toHaveLength(4);
  });

  it('queue drawer: "Show only this queue" sets the scope', async () => {
    await mount();
    await click(btn('Details for Support'));
    await click(byText('Show only this queue', drawer()));
    expect(host.querySelector('[data-testid="scope-bar"] button[aria-haspopup]').textContent).toContain('1 of 2 queues');
  });

  it('agent drawer: same Listen / Set state / End call actions; Esc closes and focus returns', async () => {
    await mount();
    await open('agents');
    const name = btn('Details of Cat');
    name.focus();
    await click(name);
    const d = drawer();
    expect(d.textContent).toContain('0599');
    expect(d.querySelector('[data-testid="call-card"]').textContent).toContain('1:30talk time');
    await click(byText('Listen', d));
    expect(Calls.monitorStart).toHaveBeenCalledWith('c-talk');
    await click(byText('End call…', d));
    expect(window.confirm).toHaveBeenCalled();
    expect(Calls.forceHangup).toHaveBeenCalledWith('c-talk');
    await act(async () => {
      const sel = d.querySelector('select[aria-label="Set state for Cat"]');
      sel.value = 'On Break'; sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    // P0 B2: a state change is confirmed first, then sent unchanged.
    await click(byText('Set to On break', host.querySelector('[data-testid="confirm-dialog"]')));
    expect(Agents.setStatus).toHaveBeenCalledWith('a3', 'On Break');
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(drawer()).toBeNull();
    expect(document.activeElement).toBe(btn('Details of Cat'));
  });

  it('a control inside a row does not open the drawer; Force hang-up moved into the drawer', async () => {
    await mount();
    await open('agents');
    const row = agentRows().find(r => r.textContent.includes('Cat'));
    expect(row.textContent).not.toContain('End call');
    // LO-6c: Set state is in the row's ⋯ menu (Ben is on break, so Available is offered).
    await click(btn('More actions for Ben'));
    expect(drawer()).toBeNull();
    await click(byText('Set to Available', host.querySelector('[role="menu"]')));
    // P0 B2: a state change is confirmed first, then sent unchanged.
    await click(byText('Set to Available', host.querySelector('[data-testid="confirm-dialog"]')));
    expect(Agents.setStatus).toHaveBeenCalledWith('a2', 'Available');
    expect(drawer()).toBeNull();
    await act(async () => { row.cells[2].dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(drawer().querySelector('h2').textContent).toBe('Cat');
  });

  it('call drawer stays live, then says "This call ended" when the call goes away', async () => {
    await mount();
    await open('waiting');
    await click(btn('Details of the call from 0501'));
    expect(drawer().textContent).toContain('Waiting0:45');
    expect(drawer().textContent).toContain('Over target');
    await advance(2000);
    expect(drawer().textContent).toContain('Waiting0:47');
    h.calls = h.calls.filter(c => c.call_uuid !== 'w1');
    await advance(4000);                                     // next 6 s poll
    expect(drawer().textContent).toContain('This call ended 0:00 ago. Figures below are no longer live.');
    await advance(3000);
    expect(drawer().textContent).toContain('This call ended 0:03 ago');
  });

  it('a live change of the open call does not take focus away from where the supervisor is', async () => {
    await mount();
    await open('waiting');
    await click(btn('Details of the call from 0501'));
    expect(drawer().querySelector('h2').textContent).toBe('0501');
    const search = host.querySelector('[role="tabpanel"] input[type="search"], [role="tabpanel"] input');
    search.focus();
    h.calls = h.calls.map(c => c.call_uuid === 'w1' ? { ...c, disposition: 'answered', agent_id: 'a1', caller_name: 'Zoe' } : c);
    await advance(6000);
    expect(drawer().querySelector('h2').textContent).toBe('Zoe');
    expect(document.activeElement).toBe(search);
  });

  it('opening and closing drawers adds no request and no socket listener', async () => {
    await mount();
    const before = Calls.live.mock.calls.length;
    for (let i = 0; i < 10; i++) {
      await click(btn('Details for Sales'));
      await click(btn('Close details'));
    }
    expect(Calls.live.mock.calls.length).toBe(before);
    for (const [evt, set] of h.listeners) expect(set.size, evt).toBe(1);
  });
});

describe('Live Operations — LO-4 Agent floor', () => {
  it('density and hidden columns are saved; queues show first 2 + "+N"', async () => {
    await mount();
    await open('agents');
    expect(agentRows()[0].style.height).toBe('40px');
    const ben = agentRows().find(r => r.textContent.includes('Ben'));
    expect(ben.textContent).toContain('+1');
    await act(async () => {
      const sel = host.querySelector('select[aria-label="Row density"]');
      sel.value = 'compact'; sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(agentRows()[0].style.height).toBe('32px');
    const queuesBox = [...host.querySelectorAll('[aria-label="Agent floor columns"] label')].find(l => l.textContent === 'Queues').querySelector('input');
    await click(queuesBox);
    expect(headers()).not.toContain('Queues');
    await remount();
    expect(agentRows()[0].style.height).toBe('32px');
    expect(headers()).toEqual(['Agent', 'State · time', 'Phone', 'Current call', 'Actions']);
    // Call time is off by default (LO-6c) and can be switched on.
    const callTime = [...host.querySelectorAll('[aria-label="Agent floor columns"] label')].find(l => l.textContent === 'Call time').querySelector('input');
    await click(callTime);
    expect(headers()).toEqual(['Agent', 'State · time', 'Phone', 'Current call', 'Call time', 'Actions']);
  });

  it('Reset clears filters and sort but keeps row density and columns', async () => {
    localStorage.setItem('fscc.liveops.v1:11', JSON.stringify({ v: 1, view: { tab: 'agents', agents: { state: 'Idle', sort: 'agent', density: 'compact', hidden: ['queues'] } } }));
    await mount();
    expect(agentRows()).toHaveLength(2);
    await click(byText('Reset'));
    expect(agentRows()).toHaveLength(4);
    expect(host.querySelector('select[aria-label="Sort agents"]').value).toBe('duration');
    expect(agentRows()[0].style.height).toBe('32px');
    expect(headers()).not.toContain('Queues');
  });

  it('bad saved settings fall back to defaults', async () => {
    localStorage.setItem('fscc.liveops.v1:11', JSON.stringify({ v: 1, view: { tab: 'agents', agents: { density: 'huge', hidden: ['state', 'nope', 7] } } }));
    await mount();
    expect(agentRows()[0].style.height).toBe('40px');
    expect(headers()).not.toContain('State · time');
    expect(headers()).toContain('Queues');
  });

  it('500 agents: only visible rows are in the page, scrolling shows later rows, the count says 500', async () => {
    h.agents = Array.from({ length: 500 }, (_, i) => agent(`a${1000 + i}`, `Agent ${String(i).padStart(3, '0')}`, 'Idle', ['sales']));
    h.calls = [];
    await mount();
    await open('agents');
    await act(async () => {
      const sel = host.querySelector('select[aria-label="Sort agents"]');
      sel.value = 'agent'; sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(host.querySelector('#lo-tab-agents').textContent).toContain('500');
    expect(agentRows().length).toBeLessThanOrEqual(60);
    expect(agentRows()[0].textContent).toContain('Agent 000');
    const box = host.querySelector('table[aria-rowcount="502"]').parentElement;   // 500 + 1 group header + header row
    await act(async () => { box.scrollTop = 30 + 40 * 300; box.dispatchEvent(new Event('scroll')); });
    const shown = agentRows().map(r => Number(r.getAttribute('aria-rowindex')));
    expect(Math.min(...shown)).toBeGreaterThan(250);
    expect(agentRows().some(r => r.textContent.includes('Agent 300'))).toBe(true);
    expect(agentRows().length).toBeLessThanOrEqual(60);
  });

  it('new sorts: longest on break and longest idle first', async () => {
    h.agents = [
      agent('a1', 'Idle short', 'Idle', ['sales'], { state_since: iso(10_000) }),
      agent('a2', 'Break long', 'On Break', ['sales'], { state_since: iso(900_000) }),
      agent('a3', 'Idle long', 'Idle', ['sales'], { state_since: iso(500_000) }),
      agent('a4', 'Break short', 'On Break', ['sales'], { state_since: iso(20_000) }),
    ];
    await mount();
    await open('agents');
    const names = () => agentRows().map(r => r.querySelector('[data-agent-name]').textContent);
    const sort = (v) => act(async () => {
      const sel = host.querySelector('select[aria-label="Sort agents"]'); sel.value = v; sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    // Grouped by state the groups keep their order; these sorts are meant for one flat list.
    await act(async () => {
      const sel = host.querySelector('select[aria-label="Group agents"]'); sel.value = 'none'; sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await sort('break');
    expect(names().slice(0, 2)).toEqual(['Break long', 'Break short']);
    await sort('idle');
    expect(names().slice(0, 2)).toEqual(['Idle long', 'Idle short']);
  });
});


describe('Live Operations — LO-4 drawer permissions and edge cases (from QA)', () => {
  it('a call that ends right after opening shows "ended" (no hidden drawer)', async () => {
    await mount();
    await advance(1100);
    await open('waiting');
    await click(btn('Details of the call from 0501'));
    expect(drawer()).not.toBeNull();
    h.calls = h.calls.filter(c => c.call_uuid !== 'w1');
    await act(async () => { for (const f of h.listeners.get('channel:hangup')) f({}); });
    await advance(450);
    expect(drawer(), 'drawer vanished instead of saying ended').not.toBeNull();
    expect(drawer().textContent).toContain('This call ended');
  });

  it('agent role sees no Listen / End call / Set state in drawers', async () => {
    h.user = { id: 12, role: 'agent', permissions: [] };
    await mount();
    await open('agents');
    await click(btn('Details of Cat'));
    expect(byText('Listen', drawer())).toBeUndefined();
    expect(byText('End call…', drawer())).toBeUndefined();
    expect(drawer().querySelector('select')).toBeNull();
    await click(btn('Close details'));
    await open('live');
    await click(btn('Details of the call from 0599'));
    expect(byText('Listen', drawer())).toBeUndefined();
    expect(byText('End call…', drawer())).toBeUndefined();
  });

  it('supervisor without change_agent_state: Listen + End, no Set state', async () => {
    h.user = { id: 13, role: 'supervisor', permissions: [] };
    await mount();
    await open('agents');
    await click(btn('Details of Cat'));
    expect(byText('Listen', drawer())).toBeDefined();
    expect(byText('End call…', drawer())).toBeDefined();
    expect(drawer().querySelector('select')).toBeNull();
  });

  it('call drawer from Live calls: Listen and End call use the same API', async () => {
    await mount();
    await open('live');
    await click(btn('Details of the call from 0599'));
    await click(byText('Listen', drawer()));
    expect(Calls.monitorStart).toHaveBeenCalledWith('c-talk');
    await click(byText('End call…', drawer()));
    expect(Calls.forceHangup).toHaveBeenCalledWith('c-talk');
  });

  it('a queue row on Overview opens the drawer', async () => {
    h.stats = [Q('sales', { sla_pct_today: 10 }), Q('support')];
    await mount();
    const b = host.querySelector('[role="tabpanel"] button[aria-label^="Details for"]');
    expect(b).not.toBeNull();
    await click(b);
    expect(drawer().getAttribute('aria-label')).toBe('Queue details');
  });

  it('an agent who disappears: the drawer says so', async () => {
    await mount();
    await open('agents');
    await click(btn('Details of Dan'));
    await advance(1000);
    h.agents = h.agents.filter(a => a.agent_id !== 'a4');
    await advance(6000);
    expect(drawer().textContent).toContain('This agent is no longer listed since');
  });
});
