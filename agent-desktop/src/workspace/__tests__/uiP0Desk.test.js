/**
 * UI Phase 0 PR-C — Agent Desktop presentation fixes (C1–C6). Presentation only:
 * the phone object is a fake with the real usePhone() shape; no engine code runs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LayoutDashboard, ListOrdered } from 'lucide-react';

vi.mock('../../api/client.js', () => ({
  api: {
    callHistory: vi.fn(async () => ({ data: [] })), callerHistory: vi.fn(async () => ({ calls_30d: 0, calls: [] })),
    breakHistory: vi.fn(async () => ({ data: [] })), setStatus: vi.fn(), colleagues: vi.fn(async () => ({ colleagues: [] })),
    wrapups: vi.fn(async () => ({ calls: [] })), saveWrapup: vi.fn(), readyNow: vi.fn(), login: vi.fn(),
    callbacks: vi.fn(async () => ({ queues: [], callbacks: [] })),
  },
}));

const { api } = await import('../../api/client.js');
const { default: Desk } = await import('../Desk.jsx');
const { default: InteractionWorkspace } = await import('../InteractionWorkspace.jsx');
const { default: ColleaguesPanel } = await import('../../colleagues/ColleaguesPanel.jsx');
const { default: Login } = await import('../../pages/Login.jsx');
const { correlate } = await import('../../interactions/correlate.js');

let host; let root;
const render = (el) => act(() => root.render(el));
const q = (sel) => host.querySelector(sel);
const buttons = (text) => [...host.querySelectorAll('button')].filter((b) => b.textContent.trim().startsWith(text));

const NAV = [{ key: 'dashboard', label: 'Workspace', Icon: LayoutDashboard }, { key: 'queues', label: 'Queues', Icon: ListOrdered }];
const THEME = { isDark: false, toggle: () => {} };

function makePhone(state = {}) {
  const p = {};
  for (const m of ['answer', 'reject', 'hangup', 'toggleMute', 'toggleHold', 'sendDtmf', 'refreshDevices', 'clearError', 'login', 'dial',
    'transfer', 'startConsult', 'cancelConsult', 'completeConsult', 'mergeConference', 'toggleConsultHold']) p[m] = vi.fn();
  p.logout = vi.fn(async () => {});
  return {
    ...p,
    configError: null,
    eligibility: { eligible: true, extension: '1000' },
    indicator: { level: 'ok', label: 'Phone ready' },
    state: { account: { extension: '1000' }, connection: 'connected', registration: 'registered', devices: { inputs: [], outputs: [], selectedInput: '', selectedOutput: '', sinkSupported: false }, ...state },
  };
}
const ringing = { id: 's1', direction: 'inbound', remoteIdentity: '0501234567 <0501234567>', status: 'ringing-in', muted: false, held: false };
const talking = { ...ringing, status: 'active', answeredAt: Date.now() };

function desk({ phone = null, agent = {}, data = {}, actions = {} } = {}) {
  return createElement(Desk, {
    phone, theme: THEME, nav: NAV,
    data: {
      agent: { agent_id: 'alice', full_name: 'Alice', status: 'Available', contact: '{sip_cid_type=pid}user/1000@pbx.example', ...agent },
      agentStatus: agent.status || 'Available', view: 'dashboard', queues: [], perf: null, perfLoading: false, callState: null,
      apiOk: true, socketUp: true, eslConn: true, breakCodes: [], currentBreakCfg: null, toast: null,
      recentCalls: [], recentLoading: false, dialRequest: null, ...data,
    },
    actions: { setView: vi.fn(), setToast: vi.fn(), setDialRequest: vi.fn(), onLogout: vi.fn(), onStatusChange: vi.fn(), onReturnFromBreak: vi.fn(), onPhoneDisabled: vi.fn(), ...actions },
  });
}

/** Controllable window.matchMedia stub; `set(true)` fires a change event. */
function stubMatchMedia(initial) {
  let matches = initial;
  const listeners = new Set();
  const mql = {
    get matches() { return matches; },
    media: '(min-width: 1280px)',
    addEventListener: (_t, fn) => listeners.add(fn),
    removeEventListener: (_t, fn) => listeners.delete(fn),
  };
  window.matchMedia = vi.fn(() => mql);
  return { set(v) { matches = v; act(() => listeners.forEach((fn) => fn({ matches: v }))); } };
}

const realMatchMedia = window.matchMedia;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount()); host.remove(); vi.useRealTimers();
  window.matchMedia = realMatchMedia;
  document.body.innerHTML = '';
});

describe('C1 — a ringing call does not steal focus from a field the agent is typing in', () => {
  it('focus stays in the note field; the call is still announced with Answer/Reject', () => {
    const note = document.createElement('textarea');
    document.body.appendChild(note);
    note.focus();
    const phone = makePhone({ call: ringing });
    render(desk({ phone, data: { webrtcAllowed: true, serverPhone: 'online', view: 'queues' } }));
    expect(q('[role="alertdialog"]')).not.toBeNull();
    expect(document.activeElement).toBe(note);
    expect(buttons('Answer')).toHaveLength(1);
    expect(buttons('Reject')).toHaveLength(1);
    act(() => buttons('Answer')[0].click());
    expect(phone.answer).toHaveBeenCalledTimes(1);
  });

  it('a text input keeps focus too; a plain button does not block the move to Answer', () => {
    const input = document.createElement('input');
    input.type = 'text';
    document.body.appendChild(input);
    input.focus();
    render(desk({ phone: makePhone({ call: ringing }), data: { webrtcAllowed: true, serverPhone: 'online', view: 'queues' } }));
    expect(document.activeElement).toBe(input);
    act(() => root.unmount());
    root = createRoot(host);
    const b = document.createElement('button');
    document.body.appendChild(b);
    b.focus();
    render(desk({ phone: makePhone({ call: ringing }), data: { webrtcAllowed: true, serverPhone: 'online', view: 'queues' } }));
    expect(document.activeElement.textContent).toContain('Answer');
  });
});

describe('C2 + C3 — consult timer is mm:ss and "Talking" uses a real status colour', () => {
  it('consult talk time shows 00:12, not raw float seconds', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T10:00:12.400Z'));
    const consultStart = new Date('2026-12-18T10:00:00.000Z').getTime();
    const phone = makePhone({ call: talking, consult: { status: 'active', target: '1002', held: false, completing: false, answeredAt: consultStart } });
    render(desk({ phone, data: { webrtcAllowed: true, serverPhone: 'online' } }));
    const status = q('[aria-label="Consult status"]');
    expect(status.textContent).toBe('Talking 00:12');
    const customer = q('[aria-label="Consult call"] span.font-medium');
    expect(customer.textContent).toBe('Talking');
    expect(customer.className).toContain('text-status-available');
    expect(customer.className).not.toContain('text-status-ok');
  });

  it('transfer done in the Colleagues panel uses text-status-available', async () => {
    const phone = makePhone({ call: { ...talking, transfer: { status: 'done', target: '1002' } }, consult: null });
    await act(async () => root.render(createElement(ColleaguesPanel, { phone, interaction: { id: 'i1', status: 'connected', controllable: true } })));
    const st = q('[aria-label="Colleague transfer status"]');
    expect(st.textContent).toContain('Transferred to 1002');
    expect(st.className).toContain('text-status-available');
  });

  it('no undefined text-status-ok class is left in the desk phone or colleagues source', () => {
    for (const rel of ['../phone/PhoneConsole.jsx', '../../colleagues/ColleaguesPanel.jsx']) {
      const src = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
      expect(src).not.toMatch(/text-status-ok\b/);
    }
  });
});

describe('C4 — context panels mount once at any width', () => {
  const count = () => host.querySelectorAll('section[aria-label=Colleagues]').length;

  it('wide (>= 1280 px): only in the right-hand aside', async () => {
    stubMatchMedia(true);
    await act(async () => root.render(desk({ phone: makePhone(), data: { webrtcAllowed: true, serverPhone: 'online' } })));
    expect(count()).toBe(1);
    expect(q('aside section[aria-label=Colleagues]')).not.toBeNull();
  });

  it('narrow: only inline below the call, no aside', async () => {
    stubMatchMedia(false);
    await act(async () => root.render(desk({ phone: makePhone(), data: { webrtcAllowed: true, serverPhone: 'online' } })));
    expect(count()).toBe(1);
    expect(q('aside')).toBeNull();
  });

  it('follows a resize across 1280 px', async () => {
    const mm = stubMatchMedia(false);
    await act(async () => root.render(desk({ phone: makePhone(), data: { webrtcAllowed: true, serverPhone: 'online' } })));
    expect(q('aside')).toBeNull();
    mm.set(true);
    expect(count()).toBe(1);
    expect(q('aside section[aria-label=Colleagues]')).not.toBeNull();
  });

  it('colleagues are fetched by one panel, not two', async () => {
    stubMatchMedia(true);
    api.colleagues.mockClear();
    await act(async () => root.render(desk({ phone: makePhone(), data: { webrtcAllowed: true, serverPhone: 'online' } })));
    expect(api.colleagues).toHaveBeenCalledTimes(1);
  });
});

describe('C5 — ended call duration is frozen', () => {
  it('shows the talk time at the moment it ended and does not keep growing', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T10:00:30.000Z'));
    const answeredAt = new Date('2026-12-18T10:00:00.000Z').getTime();
    const ended = { id: 's1', direction: 'inbound', remoteIdentity: '1001 <1001>', status: 'ended', endReason: 'Caller hung up', answeredAt, muted: false, held: false };
    const ws = (sip) => createElement(InteractionWorkspace, {
      result: correlate({ esl: null, sip, phoneSignedIn: true }), phone: makePhone({ call: sip }), agentStatus: 'Available',
    });
    render(ws(ended));
    const text = () => q('section[aria-label="Call ended"]').textContent;
    expect(text()).toContain('00:30');
    vi.setSystemTime(new Date('2026-12-18T10:01:30.000Z'));
    render(ws({ ...ended }));
    expect(text()).toContain('00:30');
    expect(text()).not.toContain('01:30');
  });
});

describe('C6 — sign-in form is labelled and errors are announced', () => {
  it('labels are tied to the fields; a failed sign-in error has role="alert"', async () => {
    api.login.mockRejectedValueOnce(new Error('Invalid agent ID or PIN'));
    await act(async () => root.render(createElement(Login, { onLogin: vi.fn(), theme: THEME })));
    const labels = [...host.querySelectorAll('label')];
    const agentLabel = labels.find((l) => l.textContent === 'Agent ID');
    const pinLabel = labels.find((l) => l.textContent === 'PIN');
    const agentInput = document.getElementById(agentLabel.htmlFor);
    const pinInput = document.getElementById(pinLabel.htmlFor);
    expect(agentInput?.type).toBe('text');
    expect(pinInput?.type).toBe('password');
    expect(host.contains(agentInput) && host.contains(pinInput)).toBe(true);
    expect(q('[role="alert"]')).toBeNull();
    await act(async () => { q('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    const alert = q('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert.textContent).toContain('Invalid agent ID or PIN');
  });
});

describe('C4 follow-up — a handled callback request is not re-opened when the panels move across 1280 px', () => {
  const QUEUES = [{ name: 'support@default', display_name: 'Support', enabled: true, default_owner: 'queue', calling_hours: '09:00–18:00', time_zone: 'Asia/Riyadh' }];
  const PENDING = { call_uuid: 'c-1', queue_name: 'support@default', ani: '0501234567', caller_name: 'Customer A',
    answered_at: new Date().toISOString(), ended_at: new Date().toISOString(), wrapup: null,
    options: [{ code: 'RESOLVED', name: 'Resolved' }] };
  const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const form = () => q('form[aria-label="Schedule a callback"]');
  const link = () => [...host.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Schedule a callback for this caller');

  it('remount after the form opened → stays closed; a new request → opens again at either width', async () => {
    api.callbacks.mockResolvedValue({ queues: QUEUES, callbacks: [] });
    api.wrapups.mockResolvedValue({ calls: [PENDING] });
    const mm = stubMatchMedia(true);
    await act(async () => root.render(desk({ agent: { state: 'Waiting' } })));
    await flush();
    expect(form()).toBeNull();

    await act(async () => link().click());
    await flush();
    expect(form()).not.toBeNull();
    expect(q('aside form[aria-label="Schedule a callback"]')).not.toBeNull();

    mm.set(false); await flush();          // panels remount inline
    expect(q('aside')).toBeNull();
    expect(form()).toBeNull();
    mm.set(true); await flush();           // and back into the aside
    expect(form()).toBeNull();

    await act(async () => link().click()); // a NEW request (wide)
    await flush();
    expect(q('aside form[aria-label="Schedule a callback"]')).not.toBeNull();

    mm.set(false); await flush();
    expect(form()).toBeNull();
    await act(async () => link().click()); // a NEW request (narrow)
    await flush();
    expect(form()).not.toBeNull();
    expect(q('aside')).toBeNull();
  });
});
