/**
 * UI Phase 0 PR-B "portal safety" — one regression test per row (B1–B6). Each failed on 67143008.
 * Fake API only ("ZZ TEST"-style data); no backend.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const T0 = new Date('2026-12-15T10:00:00.000Z').getTime();
const iso = (msAgo) => new Date(T0 - msAgo).toISOString();

const h = vi.hoisted(() => ({ agents: [], calls: [], agentList: [], users: [], listeners: new Map(), user: null }));

vi.mock('../../api/client.js', () => ({
  Calls: {
    live: vi.fn(async () => h.calls), prequeue: vi.fn(async () => []), forceHangup: vi.fn(async () => ({})),
    monitorCurrent: vi.fn(async () => ({ session: null })), monitorStart: vi.fn(), monitorMode: vi.fn(), monitorStop: vi.fn(),
  },
  Stats: {
    liveAgents: vi.fn(async () => ({ agents: h.agents, eslConnected: true })),
    queues: vi.fn(async () => []), callsTrend: vi.fn(async () => []),
  },
  Agents: {
    setStatus: vi.fn(async () => ({})), list: vi.fn(async () => h.agentList), remove: vi.fn(),
    update: vi.fn(), create: vi.fn(), setState: vi.fn(), setPin: vi.fn(),
  },
  Schedules: { queueStatus: vi.fn(async () => []) },
  Telephony: { config: vi.fn(async () => ({})) },
  Callbacks: { list: vi.fn(), cancel: vi.fn(), release: vi.fn() },
  Queues: { list: vi.fn(async () => []) },
  Users: {
    list: vi.fn(async () => h.users), create: vi.fn(async () => ({})), update: vi.fn(async () => ({})),
    resetPassword: vi.fn(async () => ({})), updatePermissions: vi.fn(async (id, permissions) => ({ ...h.users[0], permissions })),
    setMonitorExtension: vi.fn(async () => ({})), setQueues: vi.fn(async () => ({})), queues: vi.fn(async () => ({ queueIds: [] })),
    remove: vi.fn(async () => ({})),
  },
  Auth: { login: vi.fn() },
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
vi.mock('../../hooks/useAuth.js', () => ({ useAuth: () => ({ user: h.user }), setToken: vi.fn() }));
vi.mock('../../components/PhoneStatus.jsx', () => ({ default: () => null }));
vi.mock('react-router-dom', () => ({ useNavigate: () => () => {} }));

const { Calls, Agents, Callbacks, Users } = await import('../../api/client.js');
const { default: LiveOperations } = await import('../LiveOperations.jsx');
const { default: AgentsPage } = await import('../Agents.jsx');
const { default: LiveAgents } = await import('../LiveAgents.jsx');
const { default: CallbacksPage } = await import('../Callbacks.jsx');
const { default: UserManagement } = await import('../UserManagement.jsx');
const { default: Login } = await import('../Login.jsx');

let host; let root;
const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
const mount = async (C) => { root = createRoot(host); await act(async () => root.render(createElement(C))); await flush(); };
const click = (el) => act(async () => { el.click(); });
const byText = (t, r = document) => [...r.querySelectorAll('button')].find((b) => b.textContent.trim() === t);
const dialog = () => document.querySelector('[role="alertdialog"]');
const choose = (sel, value) => act(async () => { sel.value = value; sel.dispatchEvent(new Event('change', { bubbles: true })); });
const setInput = (el, v) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});
const keyEsc = (el) => act(async () => { el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });

const TALK = { call_uuid: 'c-talk', ani: '0599', queue_name: 'sales@default', agent_answer_time: iso(90_000) };
const liveAgent = (id, name, state, extra = {}) => ({ agent_id: id, full_name: name, avaya_extension: id.slice(1),
  operational_state: state, queues: [], state_since: iso(60_000), login_at: iso(600_000), current_call: null, ...extra });

beforeEach(() => {
  localStorage.clear(); h.listeners.clear();
  h.user = { id: 11, role: 'admin', permissions: [] };
  h.agents = [liveAgent('a1', 'Ann Lee', 'Idle'), liveAgent('a3', 'Cat Ray', 'On Call', { current_call: TALK })];
  h.calls = [{ ...TALK, agent_id: 'a3', disposition: 'answered', queue_enter_time: iso(100_000) }];
  h.agentList = [{ agent_id: 'a1', full_name: 'Ann Lee', avaya_extension: '1001', contact: 'user/1001', status: 'Available', pin_hash: null }];
  h.users = [{ id: 2, username: 'sam', role: 'supervisor', permissions: [], created_at: '2026-01-01T00:00:00Z' }];
  window.confirm = () => true;
  host = document.createElement('div'); document.body.appendChild(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.clearAllMocks(); localStorage.clear(); });

// ── B1 ───────────────────────────────────────────────────────────────────────
describe('B1 — Live Ops: an action error survives the next refresh', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(T0);
    localStorage.setItem('fscc.liveops.v1:11', JSON.stringify({ v: 1, view: { tab: 'agents' } }));
  });

  it('stays after a successful refresh, until dismissed; the next action clears it', async () => {
    Calls.monitorStart.mockRejectedValueOnce({ response: { data: { error: 'No phone for listening is set.' } } });
    await mount(LiveOperations);
    await click(host.querySelector('button[aria-label="Listen to the call of Cat Ray"]'));
    const msg = () => host.querySelector('[data-testid="action-error"]')?.textContent || '';
    expect(msg()).toContain('Could not start listening: No phone for listening is set.');
    // Polling refresh (6 s) and a socket-driven refresh both succeed: the message stays.
    await act(async () => { vi.advanceTimersByTime(6000); }); await flush();
    await act(async () => { h.listeners.get('agent:state')?.forEach((fn) => fn({})); vi.advanceTimersByTime(500); }); await flush();
    expect(msg()).toContain('Could not start listening');
    expect(host.querySelector('[role="alert"]')).toBeTruthy();
    await click(host.querySelector('button[aria-label="Dismiss this message"]'));
    expect(msg()).toBe('');
    // A new failure, then the next action starts → the old message goes.
    Calls.monitorStart.mockRejectedValueOnce(new Error('busy'));
    await click(host.querySelector('button[aria-label="Listen to the call of Cat Ray"]'));
    expect(msg()).toContain('busy');
    Calls.monitorStart.mockResolvedValueOnce({ session: { callUuid: 'c-talk', agentId: 'a3', extension: '2001', mode: 'listen' } });
    await click(host.querySelector('button[aria-label="Listen to the call of Cat Ray"]'));
    expect(msg()).toBe('');
  });
});

// ── B2 ───────────────────────────────────────────────────────────────────────
describe('B2 — agent state changes are confirmed first', () => {
  describe('Live Ops', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
      vi.setSystemTime(T0);
      localStorage.setItem('fscc.liveops.v1:11', JSON.stringify({ v: 1, view: { tab: 'agents' } }));
    });

    it('row: choosing a state asks; Cancel sends nothing and resets the select; Confirm sends it once', async () => {
      await mount(LiveOperations);
      const sel = host.querySelector('select[aria-label="Set state for Ann Lee"]');
      sel.focus();
      await choose(sel, 'Logged Out');
      expect(Agents.setStatus).not.toHaveBeenCalled();
      expect(dialog().textContent).toContain('Set Ann Lee to Logged out?');
      expect(dialog().textContent).toContain('Ann Lee stops receiving new calls.');
      expect(document.activeElement).toBe(byText('Cancel', dialog()));
      await click(byText('Cancel', dialog()));
      expect(dialog()).toBeNull();
      expect(Agents.setStatus).not.toHaveBeenCalled();
      expect(sel.value).toBe('');
      expect(document.activeElement).toBe(sel);
      await choose(sel, 'Logged Out');
      await click(byText('Set to Logged out', dialog()));
      expect(Agents.setStatus).toHaveBeenCalledTimes(1);
      expect(Agents.setStatus).toHaveBeenCalledWith('a1', 'Logged Out');
    });

    it('a refused change shows the server\'s words, not the raw HTTP error (switched-off agent, 409)', async () => {
      const err = Object.assign(new Error('Request failed with status code 409'),
        { response: { status: 409, data: { error: 'This agent is switched off. Switch the agent on in Edit Agent first.', code: 'agent_switched_off' } } });
      Agents.setStatus.mockRejectedValueOnce(err);
      await mount(LiveOperations);
      await choose(host.querySelector('select[aria-label="Set state for Ann Lee"]'), 'On Break');
      await click(byText('Set to On break', dialog()));
      await flush();
      const msg = host.querySelector('[data-testid="action-error"]')?.textContent || '';
      expect(msg).toContain('Status change failed: This agent is switched off. Switch the agent on in Edit Agent first.');
      expect(msg).not.toContain('status code 409');
    });

    it('drawer: Esc closes the dialog only (the drawer stays), and nothing is sent', async () => {
      await mount(LiveOperations);
      await click(host.querySelector('button[aria-label="Details of Ann Lee"]'));
      const d = host.querySelector('[data-testid="detail-drawer"]');
      await choose(d.querySelector('select[aria-label="Set state for Ann Lee"]'), 'On Break');
      expect(dialog().textContent).toContain('Set Ann Lee to On break?');
      expect(dialog().textContent).toContain('without a reason');
      await keyEsc(document.activeElement);
      expect(dialog()).toBeNull();
      expect(host.querySelector('[data-testid="detail-drawer"]')).toBeTruthy();
      expect(Agents.setStatus).not.toHaveBeenCalled();
    });

    it('drawer: with focus moved to the page body, Esc cancels the dialog and the drawer stays open', async () => {
      await mount(LiveOperations);
      await click(host.querySelector('button[aria-label="Details of Ann Lee"]'));
      const d = host.querySelector('[data-testid="detail-drawer"]');
      await choose(d.querySelector('select[aria-label="Set state for Ann Lee"]'), 'Logged Out');
      document.activeElement.blur();
      expect(document.activeElement).toBe(document.body);
      await keyEsc(document.body);
      expect(dialog()).toBeNull();
      expect(host.querySelector('[data-testid="detail-drawer"]')).toBeTruthy();
      expect(Agents.setStatus).not.toHaveBeenCalled();
    });
  });

  it('Agents page: Cancel keeps the old state; Confirm sends the same call once', async () => {
    await mount(AgentsPage);
    const sel = host.querySelector('tbody select');
    await choose(sel, 'On Break');
    expect(Agents.setStatus).not.toHaveBeenCalled();
    expect(dialog().textContent).toContain('Set Ann Lee to On break?');
    await click(byText('Cancel', dialog()));
    expect(sel.value).toBe('Available');
    expect(Agents.setStatus).not.toHaveBeenCalled();
    await choose(sel, 'On Break');
    await click(byText('Set to On break', dialog()));
    expect(Agents.setStatus).toHaveBeenCalledTimes(1);
    expect(Agents.setStatus).toHaveBeenCalledWith('a1', 'On Break');
  });

  it('Live Agents page: a refused change shows the server\'s words and the next refresh does not clear it', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    Agents.setStatus.mockRejectedValueOnce(Object.assign(new Error('Request failed with status code 409'),
      { response: { status: 409, data: { error: 'This agent is switched off. Switch the agent on in Edit Agent first.' } } }));
    await mount(LiveAgents);
    await choose(host.querySelector('tbody select'), 'Available');
    await click(byText('Set to Available', dialog()));
    await flush();
    const msg = () => host.querySelector('[data-testid="action-error"]')?.textContent || '';
    expect(msg()).toContain('Status change failed: This agent is switched off. Switch the agent on in Edit Agent first.');
    expect(msg()).not.toContain('status code 409');
    expect(host.querySelector('[data-testid="action-error"]').getAttribute('role')).toBe('alert');
    // The debounced refresh (400 ms) and the 6 s poll both succeed: the message stays.
    await act(async () => { vi.advanceTimersByTime(7000); }); await flush();
    expect(msg()).toContain('This agent is switched off');
    await click(host.querySelector('button[aria-label="Dismiss this message"]'));
    expect(msg()).toBe('');
    vi.useRealTimers();
  });

  it('Live Agents page: Cancel sends nothing; Confirm sends the same call once', async () => {
    await mount(LiveAgents);
    const sel = host.querySelector('tbody select');
    await choose(sel, 'Available');
    expect(Agents.setStatus).not.toHaveBeenCalled();
    expect(dialog().textContent).toContain('Set Cat Ray to Available?');
    await click(byText('Cancel', dialog()));
    expect(Agents.setStatus).not.toHaveBeenCalled();
    await choose(sel, 'Available');
    await click(byText('Set to Available', dialog()));
    expect(Agents.setStatus).toHaveBeenCalledTimes(1);
    expect(Agents.setStatus).toHaveBeenCalledWith('a3', 'Available');
  });
});

// ── B3 ───────────────────────────────────────────────────────────────────────
describe('B3 — Agents: a failed delete is shown', () => {
  it('shows the server reason and keeps the list', async () => {
    Agents.remove.mockRejectedValueOnce({ response: { data: { error: 'Agent is still in a queue' } } });
    await mount(AgentsPage);
    await click(host.querySelector('button[aria-label="Delete agent"]'));
    await flush();
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Could not remove a1: Agent is still in a queue');
    expect(host.querySelector('tbody').textContent).toContain('Ann Lee');
  });
});

// ── B4 ───────────────────────────────────────────────────────────────────────
describe('B4 — Callbacks: loading and empty states', () => {
  it('shows a loading state, then the empty-state text', async () => {
    let resolve;
    Callbacks.list.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    await mount(CallbacksPage);
    expect(host.querySelector('[data-testid="callbacks-loading"]')?.getAttribute('aria-busy')).toBe('true');
    await act(async () => resolve({ callbacks: [], open: 0, due: 0 })); await flush();
    expect(host.querySelector('[data-testid="callbacks-loading"]')).toBeNull();
    expect(host.textContent).toContain('No open callbacks');
    expect(host.textContent).toContain('Callbacks that agents schedule appear here.');
  });
});

// ── B5 ───────────────────────────────────────────────────────────────────────
describe('B5 — User management: each window is a form; Enter submits once', () => {
  beforeEach(() => { h.user = { id: 1, role: 'admin', permissions: [] }; });
  const submitTwice = (form) => act(async () => { form.requestSubmit(); form.requestSubmit(); });

  it('Add user', async () => {
    await mount(UserManagement);
    await click(byText('Add User', host));
    const [name, pw] = document.querySelectorAll('input[placeholder="john.smith"], input[type="password"]');
    await setInput(name, 'zz.test'); await setInput(pw, 'secret1234');
    expect(name.form).toBeTruthy();
    await submitTwice(name.form); await flush();
    expect(Users.create).toHaveBeenCalledTimes(1);
    expect(Users.create).toHaveBeenCalledWith({ username: 'zz.test', password: 'secret1234', role: 'supervisor' });
  });

  it('Edit user', async () => {
    await mount(UserManagement);
    await click(host.querySelector('button[title="Edit"]')); await flush();
    const name = [...document.querySelectorAll('input[type="text"]')].find((i) => i.value === 'sam');
    await setInput(name, 'samuel');
    expect(name.form).toBeTruthy();
    await submitTwice(name.form); await flush();
    expect(Users.update).toHaveBeenCalledTimes(1);
    expect(Users.update).toHaveBeenCalledWith(2, { username: 'samuel', role: 'supervisor' });
  });

  it('Reset password', async () => {
    await mount(UserManagement);
    await click(host.querySelector('button[title="Reset password"]'));
    const pw = document.querySelector('input[type="password"]');
    await setInput(pw, 'newpass123');
    expect(pw.form).toBeTruthy();
    await submitTwice(pw.form); await flush();
    expect(Users.resetPassword).toHaveBeenCalledTimes(1);
    expect(Users.resetPassword).toHaveBeenCalledWith(2, 'newpass123');
  });

  it('Permissions', async () => {
    await mount(UserManagement);
    await click(host.querySelector('button[title="Permissions"]'));
    const box = document.querySelector('input[type="checkbox"]');
    await click(box);
    expect(box.form).toBeTruthy();
    await submitTwice(box.form); await flush();
    expect(Users.updatePermissions).toHaveBeenCalledTimes(1);
    expect(Users.updatePermissions).toHaveBeenCalledWith(2, ['view_reports']);
  });
});

// ── B6 ───────────────────────────────────────────────────────────────────────
describe('B6 — Login: labelled fields, reachable show-password, announced error', () => {
  it('labels point at their inputs; the toggle is in the tab order; the error is an alert', async () => {
    await mount(Login);
    const label = (t) => [...host.querySelectorAll('label')].find((l) => l.textContent.trim() === t);
    expect(label('Username').control?.getAttribute('autocomplete')).toBe('username');
    expect(label('Password').control?.getAttribute('autocomplete')).toBe('current-password');
    const toggle = host.querySelector('button[aria-label="Show password"]');
    expect(toggle.tabIndex).toBe(0);
    await click(toggle);
    expect(label('Password').control.type).toBe('text');
    await act(async () => { host.querySelector('form').requestSubmit(); });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Please enter your username and password.');
  });
});
