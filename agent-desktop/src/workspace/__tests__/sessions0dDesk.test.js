/**
 * 0d sessions (PR 1) — the desk: in-call keep with the "ended by" message, desk-phone
 * agent closes at once, Sign out through /agent-desk/logout, "retrying" note, and the
 * time-limit banner with in-place PIN sign-in that keeps the phone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { LayoutDashboard, ListOrdered } from 'lucide-react';

const apiMock = vi.hoisted(() => ({
  callHistory: vi.fn(async () => ({ data: [] })), callerHistory: vi.fn(async () => ({ calls_30d: 0, calls: [] })),
  breakHistory: vi.fn(async () => ({ data: [] })), setStatus: vi.fn(async () => ({})), logout: vi.fn(async () => ({ ok: true })),
  renewLogin: vi.fn(async () => ({ token: 'new.token.z', agent: { agent_id: 'alice' }, session: { sid: 's2', expiresAt: '2030-01-01T00:00:00Z' } })),
  wrapups: vi.fn(async () => ({ calls: [] })), saveWrapup: vi.fn(), readyNow: vi.fn(),
  queues: vi.fn(async () => []), calls: vi.fn(async () => []), performance: vi.fn(async () => null),
  eslStatus: vi.fn(async () => ({ connected: true })), me: vi.fn(async () => ({ status: 'Available' })),
  breakCodes: vi.fn(async () => []), callDetail: vi.fn(async () => ({})), colleagues: vi.fn(async () => ({ colleagues: [] })),
  callbacks: vi.fn(async () => ({ callbacks: [] })), newEvaluationCount: vi.fn(async () => ({ count: 0 })),
}));
const sockMock = vi.hoisted(() => ({ authenticateAgent: () => {}, renewSocketSession: () => {} }));
vi.mock('../../api/client.js', () => ({ api: apiMock, notifyPageReload: vi.fn(), apiBase: () => '/api' }));
vi.mock('../../api/socket.js', () => ({
  socket: { connected: false, on: vi.fn(), off: vi.fn(), emit: vi.fn() },
  authenticateAgent: (...a) => sockMock.authenticateAgent(...a),
  renewSocketSession: (...a) => sockMock.renewSocketSession(...a),
}));
const softphone = vi.hoisted(() => ({ stopSoftphoneIfIdle: vi.fn(async () => 'none'), stopSoftphoneIfActive: vi.fn(async () => {}) }));
vi.mock('../../features/softphone/index.js', () => softphone);

const { default: Desk } = await import('../Desk.jsx');
const { default: Dashboard } = await import('../../pages/Dashboard.jsx');
const { dialBlockedReason } = await import('../phone/PhoneConsole.jsx');
const { formatClock } = await import('../SessionExpiryBanner.jsx');
const { finishOnlyPhone, FINISH_ONLY_REASON, CONFERENCE_BLOCKED_REASON } = await import('../../features/softphone/sessionGuard.js');
const session = await import('../../api/session.js');

let host; let root;
const render = (el) => act(() => root.render(el));
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const NAV = [{ key: 'dashboard', label: 'Workspace', Icon: LayoutDashboard }, { key: 'queues', label: 'Queues', Icon: ListOrdered }];
const THEME = { isDark: false, toggle: () => {} };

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
const talking = { id: 's1', direction: 'inbound', remoteIdentity: '0501234567 <0501234567>', status: 'active', muted: false, held: false, answeredAt: Date.now() };

function desk(phone, data = {}, actions = {}) {
  return createElement(Desk, {
    phone, theme: THEME, nav: NAV,
    data: {
      agent: { agent_id: 'alice', full_name: 'Alice', status: 'Available', contact: 'user/1000@pbx', webrtc_allowed: true },
      agentStatus: 'Available', view: 'dashboard', queues: [], perf: null, perfLoading: false, callState: null,
      apiOk: true, socketUp: true, eslConn: true, breakCodes: [], currentBreakCfg: null, toast: null,
      recentCalls: [], recentLoading: false, dialRequest: null, webrtcAllowed: true, serverPhone: 'online', ...data,
    },
    actions: { setView: vi.fn(), setToast: vi.fn(), setDialRequest: vi.fn(), onLogout: vi.fn(), onStatusChange: vi.fn(), onReturnFromBreak: vi.fn(), onPhoneDisabled: vi.fn(), onSessionEndedIdle: vi.fn(), ...actions },
  });
}
function auth(patch = {}) {
  return {
    agent: { agent_id: 'alice', full_name: 'Alice', status: 'Available', webrtc_allowed: false },
    logout: vi.fn(), updateAgent: vi.fn(), sessionEnded: false, finishEndedSession: vi.fn(), renewSession: vi.fn(), ...patch,
  };
}
const button = (re) => [...host.querySelectorAll('button')].find((b) => re.test(`${b.textContent} ${b.getAttribute('aria-label') || ''}`));
function typeInto(input, value) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  session.resetSessionEnded();
  session.__resetSessionInfoForTests();
  vi.clearAllMocks();
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

describe('ended while a call is up — keep this call only', () => {
  const MSG = 'Your session was ended by Sam — finish this call, then sign in again. Do not refresh this page until the call ends.';

  it('message names who ended it; hang up / hold / mute stay and work; the desk waits', () => {
    const raw = makePhone({ call: talking });
    const onSessionEndedIdle = vi.fn();
    render(desk(finishOnlyPhone(raw), { sessionEnded: true, sessionEndMessage: MSG }, { onSessionEndedIdle }));
    expect(host.querySelector('[aria-label="Session ended"]').textContent).toContain(MSG);
    expect(onSessionEndedIdle).not.toHaveBeenCalled();
    act(() => { button(/Hold/i).click(); });
    act(() => { button(/Mute/i).click(); });
    act(() => { button(/End call/i).click(); });
    expect(raw.toggleHold).toHaveBeenCalled();
    expect(raw.toggleMute).toHaveBeenCalled();
    expect(raw.hangup).toHaveBeenCalled();
    expect(raw.logout).not.toHaveBeenCalled();
  });

  it('consult up: "Conference all three" and the Conference tile are disabled with the reason; Complete transfer works', () => {
    const consult = { id: 'c1', target: '1002', status: 'active', held: false, completing: false, answeredAt: Date.now() };
    const raw = makePhone({ call: { ...talking, held: true }, consult });
    render(desk(finishOnlyPhone(raw), { sessionEnded: true, sessionEndMessage: MSG }));
    const merge = button(/Conference all three/i);
    expect(merge.disabled).toBe(true);
    expect(merge.getAttribute('title')).toBe(CONFERENCE_BLOCKED_REASON);
    expect(host.textContent).toContain(CONFERENCE_BLOCKED_REASON);
    const tile = host.querySelector('[role="toolbar"] button[aria-label="Conference"]');
    expect(tile.disabled).toBe(true);
    expect(tile.getAttribute('aria-description')).toBe(CONFERENCE_BLOCKED_REASON);
    act(() => { merge.click(); tile.click(); });
    expect(raw.mergeConference).not.toHaveBeenCalled();
    act(() => { button(/Complete transfer/i).click(); });
    expect(raw.completeConsult).toHaveBeenCalled();
  });

  it('in a call: Conference tile blocked with the reason, Transfer still available', () => {
    render(desk(finishOnlyPhone(makePhone({ call: talking })), { sessionEnded: true, sessionEndMessage: MSG }));
    const tile = host.querySelector('[role="toolbar"] button[aria-label="Conference"]');
    expect(tile.disabled).toBe(true);
    expect(tile.getAttribute('title')).toBe(CONFERENCE_BLOCKED_REASON);
    expect(host.querySelector('[role="toolbar"] button[aria-label="Transfer"]').disabled).toBe(false);
  });

  it('session open: the Conference tile is not blocked', () => {
    render(desk(makePhone({ call: talking })));
    const tile = host.querySelector('[role="toolbar"] button[aria-label="Conference"]');
    expect(tile.disabled).toBe(false);
    expect(tile.getAttribute('aria-description')).toBeNull();
  });

  it('the dialler says why it is unavailable', () => {
    expect(dialBlockedReason(finishOnlyPhone(makePhone()))).toBe(FINISH_ONLY_REASON);
  });

  it('no session banners (retrying / time limit) on an ended desk', () => {
    render(desk(finishOnlyPhone(makePhone({ call: talking })), {
      sessionEnded: true, sessionEndMessage: MSG, authUnavailable: true, expiresAt: Date.now() + 60_000,
    }, { onRenewSession: vi.fn() }));
    expect(host.querySelector('[aria-label="Sign-in check"]')).toBeNull();
    expect(host.querySelector('[aria-label="Session time limit"]')).toBeNull();
  });
});

describe('phone in use on an ended desk (relay 4423)', () => {
  const MSG = 'Your phone is in use on another desk that is finishing a call. Try Reconnect phone when that call has ended.';
  it('notice with Reconnect phone; the desk is not signed out', () => {
    const phone = makePhone({ connection: 'disconnected', registration: 'unregistered', relayInUse: true, error: MSG });
    phone.reconnectNow = vi.fn();
    const onLogout = vi.fn();
    render(desk(phone, {}, { onLogout }));
    expect(host.textContent).toContain(MSG);
    act(() => { button(/Reconnect phone/).click(); });
    expect(phone.reconnectNow).toHaveBeenCalledTimes(1);
    expect(onLogout).not.toHaveBeenCalled();
    expect(phone.logout).not.toHaveBeenCalled();
    expect(phone.login).not.toHaveBeenCalled();
  });
});

describe('desk-phone agent (no browser phone)', () => {
  it('the desk closes at once — no phone object, no status request', async () => {
    session.markSessionEnded('session_revoked', { reason: 'ended', endedBy: 'Sam' });
    const a = auth({ sessionEnded: true, endInfo: session.sessionEndInfo() });
    render(createElement(Dashboard, { auth: a, theme: THEME }));
    await flush(); await flush();
    expect(a.finishEndedSession).toHaveBeenCalledTimes(1);
    expect(apiMock.setStatus).not.toHaveBeenCalled();
    expect(apiMock.logout).not.toHaveBeenCalled();
  });
});

describe('Sign out uses POST /agent-desk/logout', () => {
  const signOut = () => button(/Sign out/i);

  it('409 call_in_progress → F-1b message, stays signed in', async () => {
    apiMock.logout.mockRejectedValueOnce(Object.assign(new Error('Finish the call first. You can sign out when the call has ended.'), { status: 409, code: 'call_in_progress' }));
    const a = auth();
    render(createElement(Dashboard, { auth: a, theme: THEME }));
    await flush();
    await act(async () => { signOut().click(); });
    await flush();
    expect(a.logout).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Finish the call first.');
  });

  it('older backend without the endpoint (404) → the old Logged Out request', async () => {
    apiMock.logout.mockRejectedValueOnce(Object.assign(new Error('Not found'), { status: 404 }));
    const a = auth();
    render(createElement(Dashboard, { auth: a, theme: THEME }));
    await flush();
    await act(async () => { signOut().click(); });
    await flush();
    expect(apiMock.setStatus).toHaveBeenCalledWith('Logged Out');
    expect(a.logout).toHaveBeenCalled();
  });
});

describe('503 — "retrying", not a sign-out', () => {
  it('Desk shows the note while the sign-in cannot be checked', () => {
    render(desk(makePhone(), { authUnavailable: true }));
    expect(host.querySelector('[aria-label="Sign-in check"]').textContent).toContain("Can't check your sign-in — retrying");
  });

  it('Dashboard follows the session state and never signs out', async () => {
    const a = auth();
    render(createElement(Dashboard, { auth: a, theme: THEME }));
    await flush();
    act(() => { session.noteAuthUnavailable(); });
    expect(host.querySelector('[aria-label="Sign-in check"]')).not.toBeNull();
    act(() => { session.noteAuthAvailable(); });
    expect(host.querySelector('[aria-label="Sign-in check"]')).toBeNull();
    expect(a.logout).not.toHaveBeenCalled();
    expect(a.finishEndedSession).not.toHaveBeenCalled();
  });
});

describe('time limit — banner and in-place sign-in', () => {
  it('hidden more than 10 min before; shown within 10 min with the time', () => {
    const onRenewSession = vi.fn();
    render(desk(makePhone(), { expiresAt: Date.now() + 11 * 60_000 }, { onRenewSession }));
    expect(host.querySelector('[aria-label="Session time limit"]')).toBeNull();
    const at = Date.now() + 9 * 60_000;
    render(desk(makePhone(), { expiresAt: at }, { onRenewSession }));
    expect(host.querySelector('[aria-label="Session time limit"]').textContent)
      .toContain(`Your session ends at ${formatClock(at)} — sign in again to continue`);
  });

  it('PIN sign-in in place: same agent id, token replaced, socket renewed, phone and desk kept', async () => {
    sockMock.authenticateAgent = vi.fn();
    sockMock.renewSocketSession = vi.fn();
    session.setSessionExpiresAt(Date.now() + 5 * 60_000);
    const a = auth({ agent: { agent_id: 'alice', full_name: 'Alice', status: 'Available', webrtc_allowed: false } });
    render(createElement(Dashboard, { auth: a, theme: THEME }));
    await flush();
    const pin = host.querySelector('#renew-pin');
    expect(pin).not.toBeNull();
    act(() => { typeInto(pin, '4321'); });
    await act(async () => { host.querySelector('form[aria-label="Sign in again"]').requestSubmit(); });
    await flush();
    // 0d Renew: the in-place sign-in goes through renewLogin (sends the current token)
    expect(apiMock.renewLogin).toHaveBeenCalledWith('alice', '4321');
    expect(a.renewSession).toHaveBeenCalledWith('new.token.z');
    expect(sockMock.authenticateAgent).toHaveBeenCalledWith('new.token.z');
    expect(sockMock.renewSocketSession).toHaveBeenCalledTimes(1);
    expect(softphone.stopSoftphoneIfActive).not.toHaveBeenCalled();
    expect(softphone.stopSoftphoneIfIdle).not.toHaveBeenCalled();
    expect(a.logout).not.toHaveBeenCalled();
    expect(a.finishEndedSession).not.toHaveBeenCalled();
  });

  it('wrong PIN: the error is shown, the session continues', async () => {
    apiMock.renewLogin.mockRejectedValueOnce(new Error('Invalid credentials'));
    const onRenewSession = vi.fn(async (p) => apiMock.renewLogin('alice', p));
    render(desk(makePhone(), { expiresAt: Date.now() + 5 * 60_000 }, { onRenewSession }));
    act(() => { typeInto(host.querySelector('#renew-pin'), '0000'); });
    await act(async () => { host.querySelector('form[aria-label="Sign in again"]').requestSubmit(); });
    await flush();
    expect(host.querySelector('[aria-label="Session time limit"] [role="alert"]').textContent).toBe('Invalid credentials');
  });
});
