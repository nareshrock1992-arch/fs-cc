/**
 * LO-6b/6c/6d/6f — Live Operations workspace: agent floor (groups, attention, row menu, ↑/↓),
 * details beside the list on wide windows (divider), supervisor call card, Today + Recent activity.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const T0 = new Date('2026-12-15T10:00:00.000Z').getTime();
const iso = (msAgo) => new Date(T0 - msAgo).toISOString();

const h = vi.hoisted(() => ({ agents: [], calls: [], stats: [], listeners: new Map(), user: null, wide: false }));

vi.mock('../../api/client.js', () => ({
  Calls: {
    live: vi.fn(async () => h.calls), prequeue: vi.fn(async () => []), forceHangup: vi.fn(async () => ({})),
    monitorCurrent: vi.fn(async () => ({ session: null })),
    monitorStart: vi.fn(async (uuid) => ({ session: { callUuid: uuid, agentId: 'a3', extension: '2001', mode: 'listen' } })),
    monitorMode: vi.fn(async (uuid, mode) => ({ session: { callUuid: uuid, agentId: 'a3', extension: '2001', mode } })),
    monitorStop: vi.fn(async () => ({})),
  },
  Stats: {
    liveAgents: vi.fn(async () => ({ agents: h.agents, eslConnected: true, server_time: new Date(Date.now()).toISOString() })),
    queues: vi.fn(async () => h.stats),
    callsTrend: vi.fn(async () => []),
  },
  Agents: { setStatus: vi.fn(async () => ({})), history: vi.fn(async () => []) },
  Reports: { agentActivityDetail: vi.fn() },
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

const { Calls, Agents, Reports } = await import('../../api/client.js');
const { default: LiveOperations } = await import('../LiveOperations.jsx');
const { sanitizePrefs, PANEL_W } = await import('../liveops/useWorkspacePrefs.js');
const { attentionOf } = await import('../liveops/attention.js');
const { activityLabel } = await import('../liveops/AgentInsights.jsx');

let host; let root;
const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
const mount = async () => { root = createRoot(host); await act(async () => root.render(createElement(LiveOperations))); await flush(); };
const advance = async (ms) => { await act(async () => { vi.advanceTimersByTime(ms); }); await flush(); };
const open = (id) => act(async () => { host.querySelector(`#lo-tab-${id}`).click(); });
const click = async (el) => { await act(async () => { el.click(); }); await flush(); };
const key = (el, k) => act(async () => { el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })); });
const btn = (label, r = host) => r.querySelector(`button[aria-label="${label}"]`);
const byText = (text, r = host) => [...r.querySelectorAll('button')].find(b => b.textContent.trim() === text);
const panel = () => host.querySelector('[data-testid="detail-drawer"]');
const agentRows = () => [...host.querySelectorAll('tr[data-agent-row]')];
const names = () => agentRows().map(r => r.querySelector('[data-agent-name]').textContent);
const groups = () => [...host.querySelectorAll('tr[data-group-row] button')].map(b => b.textContent);
const groupBtn = (text) => [...host.querySelectorAll('tr[data-group-row] button')].find(b => b.textContent === text);
const select = (label, value) => act(async () => {
  const s = host.querySelector(`select[aria-label="${label}"]`); s.value = value; s.dispatchEvent(new Event('change', { bubbles: true }));
});
const saved = () => JSON.parse(localStorage.getItem('fscc.liveops.v1:11') || 'null');

const Q = (name) => ({ queue_name: `${name}@default`, display_name: name[0].toUpperCase() + name.slice(1), sla_seconds: 30,
  offered_today: 12, answered_today: 10, abandoned_today: 2, sla_pct_today: 75, avg_wait_today: 14 });
const agent = (id, name, state, queues, extra = {}) => ({ agent_id: id, full_name: name, avaya_extension: id.slice(1),
  operational_state: state, queues: queues.map(q => ({ queue: `${q}@default`, display_name: q[0].toUpperCase() + q.slice(1) })),
  state_since: iso(60_000), login_at: iso(600_000), current_call: null, phone_status: null, ...extra });
const TALK = { call_uuid: 'c-talk', ani: '0599', caller_name: 'Zoe', queue_name: 'sales@default',
  agent_answer_time: iso(90_000), queue_enter_time: iso(120_000) };
const TODAY = { call_metrics: { calls_answered: 31, avg_talk_seconds: 252, total_talk_seconds: 7800 }, state_durations: { break_seconds: 2520 } };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(T0);
  localStorage.clear(); h.listeners.clear(); h.wide = false;
  window.matchMedia = vi.fn((q) => ({ matches: h.wide && q.includes('1280'), addEventListener() {}, removeEventListener() {} }));
  h.user = { id: 11, role: 'admin', permissions: [] };
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  Reports.agentActivityDetail.mockImplementation(async () => TODAY);
  Agents.history.mockImplementation(async () => []);
  h.stats = [Q('sales'), Q('support')];
  h.agents = [
    agent('a1', 'Ann', 'Idle', ['sales']),
    agent('a2', 'Ben', 'On Break', ['sales', 'support'], { break_name: 'Lunch', state_since: iso(31 * 60_000) }),
    agent('a3', 'Cat', 'On Call', ['sales'], { current_call: TALK, state_since: iso(90_000) }),
    agent('a4', 'Dan', 'Idle', ['support'], { state_since: iso(300_000) }),
    agent('a5', 'Eve', 'Offline', ['support'], { login_at: null }),
  ];
  h.calls = [
    { call_uuid: 'w1', ani: '0501', queue_name: 'sales@default', agent_id: null, disposition: 'waiting', queue_enter_time: iso(45_000) },
    { ...TALK, agent_id: 'a3', disposition: 'answered' },
  ];
  host = document.createElement('div'); document.body.appendChild(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks(); delete window.matchMedia; });

describe('LO-6c agent floor', () => {
  it('is the second tab; rows are grouped by state, longest first; Offline starts collapsed', async () => {
    await mount();
    expect([...host.querySelectorAll('[role="tab"]')].map(t => t.firstChild.textContent))
      .toEqual(['Overview', 'Agent floor', 'Waiting & ringing', 'Live calls', 'Queues', 'IVR']);
    await open('agents');
    expect(groups()).toEqual(['On call1', 'Available2', 'On break1', 'Offline1']);
    expect(names()).toEqual(['Cat', 'Dan', 'Ann', 'Ben']);          // Dan idle 5 min before Ann 1 min; Eve hidden
    expect(host.querySelector('[data-testid="floor-foot"]').textContent).toContain('5 agents · 4 shown (Offline collapsed)');
    expect(groupBtn('Offline1').getAttribute('aria-expanded')).toBe('false');
    await click(groupBtn('Offline1'));
    expect(names()).toContain('Eve');
    expect(groupBtn('Offline1').getAttribute('aria-expanded')).toBe('true');
  });

  it('group by queue lists an agent under each of its queues; None gives one flat list', async () => {
    await mount();
    await open('agents');
    await select('Group agents', 'queue');
    expect(groups()).toEqual(['Sales3', 'Support3']);
    expect(names().filter(n => n === 'Ben')).toHaveLength(2);
    await select('Group agents', 'none');
    expect(groups()).toEqual([]);
    expect(names()).toHaveLength(5);
    expect(saved().view.agents.group).toBe('none');
  });

  it('attention: long call, long break, not answering and phone offline are marked; the chip filters; thresholds are per user', async () => {
    h.agents[2].current_call = { ...TALK, agent_answer_time: iso(11 * 60_000) };
    h.agents.push(agent('a6', 'Fay', 'Ringing', ['sales'], { state_since: iso(29_000) }));
    h.agents.push(agent('a7', 'Gus', 'Idle', ['sales'], { phone_status: 'offline' }));
    await mount();
    await open('agents');
    const row = (n) => agentRows().find(r => r.textContent.includes(n));
    expect(row('Cat').textContent).toContain('long call');
    expect(row('Ben').textContent).toContain('long break');
    expect(row('Gus').textContent).toContain('phone offline');
    expect(row('Fay').textContent).not.toContain('not answering');
    await advance(1000);                                              // 30 s ringing
    expect(row('Fay').textContent).toContain('not answering');
    const chip = byText('Needs attention 4');
    expect(chip).toBeDefined();
    await click(chip);
    expect(names().sort()).toEqual(['Ben', 'Cat', 'Fay', 'Gus']);
    // Long call off (0 minutes): Cat is no longer marked.
    await act(async () => {
      const inp = host.querySelector('input[aria-label="Long call after (minutes)"]');
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      set.call(inp, ''); inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(saved().attention ?? { call: 10, brk: 30 }).toEqual({ call: 10, brk: 30 });   // an empty box changes nothing
    expect(host.querySelector('input[aria-label="Long call after (minutes)"]').value).toBe('10');
    await act(async () => {
      const inp = host.querySelector('input[aria-label="Long call after (minutes)"]');
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      set.call(inp, '0'); inp.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(names()).toContain('Cat');                                  // not saved while typing
    await key(host.querySelector('input[aria-label="Long call after (minutes)"]'), 'Enter');
    expect(names()).not.toContain('Cat');
    expect(saved().attention).toEqual({ call: 0, brk: 30 });
  });

  it('attentionOf: the rules', () => {
    const now = T0; const t = { call: 10, brk: 30 };
    const a = (state, secs, extra = {}) => ({ operational_state: state, _stateAt: now - secs * 1000, ...extra });
    expect(attentionOf(a('Ringing', 29), now, t)).toBeNull();
    expect(attentionOf(a('Ringing', 30), now, t)).toBe('ring');
    expect(attentionOf(a('On Call', 599), now, t)).toBeNull();
    expect(attentionOf(a('On Call', 30, { _callAt: now - 600_000 }), now, t)).toBe('call');
    expect(attentionOf(a('On Break', 1800), now, t)).toBe('break');
    expect(attentionOf(a('On Break', 1800), now, { call: 10, brk: 0 })).toBeNull();
    expect(attentionOf(a('Idle', 5, { phone_status: 'offline' }), now, t)).toBe('phone');
    expect(attentionOf(a('Offline', 5, { phone_status: 'offline' }), now, t)).toBeNull();
  });

  it('row ⋯ menu: Open details, Esc closes it and keeps focus on the button; state changes are confirmed first', async () => {
    await mount();
    await open('agents');
    const more = btn('More actions for Ann');
    await click(more);
    const menu = host.querySelector('[role="menu"]');
    // Ann is available: the menu does not offer her current state.
    expect([...menu.querySelectorAll('[role="menuitem"]')].map(b => b.textContent)).toEqual(['Open details', 'Set to On Break', 'Log out']);
    expect(document.activeElement.textContent).toBe('Open details');
    await key(document.activeElement, 'ArrowDown');
    expect(document.activeElement.textContent).toBe('Set to On Break');
    await key(document.activeElement, 'Escape');
    expect(host.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(more);
    expect(panel()).toBeNull();
    await click(more);
    await click(byText('Open details', host.querySelector('[role="menu"]')));
    expect(panel().querySelector('h2').textContent).toBe('Ann');
  });

  it('a role without set-state rights gets Open details only in the ⋯ menu', async () => {
    h.user = { id: 12, role: 'supervisor', permissions: [] };
    await mount();
    await open('agents');
    await click(btn('More actions for Ann'));
    expect([...host.querySelectorAll('[role="menuitem"]')].map(b => b.textContent)).toEqual(['Open details']);
  });
});

describe('LO-6b details beside the list', () => {
  it('wide window: the panel is inline, the list stays, the divider resizes (keyboard) and the width is saved', async () => {
    h.wide = true;
    await mount();
    await open('agents');
    await click(btn('Details of Ann'));
    expect(panel().hasAttribute('data-inline')).toBe(true);
    expect(panel().style.width).toBe('400px');
    expect(host.querySelector('section[aria-label="Agent floor"]')).not.toBeNull();
    const sep = host.querySelector('[role="separator"][aria-label="Resize details panel"]');
    await key(sep, 'ArrowLeft');
    expect(panel().style.width).toBe('416px');
    expect(saved().panelW).toBe(416);
    await key(sep, 'End');
    expect(panel().style.width).toBe(`${PANEL_W.max}px`);
    await key(sep, 'Home');
    expect(panel().style.width).toBe(`${PANEL_W.min}px`);
    expect(sep.getAttribute('aria-valuenow')).toBe(String(PANEL_W.min));
  });

  it('wide window: the panel stays open when another tab is chosen', async () => {
    h.wide = true;
    await mount();
    await open('agents');
    await click(btn('Details of Cat'));
    await open('waiting');
    expect(panel().querySelector('h2').textContent).toBe('Cat');
  });

  it('smaller window: the overlay drawer as before', async () => {
    await mount();
    await open('agents');
    await click(btn('Details of Ann'));
    expect(panel().hasAttribute('data-inline')).toBe(false);
    expect(panel().className).toContain('fixed');
    expect(host.querySelector('[role="separator"]')).toBeNull();
  });

  it('↑/↓ on the list move the selection; the panel follows and focus stays in the list; Esc closes', async () => {
    h.wide = true;
    await mount();
    await open('agents');
    const cat = btn('Details of Cat');
    await click(cat);
    cat.focus();
    await key(cat, 'ArrowDown');
    expect(panel().querySelector('h2').textContent).toBe('Dan');
    expect(document.activeElement).toBe(btn('Details of Dan'));
    expect(btn('Details of Dan').getAttribute('aria-current')).toBe('true');
    await key(document.activeElement, 'ArrowUp');
    expect(panel().querySelector('h2').textContent).toBe('Cat');
    await key(document.activeElement, 'ArrowDown');
    expect(panel().querySelector('h2').textContent).toBe('Dan');
    await act(async () => { document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(btn('Details of Dan'));      // focus stays on the row last selected
  });

  it('grouped by queue, the footer counts agents, not rows', async () => {
    await mount();
    await open('agents');
    await select('Group agents', 'queue');
    expect(host.querySelector('[data-testid="floor-foot"]').textContent).toContain('5 agents · 5 shown');
  });

  it('the Display menu closes on Esc and on a click elsewhere', async () => {
    await mount();
    await open('agents');
    const d = host.querySelector('summary[aria-label="Display options"]').parentElement;
    await act(async () => { d.open = true; d.dispatchEvent(new Event('toggle')); });
    await key(host.querySelector('select[aria-label="Row density"]'), 'Escape');
    expect(d.open).toBe(false);
    expect(document.activeElement).toBe(d.querySelector('summary'));
    await act(async () => { d.open = true; d.dispatchEvent(new Event('toggle')); });
    await act(async () => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })); });
    expect(d.open).toBe(false);
  });

  it('bad saved panel width / thresholds fall back', () => {
    const p = sanitizePrefs({ v: 1, panelW: 9999, attention: { call: -1, brk: 'x' } });
    expect(p.panelW).toBe(PANEL_W.max);
    expect(p.attention).toEqual({ call: 10, brk: 30 });
    expect(sanitizePrefs({ v: 1 }).panelW).toBe(PANEL_W.def);
  });
});

describe('LO-6d supervisor call card', () => {
  it('Whisper and Barge wait for Listen; then mode, Stop and End call use the same API; the bar is not repeated', async () => {
    h.wide = true;
    await mount();
    await open('agents');
    await click(btn('Details of Cat'));
    const card = () => panel().querySelector('[data-testid="call-card"]');
    expect(card().textContent).toContain('Zoe');
    expect(card().textContent).toContain('0:30');                    // waited (enter → answer)
    expect(byText('Whisper', card()).disabled).toBe(true);
    expect(byText('Whisper', card()).title).toBe('Start Listen first');
    await click(byText('Listen', card()));
    expect(Calls.monitorStart).toHaveBeenCalledWith('c-talk');
    expect(card().textContent).toContain('Your phone (ext 2001) rings');
    expect(host.querySelector('section[aria-label="Call monitoring"]')).toBeNull();   // no second bar
    expect(byText('Listen', card()).getAttribute('aria-pressed')).toBe('true');
    await click(byText('Barge', card()));
    expect(Calls.monitorMode).toHaveBeenCalledWith('c-talk', 'barge');
    await click(byText('Stop', card()));
    expect(Calls.monitorStop).toHaveBeenCalledWith('c-talk');
    await click(byText('End call…', card()));
    expect(window.confirm).toHaveBeenCalled();
    expect(Calls.forceHangup).toHaveBeenCalledWith('c-talk');
  });

  it('while monitoring, closing the panel brings the monitoring bar back', async () => {
    h.wide = true;
    await mount();
    await open('agents');
    await click(btn('Details of Cat'));
    await click(byText('Listen', panel()));
    expect(host.querySelector('section[aria-label="Call monitoring"]')).toBeNull();
    await click(btn('Close details'));
    expect(host.querySelector('section[aria-label="Call monitoring"]').textContent).toContain('Monitoring Cat');
  });

  it('agent role: the call is shown without controls', async () => {
    h.user = { id: 12, role: 'agent', permissions: [] };
    await mount();
    await open('agents');
    await click(btn('Details of Cat'));
    expect(panel().querySelector('[data-testid="call-card"]').textContent).toContain('Zoe');
    expect(byText('Listen', panel())).toBeUndefined();
    expect(byText('End call…', panel())).toBeUndefined();
  });
});

describe('LO-6f Today and Recent activity', () => {
  it('Today comes from the agent activity report on open and every 60 s', async () => {
    await mount();
    await open('agents');
    await click(btn('Details of Ann'));
    await advance(300);
    expect(Reports.agentActivityDetail).toHaveBeenCalledWith('a1');
    const t = panel().querySelector('[data-testid="agent-today"]').textContent;
    expect(t).toContain('Answered31');
    expect(t).toContain('Avg talk4:12');
    expect(t).toContain('Talk time2:10:00');
    expect(t).toContain('Break42:00');
    const n = Reports.agentActivityDetail.mock.calls.length;
    await advance(60_000);
    expect(Reports.agentActivityDetail.mock.calls.length).toBe(n + 1);
    await click(btn('Close details'));
    await advance(120_000);
    expect(Reports.agentActivityDetail.mock.calls.length).toBe(n + 1);   // stops when the panel closes
  });

  it('without view_reports there is no Today and no report request', async () => {
    h.user = { id: 13, role: 'supervisor', permissions: ['change_agent_state'] };
    await mount();
    await open('agents');
    await click(btn('Details of Ann'));
    await advance(300);
    expect(panel().textContent).not.toContain('Today');
    expect(Reports.agentActivityDetail).not.toHaveBeenCalled();
  });

  it('a failed report says so; nothing is estimated', async () => {
    Reports.agentActivityDetail.mockRejectedValue(new Error('403'));
    await mount();
    await open('agents');
    await click(btn('Details of Ann'));
    await advance(300);
    expect(panel().textContent).toContain("Today's figures are not available right now.");
    expect(panel().querySelector('[data-testid="agent-today"]')).toBeNull();
  });

  it('Recent activity: last 6 changes in words, fetched on open and again only when the state changes', async () => {
    Agents.history.mockResolvedValue([
      { id: 9, status: null, state: 'In a queue call', reason: 'fs_event', changed_at: iso(90_000) },
      { id: 8, status: 'On Break', state: null, reason: 'manual', changed_at: iso(400_000) },
      ...Array.from({ length: 6 }, (_, i) => ({ id: i, status: 'Available', state: null, reason: 'agent_self', changed_at: iso(500_000 + i * 1000) })),
    ]);
    await mount();
    await open('agents');
    await click(btn('Details of Cat'));
    await advance(300);
    const items = [...panel().querySelectorAll('[data-testid="agent-activity"] li')];
    expect(items).toHaveLength(6);
    expect(items[0].textContent).toContain('On call');
    expect(items[0].textContent).toContain('1:30');                 // still going (shown 0.3 s after opening)
    expect(items[1].textContent).toContain('On break · set by a supervisor');
    expect(items[1].textContent).toContain('5:10');                 // until the next change
    const n = Agents.history.mock.calls.length;
    await advance(6000);                                            // a poll, same state
    expect(Agents.history.mock.calls.length).toBe(n);
    h.agents = h.agents.map(a => (a.agent_id === 'a3' ? { ...a, operational_state: 'Idle', current_call: null, state_since: iso(0) } : a));
    await advance(6000);
    await advance(300);
    expect(Agents.history.mock.calls.length).toBe(n + 1);
  });

  it('activityLabel', () => {
    expect(activityLabel({ status: 'On Break', reason: 'phone_offline' })).toBe('On break · phone offline');
    expect(activityLabel({ state: 'Receiving' })).toBe('Ringing');
    expect(activityLabel({ status: 'Logged Out', reason: 'agent_self' })).toBe('Logged out');
  });

  it('Queues in the agent panel show each queue’s live waiting count', async () => {
    await mount();
    await open('agents');
    await click(btn('Details of Ben'));
    const txt = panel().textContent;
    expect(txt).toContain('Queues (2)');
    expect(txt).toContain('1 waiting · longest 0:45');
    expect(txt).toContain('none waiting');
  });
});

describe('LO-6 monitoring controls stay reachable (QA finding)', () => {
  it('a monitored RINGING call opened from Waiting & ringing keeps the monitoring bar', async () => {
    h.wide = true;
    h.agents = [agent('a3', 'Cat', 'Ringing', ['sales'], { current_call: { call_uuid: 'c-ring', ani: '0777', queue_name: 'sales@default' }, state_since: iso(5_000) })];
    h.calls = [];
    Calls.monitorCurrent.mockResolvedValue({ session: { callUuid: 'c-ring', agentId: 'a3', extension: '2001', mode: 'listen' } });
    await mount();
    await open('waiting');
    await click(btn('Details of the call from 0777'));
    expect(panel()).toBeTruthy();
    expect(byText('Stop', panel())).toBeUndefined();
    expect(host.querySelector('section[aria-label="Call monitoring"]')).not.toBeNull();
  });

  it('a monitored connected call whose agent row has not caught up keeps the monitoring bar', async () => {
    h.wide = true;
    h.agents = h.agents.map(a => (a.agent_id === 'a3' ? { ...a, current_call: null } : a));
    Calls.monitorCurrent.mockResolvedValue({ session: { callUuid: 'c-talk', agentId: 'a3', extension: '2001', mode: 'whisper' } });
    await mount();
    await open('live');
    await click(host.querySelector('button[aria-label^="Details of the call from"]'));
    expect(byText('Stop', panel())).toBeUndefined();
    expect(host.querySelector('section[aria-label="Call monitoring"]')).not.toBeNull();
  });

  it('the same call with the card on screen hides the bar (Stop is in the card)', async () => {
    h.wide = true;
    Calls.monitorCurrent.mockResolvedValue({ session: { callUuid: 'c-talk', agentId: 'a3', extension: '2001', mode: 'whisper' } });
    await mount();
    await open('live');
    await click(host.querySelector('button[aria-label^="Details of the call from"]'));
    expect(byText('Stop', panel())).toBeDefined();
    expect(host.querySelector('section[aria-label="Call monitoring"]')).toBeNull();
  });
});

describe('LO-6 real-time budget', () => {
  it('browsing with ↓ asks for the details of the agent the user stops on only', async () => {
    h.wide = true;
    await mount();
    await open('agents');
    const cat = btn('Details of Cat');
    await click(cat);
    cat.focus();
    await key(cat, 'ArrowDown');
    await key(document.activeElement, 'ArrowDown');
    await advance(300);
    expect(Reports.agentActivityDetail.mock.calls.map(c => c[0])).toEqual(['a1']);
    expect(Agents.history.mock.calls.map(c => c[0])).toEqual(['a1']);
  });

  it('opening details adds no live request and no socket listener', async () => {
    h.wide = true;
    await mount();
    await open('agents');
    const before = Calls.live.mock.calls.length;
    for (const n of ['Ann', 'Cat', 'Dan']) await click(btn(`Details of ${n}`));
    expect(Calls.live.mock.calls.length).toBe(before);
    for (const [evt, set] of h.listeners) expect(set.size, evt).toBe(1);
  });
});
