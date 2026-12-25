/**
 * M8 S1 — caller context on ring: why they called (IVR choices in menu order), how long
 * they waited (live while ringing, fixed after answer), repeat-caller badge from the
 * caller-history request the desk already makes. Queue calls only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { LayoutDashboard } from 'lucide-react';

vi.mock('../../api/socket.js', () => ({ socket: { on: () => {}, off: () => {} } }));
const apiMock = vi.hoisted(() => ({
  callHistory: async () => ({ data: [] }), breakHistory: async () => ({ data: [] }),
  wrapups: async () => ({ calls: [] }), saveWrapup: () => {}, readyNow: () => {},
  colleagues: async () => ({ colleagues: [] }), callbacks: async () => ({ callbacks: [] }),
  callerHistory: null, callContext: null, setStatus: null,
}));
vi.mock('../../api/client.js', () => ({ api: apiMock }));

const { default: Desk } = await import('../Desk.jsx');
const { repeatLabel, contextPhase } = await import('../CallerContext.jsx');

let host; let root;
const NAV = [{ key: 'dashboard', label: 'Workspace', Icon: LayoutDashboard }];
const T0 = new Date('2026-12-25T10:00:00Z').getTime();

function makePhone(call) {
  const p = {};
  for (const m of ['answer', 'reject', 'hangup', 'toggleMute', 'toggleHold', 'sendDtmf', 'refreshDevices', 'clearError', 'login', 'dial', 'logout']) p[m] = vi.fn();
  return {
    ...p, configError: null,
    eligibility: { eligible: true, extension: '1000' }, indicator: { level: 'ok', label: 'Phone ready' },
    state: { account: { extension: '1000' }, connection: 'connected', registration: 'registered', call,
      devices: { inputs: [], outputs: [], selectedInput: '', selectedOutput: '', sinkSupported: false } },
  };
}
const sipRinging = { id: 's1', direction: 'inbound', remoteIdentity: '0501234567 <0501234567>', status: 'ringing-in', muted: false, held: false };
const sipTalking = { ...sipRinging, status: 'active', answeredAt: new Date(T0 + 30_000).toISOString() };
const sipOutbound = { id: 's2', direction: 'outbound', remoteIdentity: '0509999999', status: 'active', muted: false, held: false, answeredAt: new Date(T0).toISOString() };
const esl = (phase, callUuid = 'cu-1') => ({ phase, callUuid, ani: '0501234567', queueName: 'Support', startedAt: new Date(T0).toISOString() });

function desk(phone, callState) {
  return createElement(Desk, {
    phone, theme: { isDark: false, toggle: () => {} }, nav: NAV,
    data: {
      agent: { agent_id: 'alice', full_name: 'Alice', status: 'Available' }, agentStatus: 'Available', view: 'dashboard',
      queues: [], perf: null, perfLoading: false, callState, apiOk: true, socketUp: true, eslConn: true,
      breakCodes: [], currentBreakCfg: null, toast: null, recentCalls: [], recentLoading: false,
      dialRequest: null, webrtcAllowed: true, serverPhone: 'online',
    },
    actions: { setView: vi.fn(), setToast: vi.fn(), setDialRequest: vi.fn(), onLogout: vi.fn(), onStatusChange: vi.fn(), onReturnFromBreak: vi.fn() },
  });
}
const render = (el) => act(async () => { root.render(el); });
const block = () => host.querySelector('[aria-label="Caller context"]');
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

const CTX = (over = {}) => ({
  call_uuid: 'cu-1', queue: 'Support',
  choices: [{ category: 'Language', value: 'English', menu: 'Main' }, { category: 'Reason', value: 'Billing', menu: 'Main' }],
  queue_enter_time: new Date(T0).toISOString(), answered_at: null, waited_seconds: null, ...over,
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(T0 + 65_000);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.setItem('agent_ring_alert_asked', '1');
  apiMock.callerHistory = vi.fn(async () => ({ calls_30d: 0, calls: [] }));
  apiMock.callContext = vi.fn(async () => CTX());
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

describe('helpers', () => {
  it('repeat label and phase', () => {
    expect(repeatLabel(0)).toBeNull();
    expect(repeatLabel(undefined)).toBeNull();
    expect(repeatLabel(1)).toBe('Called 1× in 30 days');
    expect(repeatLabel(4)).toBe('Called 4× in 30 days');
    expect(contextPhase({ kind: 'outbound', callUuid: 'x', status: 'connected' })).toBeNull();
    expect(contextPhase({ kind: 'queue', callUuid: null, status: 'ringing' })).toBeNull();
    expect(contextPhase({ kind: 'queue', callUuid: 'x', status: 'ringing' })).toBe('ringing');
    expect(contextPhase({ kind: 'queue', callUuid: 'x', status: 'held' })).toBe('answered');
    expect(contextPhase({ kind: 'queue', callUuid: 'x', status: 'ended' })).toBe('ended');
  });
});

describe('Caller context block', () => {
  it('ringing queue call: choices "Category: Value" in the given order', async () => {
    await render(desk(makePhone(sipRinging), esl('ringing')));
    await flush();
    expect(apiMock.callContext).toHaveBeenCalledWith('cu-1');
    const items = [...block().querySelectorAll('li')].map((li) => li.textContent);
    expect(items).toEqual(['Language: English', 'Reason: Billing']);
    expect(block().textContent).toContain('Why they called');
  });

  it('no choices → "No menu choices"', async () => {
    apiMock.callContext = vi.fn(async () => CTX({ choices: [] }));
    await render(desk(makePhone(sipRinging), esl('ringing')));
    await flush();
    expect(block().textContent).toContain('No menu choices');
  });

  it('wait counts up while ringing, freezes at the server figure after answer; one refetch on answer, no polling', async () => {
    await render(desk(makePhone(sipRinging), esl('ringing')));
    await flush();
    const wait = () => block().querySelector('[aria-label="Waiting for"], [aria-label="Waited"]');
    expect(wait().textContent).toBe('01:05');
    expect(apiMock.callContext).toHaveBeenCalledTimes(1); // one request while ringing
    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(wait().textContent).toBe('01:08');

    apiMock.callContext = vi.fn(async () => CTX({ answered_at: new Date(T0 + 70_000).toISOString(), waited_seconds: 70 }));
    await render(desk(makePhone({ ...sipTalking }), esl('talking')));
    await flush();
    expect(apiMock.callContext).toHaveBeenCalledTimes(1);
    expect(block().textContent).toContain('Waited');
    expect(wait().getAttribute('aria-label')).toBe('Waited');
    expect(wait().textContent).toBe('01:10');
    await act(async () => { vi.advanceTimersByTime(10_000); });
    expect(wait().textContent).toBe('01:10');
    expect(apiMock.callContext).toHaveBeenCalledTimes(1); // no polling
  });

  it('missing wait → "—" with "Wait not recorded", never 00:00', async () => {
    apiMock.callContext = vi.fn(async () => CTX({ queue_enter_time: null }));
    await render(desk(makePhone(sipRinging), esl('ringing')));
    await flush();
    expect(block().textContent).toContain('Wait not recorded');
    expect(block().textContent).not.toContain('00:00');
  });

  it('404 → no crash, no context details; the call card still shows', async () => {
    apiMock.callContext = vi.fn(async () => { const e = new Error('Call not found'); e.status = 404; throw e; });
    await render(desk(makePhone(sipRinging), esl('ringing')));
    await flush();
    expect(block()).toBeNull();
    expect(host.textContent).not.toContain('No menu choices');
    expect(host.textContent).not.toContain('Wait not recorded');
    expect(host.querySelector('section[aria-label="Customer"]').textContent).toContain('0501234567');
  });

  it('other error → short reason, not a fake value', async () => {
    apiMock.callContext = vi.fn(async () => { const e = new Error('HTTP 500'); e.status = 500; throw e; });
    await render(desk(makePhone(sipRinging), esl('ringing')));
    await flush();
    expect(block().textContent).toContain('Not available right now');
    expect(block().textContent).not.toContain('No menu choices');
  });

  it('repeat-caller badge for N ≥ 1 from the one existing caller-history request; hidden for 0', async () => {
    apiMock.callerHistory = vi.fn(async () => ({ calls_30d: 3, calls: [] }));
    await render(desk(makePhone(sipRinging), esl('ringing')));
    await flush();
    expect(block().textContent).toContain('Repeat caller: Called 3× in 30 days');
    expect(apiMock.callerHistory).toHaveBeenCalledTimes(1);

    await render(desk(makePhone(null), null));
    apiMock.callerHistory = vi.fn(async () => ({ calls_30d: 0, calls: [] }));
    apiMock.callContext = vi.fn(async () => CTX({ call_uuid: 'cu-9' }));
    await render(desk(makePhone({ ...sipRinging, id: 's9' }), esl('ringing', 'cu-9')));
    await flush();
    expect(block().textContent).toContain('Language: English');
    expect(block().textContent).not.toContain('Repeat caller');
    expect(block().textContent).not.toContain('Called');
  });

  it('answered → phone shows "ended" while the queue call still reads talking: no new request, block unchanged', async () => {
    apiMock.callContext = vi.fn(async () => CTX({ answered_at: new Date(T0 + 70_000).toISOString(), waited_seconds: 70 }));
    await render(desk(makePhone(sipTalking), esl('talking')));
    await flush();
    expect(apiMock.callContext).toHaveBeenCalledTimes(1);
    const before = block().textContent;
    expect(before).toContain('Waited');
    await render(desk(makePhone({ ...sipTalking, status: 'ended', endReason: 'hangup' }), esl('talking')));
    await flush();
    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(apiMock.callContext).toHaveBeenCalledTimes(1);
    expect(block().textContent).toBe(before);
    expect(block().querySelector('[aria-label="Waiting for"]')).toBeNull();
  });

  it('a response for a different call id → short reason, not "Loading…"', async () => {
    apiMock.callContext = vi.fn(async () => CTX({ call_uuid: 'someone-else' }));
    await render(desk(makePhone(sipRinging), esl('ringing')));
    await flush();
    expect(block().textContent).toContain('Not available right now');
    expect(block().textContent).not.toContain('Loading');
    expect(block().textContent).not.toContain('Billing');
  });

  it('outbound / direct call: no context block and no context request', async () => {
    await render(desk(makePhone(sipOutbound), null));
    await flush();
    expect(block()).toBeNull();
    expect(apiMock.callContext).not.toHaveBeenCalled();
  });

  it('a late answer for the previous call is ignored', async () => {
    let resolveOld;
    apiMock.callContext = vi.fn((uuid) => (uuid === 'cu-old'
      ? new Promise((r) => { resolveOld = r; })
      : Promise.resolve(CTX({ call_uuid: 'cu-new', choices: [{ category: 'Reason', value: 'Sales', menu: 'Main' }] }))));
    await render(desk(makePhone(sipRinging), esl('ringing', 'cu-old')));
    await render(desk(makePhone({ ...sipRinging, id: 's2' }), esl('ringing', 'cu-new')));
    await flush();
    await act(async () => { resolveOld(CTX({ call_uuid: 'cu-old', choices: [{ category: 'Reason', value: 'Billing', menu: 'Main' }] })); });
    await flush();
    expect(block().textContent).toContain('Reason: Sales');
    expect(block().textContent).not.toContain('Billing');
  });
});
