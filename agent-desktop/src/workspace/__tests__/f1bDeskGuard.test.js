/**
 * F-1b — Agent Desktop: no sign-out during a call (D2) and the isolated live events (P1).
 *   • Sign out (header + status menu) disabled while a call rings or is live, on the browser
 *     phone (ringing, talking, hold, consult, conference) or a desk phone (server call state);
 *   • a leave-page warning only during a call;
 *   • the server's 409 call_in_progress keeps the phone and the call up;
 *   • queue:changed (not call:enqueued) refreshes the queue cards; colleagues use colleague:status.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { LayoutDashboard, ListOrdered } from 'lucide-react';

const apiMock = vi.hoisted(() => ({
  callHistory: vi.fn(async () => ({ data: [] })), callerHistory: vi.fn(async () => ({ calls_30d: 0, calls: [] })),
  breakHistory: vi.fn(async () => ({ data: [] })), setStatus: vi.fn(async () => ({})),
  wrapups: vi.fn(async () => ({ calls: [] })), saveWrapup: vi.fn(), readyNow: vi.fn(),
  queues: vi.fn(async () => []), calls: vi.fn(async () => []), performance: vi.fn(async () => null),
  eslStatus: vi.fn(async () => ({ connected: true })), me: vi.fn(async () => ({ status: 'Available' })),
  breakCodes: vi.fn(async () => []), callDetail: vi.fn(async () => ({})), colleagues: vi.fn(async () => ({ colleagues: [] })),
  callbacks: vi.fn(async () => ({ callbacks: [] })), newEvaluationCount: vi.fn(async () => ({ count: 0 })),
}));
const sock = vi.hoisted(() => ({ handlers: {}, connected: false }));
vi.mock('../../api/client.js', () => ({ api: apiMock, notifyPageReload: vi.fn(), apiBase: () => '/api' }));
vi.mock('../../api/socket.js', () => ({
  socket: {
    get connected() { return sock.connected; },
    on: vi.fn((ev, fn) => { (sock.handlers[ev] ||= new Set()).add(fn); }),
    off: vi.fn((ev, fn) => { sock.handlers[ev]?.delete(fn); }),
    emit: vi.fn(),
  },
  authenticateAgent: vi.fn(),
}));
const softphone = vi.hoisted(() => ({ stopSoftphoneIfIdle: vi.fn(async () => 'stopped'), stopSoftphoneIfActive: vi.fn(async () => {}) }));
vi.mock('../../features/softphone/index.js', () => softphone);

const { default: Desk, SIGN_OUT_BLOCKED } = await import('../Desk.jsx');
const { default: Dashboard } = await import('../../pages/Dashboard.jsx');

let host; let root;
const render = (el) => act(() => root.render(el));
const NAV = [{ key: 'dashboard', label: 'Workspace', Icon: LayoutDashboard }, { key: 'queues', label: 'Queues', Icon: ListOrdered }];
const THEME = { isDark: false, toggle: () => {} };
const signOut = () => host.querySelector('button[aria-label^="Sign out of Agent Desktop"]');
const fire = (ev, payload) => act(() => { for (const fn of sock.handlers[ev] || []) fn(payload); });
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

function makePhone(state = {}) {
  const p = {};
  for (const m of ['answer', 'reject', 'hangup', 'toggleMute', 'toggleHold', 'sendDtmf', 'refreshDevices', 'clearError', 'login', 'dial',
    'transfer', 'startConsult', 'cancelConsult', 'swapCalls', 'completeConsult', 'mergeConference']) p[m] = vi.fn();
  p.logout = vi.fn(async () => {});
  return {
    ...p, configError: null, eligibility: { eligible: true, extension: '1000' },
    indicator: { level: 'ok', label: 'Phone ready' },
    state: { account: { extension: '1000' }, connection: 'connected', registration: 'registered', devices: { inputs: [], outputs: [], selectedInput: '', selectedOutput: '', sinkSupported: false }, ...state },
  };
}
const ringing = { id: 's1', direction: 'inbound', remoteIdentity: '1000 <1000>', status: 'ringing-in', muted: false, held: false };
const talking = { ...ringing, status: 'active', answeredAt: Date.now() };
const held = { ...talking, held: true };
const consult = { id: 'c1', target: '1002', status: 'active', held: false, completing: false, answeredAt: Date.now() };

function desk(phone, { callState = null, onLogout = vi.fn() } = {}) {
  return createElement(Desk, {
    phone, theme: THEME, nav: NAV,
    data: {
      agent: { agent_id: 'alice', full_name: 'Alice', status: 'Available', contact: 'user/1000@pbx', webrtc_allowed: Boolean(phone) },
      agentStatus: 'Available', view: 'dashboard', queues: [], perf: null, perfLoading: false, callState,
      apiOk: true, socketUp: true, eslConn: true, breakCodes: [], currentBreakCfg: null, toast: null,
      recentCalls: [], recentLoading: false, dialRequest: null, webrtcAllowed: Boolean(phone), serverPhone: phone ? 'online' : 'none',
    },
    actions: { setView: vi.fn(), setToast: vi.fn(), setDialRequest: vi.fn(), onLogout, onStatusChange: vi.fn(), onReturnFromBreak: vi.fn(), onPhoneDisabled: vi.fn(), onSessionEndedIdle: vi.fn() },
  });
}
const leaveWarns = () => {
  const e = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(e);
  return e.defaultPrevented;
};

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  for (const k of Object.keys(sock.handlers)) delete sock.handlers[k];
  vi.clearAllMocks();
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('Desk — Sign out during a call (D2)', () => {
  it.each([
    ['browser phone ringing', makePhone({ call: ringing }), null],
    ['browser phone talking', makePhone({ call: talking }), null],
    ['on hold', makePhone({ call: held }), null],
    ['consult', makePhone({ call: held, consult }), null],
    ['conference', makePhone({ conference: { id: 'conf' } }), null],
    ['desk phone ringing (server state)', null, { phase: 'ringing', callUuid: 'u1' }],
    ['desk phone talking (server state)', null, { phase: 'talking', callUuid: 'u1' }],
  ])('%s → Sign out disabled with the reason, leave-page warning on', (_n, phone, callState) => {
    const onLogout = vi.fn();
    render(desk(phone, { callState, onLogout }));
    expect(signOut().getAttribute('aria-disabled')).toBe('true');
    expect(signOut().getAttribute('aria-label')).toContain(SIGN_OUT_BLOCKED);
    act(() => signOut().click());
    expect(onLogout).not.toHaveBeenCalled();
    expect(leaveWarns()).toBe(true);
  });

  it('no call → Sign out enabled, no leave-page warning; after the call it is enabled again', () => {
    const onLogout = vi.fn();
    render(desk(makePhone({ call: talking }), { onLogout }));
    expect(signOut().getAttribute('aria-disabled')).toBe('true');
    render(desk(makePhone({ call: { ...talking, status: 'ended' } }), { onLogout }));
    expect(signOut().getAttribute('aria-disabled')).toBeNull();
    expect(leaveWarns()).toBe(false);
    act(() => signOut().click());
    expect(onLogout).toHaveBeenCalled();
  });
});

describe('Dashboard — the server has the last word; live events', () => {
  const auth = (patch = {}) => ({
    agent: { agent_id: 'alice', full_name: 'Alice', status: 'Available', webrtc_allowed: false },
    logout: vi.fn(), updateAgent: vi.fn(), sessionEnded: false, finishEndedSession: vi.fn(), ...patch,
  });

  it('409 call_in_progress: the phone is not stopped, the agent stays signed in, the reason is shown', async () => {
    const err = Object.assign(new Error('Finish the call first. You can sign out when the call has ended.'), { status: 409, code: 'call_in_progress' });
    apiMock.setStatus.mockRejectedValueOnce(err);
    const a = auth();
    render(createElement(Dashboard, { auth: a, theme: THEME }));
    await flush();
    await act(async () => { signOut().click(); });
    await flush();
    expect(apiMock.setStatus).toHaveBeenCalledWith('Logged Out');
    expect(softphone.stopSoftphoneIfActive).not.toHaveBeenCalled();
    expect(a.logout).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Finish the call first.');
  });

  it('allowed: the server is asked first, then the phone stops and the desk signs out', async () => {
    const a = auth();
    render(createElement(Dashboard, { auth: a, theme: THEME }));
    await flush();
    await act(async () => { signOut().click(); });
    await flush();
    expect(apiMock.setStatus).toHaveBeenCalledWith('Logged Out');
    expect(a.logout).toHaveBeenCalled();
    const order = [apiMock.setStatus.mock.invocationCallOrder[0], softphone.stopSoftphoneIfActive.mock.invocationCallOrder[0]];
    if (order[1] !== undefined) expect(order[0]).toBeLessThan(order[1]);
  });

  it('other failures (offline, ended session) still sign out as before', async () => {
    apiMock.setStatus.mockRejectedValueOnce(Object.assign(new Error('offline'), { status: 0 }));
    const a = auth();
    render(createElement(Dashboard, { auth: a, theme: THEME }));
    await flush();
    await act(async () => { signOut().click(); });
    await flush();
    expect(a.logout).toHaveBeenCalled();
  });

  it('queue:changed refreshes the queue cards; call:enqueued is no longer listened to', async () => {
    render(createElement(Dashboard, { auth: auth(), theme: THEME }));
    await flush();
    expect(sock.handlers['queue:changed']?.size).toBe(1);
    expect(sock.handlers['call:enqueued']?.size || 0).toBe(0);
    apiMock.queues.mockClear();
    fire('queue:changed', { queue: 'sales' });
    await flush();
    expect(apiMock.queues).toHaveBeenCalled();
  });

  it('own call events: ringing → talking → ended from the agent room', async () => {
    render(createElement(Dashboard, { auth: auth(), theme: THEME }));
    await flush();
    fire('agent:offering', { agentId: 'alice', callUuid: 'u1' });
    expect(signOut().getAttribute('aria-disabled')).toBe('true');
    fire('call:bridged', { agentId: 'alice', callUuid: 'u1' });
    expect(signOut().getAttribute('aria-disabled')).toBe('true');
    fire('call:bridge-end', { callUuid: 'u1' });
    expect(signOut().getAttribute('aria-disabled')).toBeNull();
    fire('agent:offering', { agentId: 'alice', callUuid: 'u2' });
    fire('channel:hangup', { uuid: 'u2' });                // caller hung up while ringing
    expect(signOut().getAttribute('aria-disabled')).toBeNull();
    fire('agent:offering', { agentId: 'alice', callUuid: 'u3' });
    fire('call:abandoned', { callUuid: 'u3' });
    expect(signOut().getAttribute('aria-disabled')).toBeNull();
    fire('agent:offering', { agentId: 'alice', callUuid: 'u4' });
    fire('agent:no-answer', { agentId: 'alice', callUuid: 'u4' });
    expect(signOut().getAttribute('aria-disabled')).toBeNull();
  });
});

describe('Dashboard — stale ringing card', () => {
  it('own agent:state back to Waiting clears a ringing card that missed its end event (ring-all answered elsewhere)', async () => {
    const auth = { agent: { agent_id: 'alice', full_name: 'Alice', status: 'Available', webrtc_allowed: false },
      logout: vi.fn(), updateAgent: vi.fn(), sessionEnded: false, finishEndedSession: vi.fn() };
    render(createElement(Dashboard, { auth, theme: THEME }));
    await flush();
    fire('agent:offering', { agentId: 'alice', callUuid: 'u9' });
    expect(signOut().getAttribute('aria-disabled')).toBe('true');
    fire('agent:state', { agentId: 'alice', state: 'In a queue call' });   // answered here: stays
    expect(signOut().getAttribute('aria-disabled')).toBe('true');
    fire('agent:state', { agentId: 'alice', state: 'Waiting' });
    expect(signOut().getAttribute('aria-disabled')).toBeNull();
  });
});

describe('ColleaguesPanel — colleague:status', () => {
  it('listens to colleague:status and not to agent:status / agent:state', async () => {
    const { default: ColleaguesPanel } = await import('../../colleagues/ColleaguesPanel.jsx');
    render(createElement(ColleaguesPanel, { phone: null, interaction: null }));
    await flush();
    expect(sock.handlers['colleague:status']?.size).toBe(1);
    expect(sock.handlers['agent:status']?.size || 0).toBe(0);
    expect(sock.handlers['agent:state']?.size || 0).toBe(0);
  });
});
