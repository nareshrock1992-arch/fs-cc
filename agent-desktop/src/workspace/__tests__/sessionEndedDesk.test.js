/**
 * F-1a (D3) — "A call in progress is never cut." What the desk does when the server
 * ended the session: Desk per call state (fake usePhone() object), and Dashboard's
 * finish step (phone signed out without a server status request, then sign-in).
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
vi.mock('../../api/client.js', () => ({ api: apiMock, notifyPageReload: vi.fn(), apiBase: () => '/api' }));
vi.mock('../../api/socket.js', () => ({ socket: { connected: false, on: vi.fn(), off: vi.fn(), emit: vi.fn() }, authenticateAgent: vi.fn() }));
const softphone = vi.hoisted(() => ({ stopSoftphoneIfIdle: vi.fn(async () => 'stopped'), stopSoftphoneIfActive: vi.fn(async () => {}) }));
vi.mock('../../features/softphone/index.js', () => softphone);

const { default: Desk } = await import('../Desk.jsx');
const { default: Dashboard } = await import('../../pages/Dashboard.jsx');
const session = await import('../../api/session.js');

let host; let root;
const render = (el) => act(() => root.render(el));
const NAV = [{ key: 'dashboard', label: 'Workspace', Icon: LayoutDashboard }, { key: 'queues', label: 'Queues', Icon: ListOrdered }];
const THEME = { isDark: false, toggle: () => {} };
const BANNER = 'Your session has ended — finish this call, then sign in again.';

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
const ringing = { id: 's1', direction: 'inbound', remoteIdentity: '0501234567 <0501234567>', status: 'ringing-in', muted: false, held: false };
const talking = { ...ringing, status: 'active', answeredAt: Date.now() };
const held = { ...talking, held: true };
const consult = { id: 'c1', target: '1002', status: 'active', held: false, completing: false, answeredAt: Date.now() };

function desk(phone, { sessionEnded = true, onSessionEndedIdle = vi.fn() } = {}) {
  return createElement(Desk, {
    phone, theme: THEME, nav: NAV,
    data: {
      agent: { agent_id: 'alice', full_name: 'Alice', status: 'Available', contact: 'user/1000@pbx', webrtc_allowed: true },
      agentStatus: 'Available', view: 'dashboard', queues: [], perf: null, perfLoading: false, callState: null,
      apiOk: true, socketUp: true, eslConn: true, breakCodes: [], currentBreakCfg: null, toast: null,
      recentCalls: [], recentLoading: false, dialRequest: null, webrtcAllowed: true, serverPhone: 'online', sessionEnded,
    },
    actions: { setView: vi.fn(), setToast: vi.fn(), setDialRequest: vi.fn(), onLogout: vi.fn(), onStatusChange: vi.fn(), onReturnFromBreak: vi.fn(), onPhoneDisabled: vi.fn(), onSessionEndedIdle },
  });
}
function expectCallUntouched(phone) {
  for (const m of ['hangup', 'reject', 'answer', 'logout', 'transfer', 'cancelConsult', 'completeConsult', 'mergeConference', 'toggleHold']) {
    expect(phone[m], m).not.toHaveBeenCalled();
  }
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  session.resetSessionEnded();
  vi.clearAllMocks();
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

describe('Desk — session ended', () => {
  it('no call: finishes at once (phone stop + sign-in are done by Dashboard), no banner', () => {
    const phone = makePhone();
    const onSessionEndedIdle = vi.fn();
    render(desk(phone, { onSessionEndedIdle }));
    expect(onSessionEndedIdle).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain(BANNER);
  });

  it('session not ended: nothing happens', () => {
    const onSessionEndedIdle = vi.fn();
    render(desk(makePhone(), { sessionEnded: false, onSessionEndedIdle }));
    expect(onSessionEndedIdle).not.toHaveBeenCalled();
  });

  it.each([
    ['ringing', { call: ringing }],
    ['connected', { call: talking }],
    ['on hold', { call: held }],
    ['consult (customer held, colleague on line 2)', { call: held, consult }],
    ['consult only (customer leg already gone)', { consult }],
    ['conference', { call: talking, conference: { room: '3001', status: 'joined' } }],
    ['conference merging', { conference: { room: '3001', status: 'merging' } }],
  ])('%s: the call is not touched, banner shown, finish waits for the call to end', (_name, state) => {
    const phone = makePhone(state);
    const onSessionEndedIdle = vi.fn();
    render(desk(phone, { onSessionEndedIdle }));
    expect(onSessionEndedIdle).not.toHaveBeenCalled();
    expectCallUntouched(phone);
    const banner = host.querySelector('[aria-label="Session ended"]');
    expect(banner?.getAttribute('aria-live')).toBe('polite');
    expect(banner.textContent).toContain(BANNER);

    // all legs over → the desk finishes now
    const after = makePhone({ call: { ...talking, status: 'ended' } });
    render(desk(after, { onSessionEndedIdle }));
    expect(onSessionEndedIdle).toHaveBeenCalledTimes(1);
    expectCallUntouched(after);
  });

  it('connected: the phone controls stay on screen (end call, mute, hold)', () => {
    render(desk(makePhone({ call: talking })));
    const labels = [...host.querySelectorAll('button')].map((b) => `${b.textContent} ${b.getAttribute('aria-label') || ''}`).join('|');
    expect(labels).toMatch(/End call|Hang up/i);
    expect(labels).toMatch(/Mute/i);
    expect(labels).toMatch(/Hold/i);
  });
});

describe('Dashboard — finishing an ended session', () => {
  function auth(patch = {}) {
    return {
      agent: { agent_id: 'alice', full_name: 'Alice', status: 'Available', webrtc_allowed: false },
      logout: vi.fn(), updateAgent: vi.fn(), sessionEnded: true, finishEndedSession: vi.fn(), ...patch,
    };
  }
  const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

  it('no call: phone stopped (idle-only stop), sign-in shown, setStatus NOT called', async () => {
    session.markSessionEnded('session_revoked');
    const a = auth();
    render(createElement(Dashboard, { auth: a, theme: THEME }));
    await flush(); await flush();
    expect(softphone.stopSoftphoneIfIdle).toHaveBeenCalledTimes(1);
    expect(softphone.stopSoftphoneIfActive).not.toHaveBeenCalled(); // that one hangs up a live call
    expect(a.finishEndedSession).toHaveBeenCalledTimes(1);
    expect(apiMock.setStatus).not.toHaveBeenCalled();
    expect(a.logout).not.toHaveBeenCalled();
  });

  it('phone still has a live leg: nothing is stopped, it looks again later (local check only)', async () => {
    vi.useFakeTimers();
    session.markSessionEnded('session_revoked');
    softphone.stopSoftphoneIfIdle.mockResolvedValueOnce('busy').mockResolvedValueOnce('stopped');
    const a = auth();
    render(createElement(Dashboard, { auth: a, theme: THEME }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(a.finishEndedSession).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    expect(a.finishEndedSession).toHaveBeenCalledTimes(1);
    expect(apiMock.setStatus).not.toHaveBeenCalled();
  });

  it('after the end, the polls send nothing more', async () => {
    vi.useFakeTimers();
    session.markSessionEnded('session_revoked');
    render(createElement(Dashboard, { auth: auth({ finishEndedSession: vi.fn() }), theme: THEME }));
    apiMock.queues.mockClear(); apiMock.calls.mockClear(); apiMock.performance.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(35_000); });
    expect(apiMock.queues).not.toHaveBeenCalled();
    expect(apiMock.calls).not.toHaveBeenCalled();
    expect(apiMock.performance).not.toHaveBeenCalled();
  });
});
