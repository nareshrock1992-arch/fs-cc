/**
 * UI Phase 1C — Live Ops "End stuck call…" asks inside the page (ConfirmDialog) with the same words.
 * Setup copied from liveOpsDrawer.test.jsx (the LO-4 suite stays as it was apart from two lines).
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
  Agents: { setStatus: vi.fn(async () => ({})) },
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
  window.confirm = () => { throw new Error('window.confirm is no longer used (UI 1C)'); };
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

const box = () => host.querySelector('[data-testid="confirm-dialog"]');
const esc = () => act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });

describe('UI 1C — End stuck call asks inside the page', () => {
  it('same words; Cancel and Esc send nothing and keep the drawer open; "End call" sends it once', async () => {
    await mount();
    await open('agents');
    await click(btn('Details of Cat'));
    const end = byText('End stuck call…', drawer());
    end.focus();
    await click(end);
    expect(box().querySelector('h2').textContent).toBe('End 0599 for Cat now?');
    expect(box().querySelector('p').textContent).toBe('Use this only when the call is stuck. Everyone on the call is disconnected.');
    expect(document.activeElement).toBe(byText('Cancel', box()));
    await click(byText('Cancel', box()));
    expect(box()).toBeNull();
    expect(drawer()).not.toBeNull();
    expect(document.activeElement).toBe(byText('End stuck call…', drawer()));
    await click(byText('End stuck call…', drawer()));
    await esc();
    expect(box()).toBeNull();
    expect(drawer()).not.toBeNull();
    expect(Calls.forceHangup).not.toHaveBeenCalled();
    await click(byText('End stuck call…', drawer()));
    await click(byText('End call', box()));
    await flush();
    expect(Calls.forceHangup).toHaveBeenCalledTimes(1);
    expect(Calls.forceHangup).toHaveBeenCalledWith('c-talk');
  });

  it('End call is a danger button; Confirm cannot send twice', async () => {
    await mount();
    await open('agents');
    await click(btn('Details of Cat'));
    await click(byText('End stuck call…', drawer()));
    const ok = byText('End call', box());
    expect(ok.className).toContain('btn-danger');
    await act(async () => { ok.click(); ok.click(); });
    await flush();
    expect(Calls.forceHangup).toHaveBeenCalledTimes(1);
  });
});
