/**
 * QM1 — Agent Desktop "My evaluations": list, detail, acknowledge, dispute (reason
 * required, once), rail count (desk load / idle only, never during a call) and no
 * recording player anywhere (owner decision 1: score and comments only).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { LayoutDashboard, ClipboardCheck } from 'lucide-react';

vi.mock('../../api/socket.js', () => ({ socket: { on: () => {}, off: () => {} } }));
const api = vi.hoisted(() => ({
  myEvaluations: null, myEvaluation: null, newEvaluationCount: null,
  acknowledgeEvaluation: null, disputeEvaluation: null,
  // used by other desk parts when the whole Desk is rendered
  callHistory: async () => ({ data: [] }), breakHistory: async () => ({ data: [] }),
  wrapups: async () => ({ calls: [] }), colleagues: async () => ({ colleagues: [] }),
  callerHistory: async () => ({ calls_30d: 0, calls: [] }), callbacks: async () => ({ callbacks: [], queues: [] }),
}));
vi.mock('../../api/client.js', () => ({ api }));

const { default: QualityPage } = await import('../QualityPage.jsx');
const { useNewEvaluationCount, _resetNewEvaluationCountCache } = await import('../useNewEvaluationCount.js');
const { default: AppShell } = await import('../../shell/AppShell.jsx');
const { default: Desk } = await import('../../workspace/Desk.jsx');
const h = await import('../quality.js');

let host; let root;
const render = async (el) => { await act(async () => root.render(el)); };
const flush = async () => { for (let i = 0; i < 5; i += 1) await act(async () => { await Promise.resolve(); }); };
const $ = (sel) => host.querySelector(sel);
const $$ = (sel) => [...host.querySelectorAll(sel)];
const btn = (text) => $$('button').find((b) => b.textContent.trim() === text);
const click = (el) => act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const setValue = (el, v) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});

const ROWS = [
  { id: 41, callUuid: 'u41', queue: 'SAPAPPS', callStartedAt: '2026-12-12T09:58:00Z', score: 64, criticalFail: false,
    status: 'submitted', evaluatorName: 'priya', formName: 'Service call standard', version: 2, submittedAt: '2026-12-12T11:05:00Z', isNew: true },
  { id: 40, callUuid: 'u40', queue: 'ComputerCommunication', callStartedAt: '2026-12-10T15:21:00Z', score: 86, criticalFail: false,
    status: 'acknowledged', evaluatorName: 'priya', formName: 'Service call standard', version: 2, submittedAt: '2026-12-10T16:00:00Z', isNew: false },
  { id: 39, callUuid: 'u39', queue: 'SAPAPPS', callStartedAt: '2026-12-06T11:02:00Z', score: 0, criticalFail: true,
    status: 'dispute_answered', evaluatorName: 'admin', formName: 'Service call standard', version: 1, submittedAt: '2026-12-06T12:00:00Z', isNew: false },
  { id: 38, callUuid: 'u38', queue: 'SAPAPPS', callStartedAt: '2026-12-05T11:02:00Z', score: 72, criticalFail: false,
    status: 'disputed', evaluatorName: 'priya', formName: 'Service call standard', version: 1, submittedAt: '2026-12-05T12:00:00Z', isNew: false },
];
const LIST = { data: ROWS, page: 1, limit: 20, total: 4, newCount: 1, average30d: { score: 74.5, count: 4 } };

function detailOf(row, extra = {}) {
  return {
    ...row, ani: '+91 98•• ••• 412', callerName: null, wouldHaveBeen: row.criticalFail ? 74 : null,
    overallComment: 'Solved the issue, but the first transaction code was wrong.',
    acknowledgedAt: row.status === 'acknowledged' ? '2026-12-11T08:00:00Z' : null,
    sections: [
      { id: 's1', title: 'Greeting and identification', weight: 20, score: 100, questions: [
        { questionId: 'q1', text: "Verified the caller's identity", type: 'yes_no', maxPoints: null, critical: true, value: 'yes', comment: null, timestampSec: null },
      ] },
      { id: 's2', title: 'Resolution', weight: 80, score: 55, questions: [
        { questionId: 'q2', text: 'Gave correct, complete information', type: 'points', maxPoints: 10, critical: false, value: 5, comment: 'Wrong SAP transaction code given first', timestampSec: 130 },
        { questionId: 'q3', text: 'Logged a ticket in the right SAP category', type: 'yes_no', maxPoints: null, critical: false, value: 'no', comment: 'Used "General"', timestampSec: null },
        { questionId: 'q4', text: 'Understood the problem', type: 'scale', maxPoints: null, critical: false, value: 4, comment: null, timestampSec: null },
        { questionId: 'q5', text: 'Offered a callback', type: 'yes_no', maxPoints: null, critical: false, value: 'na', comment: null, timestampSec: null },
      ] },
    ],
    dispute: null,
    canAcknowledge: row.status === 'submitted', canDispute: row.status === 'submitted',
    ...extra,
  };
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.setItem('agent_ring_alert_asked', '1');
  _resetNewEvaluationCountCache();
  api.myEvaluations = vi.fn(async () => LIST);
  api.myEvaluation = vi.fn(async (id) => detailOf(ROWS.find((r) => r.id === Number(id))));
  api.newEvaluationCount = vi.fn(async () => ({ count: 1 }));
  api.acknowledgeEvaluation = vi.fn();
  api.disputeEvaluation = vi.fn();
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('helpers', () => {
  it('status labels and tones', () => {
    expect(h.statusInfo('submitted')).toEqual({ label: 'New', tone: 'busy' });
    expect(h.statusInfo('acknowledged').label).toBe('Acknowledged');
    expect(h.statusInfo('disputed').label).toBe('Disputed');
    expect(h.statusInfo('dispute_answered').label).toBe('Dispute answered');
  });
  it('score colour bands 85 / 70 and critical fail', () => {
    expect(h.scoreInfo(85, false)).toEqual({ label: '85 %', tone: 'ok' });
    expect(h.scoreInfo(84.99, false).tone).toBe('neutral');
    expect(h.scoreInfo(70, false).tone).toBe('neutral');
    expect(h.scoreInfo(69.99, false).tone).toBe('warn');
    expect(h.scoreInfo(0, true)).toEqual({ label: 'Critical fail', tone: 'error' });
    expect(h.scoreInfo(null, false).label).toBe('No score');
  });
  it('answers, offsets, masking, dispute reason', () => {
    expect(h.answerLabel({ type: 'yes_no', value: 'yes' })).toBe('Yes');
    expect(h.answerLabel({ type: 'yes_no', value: 'na' })).toBe('N/A');
    expect(h.answerLabel({ type: 'scale', value: 4 })).toBe('4 of 5');
    expect(h.answerLabel({ type: 'points', value: 5, maxPoints: 10 })).toBe('5 of 10');
    expect(h.formatOffset(130)).toBe('2:10');
    expect(h.formatOffset(3725)).toBe('1:02:05');
    expect(h.formatOffset(null)).toBeNull();
    expect(h.maskNumber).toBeUndefined();   // the server masks; the desk never masks again
    expect(h.disputeTime({ disputedAt: '2026-12-13T08:00:00Z', dispute: { createdAt: '2026-12-01T08:00:00Z' } })).toBe('2026-12-13T08:00:00Z');
    expect(h.disputeTime({ disputedAt: null, dispute: { createdAt: '2026-12-01T08:00:00Z' } })).toBe('2026-12-01T08:00:00Z');
    expect(h.disputeTime({ dispute: null })).toBeNull();
    expect(h.disputeReasonError('')).toMatch(/reason is required/);
    expect(h.disputeReasonError('   ')).toMatch(/reason is required/);
    expect(h.disputeReasonError('x'.repeat(2001))).toMatch(/2000/);
    expect(h.disputeReasonError('Category did not exist yet')).toBeNull();
    expect(h.disputeOutcomeLabel({ reply: 'ok', outcome: 'change_score', oldScore: 64, newScore: 80 })).toBe('Score changed from 64 % to 80 %');
    expect(h.disputeOutcomeLabel({ reply: 'no', outcome: 'score_stays' })).toBe('Score stays');
  });
});

describe('QualityPage list and detail', () => {
  it('lists evaluations with score and status, average, and opens the newest new one', async () => {
    const onNewCount = vi.fn();
    await render(createElement(QualityPage, { onNewCount }));
    await flush();
    expect(api.myEvaluations).toHaveBeenCalledWith({ page: 1, limit: 20 });
    expect(host.textContent).toContain('average 74.5 % · last 30 days');
    const rows = $$('[data-evaluation-row]');
    expect(rows).toHaveLength(4);
    expect(rows[0].textContent).toContain('SAPAPPS');
    expect(rows[0].textContent).toContain('64 %');
    expect(rows[0].textContent).toContain('New');
    expect(rows[1].textContent).toContain('Acknowledged');
    expect(rows[2].textContent).toContain('Critical fail');
    expect(rows[2].textContent).toContain('Dispute answered');
    expect(rows[3].textContent).toContain('Disputed');
    expect(onNewCount).toHaveBeenCalledWith(1);
    // detail of the new one
    expect(api.myEvaluation).toHaveBeenCalledWith(41);
    expect(rows[0].getAttribute('aria-current')).toBe('true');
    expect(host.textContent).toContain('Scored by priya');
    expect(host.textContent).toContain('Service call standard v2');
    expect(host.textContent).toContain('Solved the issue');
    // shown exactly as the server sent it (already masked), not masked a second time
    expect(host.textContent).toContain('caller +91 98•• ••• 412');
    expect(host.textContent).toContain('5 of 10');
    expect(host.textContent).toContain('at 2:10');
    expect(host.textContent).toContain('4 of 5');
    expect(host.textContent).toContain('N/A');
    expect(btn('Acknowledge')).toBeTruthy();
    expect(btn('Dispute')).toBeTruthy();
  });

  it('selecting another row loads its detail; critical fail explains the would-have-been score', async () => {
    await render(createElement(QualityPage, {}));
    await flush();
    await click($('[data-evaluation-row="39"]'));
    await flush();
    expect(api.myEvaluation).toHaveBeenLastCalledWith(39);
    expect(host.textContent).toContain('Critical fail: a must-pass question was answered No');
    expect(host.textContent).toContain('would have been 74 %');
    // not actionable any more: no buttons, no reason box
    expect(btn('Acknowledge')).toBeUndefined();
    expect(btn('Dispute')).toBeUndefined();
    expect($('textarea')).toBeNull();
  });

  it('shows an answered dispute with its outcome', async () => {
    api.myEvaluation = vi.fn(async () => detailOf(ROWS[2], {
      disputedAt: '2026-12-06T13:30:00Z',
      dispute: { reason: 'Should be N/A', createdAt: '2026-12-01T13:00:00Z', reply: 'Checked the call, agreed.',
        outcome: 'change_score', repliedAt: '2026-12-07T09:00:00Z', oldScore: 0, newScore: 80 },
    }));
    api.myEvaluations = vi.fn(async () => ({ ...LIST, data: [ROWS[2]], total: 1, newCount: 0 }));
    await render(createElement(QualityPage, {}));
    await flush();
    expect(host.textContent).toContain(`Your dispute · ${h.shortWhen('2026-12-06T13:30:00Z')}`);   // disputedAt wins
    expect(host.textContent).toContain('Should be N/A');
    expect(host.textContent).toContain('Checked the call, agreed.');
    expect(host.textContent).toContain('Score changed from 0 % to 80 %');
  });

  it('empty list explains what will appear', async () => {
    api.myEvaluations = vi.fn(async () => ({ data: [], page: 1, limit: 20, total: 0, newCount: 0, average30d: { score: null, count: 0 } }));
    await render(createElement(QualityPage, {}));
    await flush();
    expect(host.textContent).toContain('No evaluations yet');
    expect(host.textContent).toContain('no scores in the last 30 days');
    expect(api.myEvaluation).not.toHaveBeenCalled();
  });

  it('list error is shown in words', async () => {
    api.myEvaluations = vi.fn(async () => { throw new Error('Too many requests. Try again shortly.'); });
    await render(createElement(QualityPage, {}));
    await flush();
    expect($('[role="alert"]').textContent).toContain('Too many requests');
  });
});

describe('Acknowledge and dispute', () => {
  it('acknowledge updates the status and lowers the new count', async () => {
    const onNewCount = vi.fn();
    api.acknowledgeEvaluation = vi.fn(async () => detailOf({ ...ROWS[0], status: 'acknowledged', isNew: false },
      { acknowledgedAt: '2026-12-13T08:00:00Z', canAcknowledge: false, canDispute: false }));
    await render(createElement(QualityPage, { onNewCount }));
    await flush();
    await click(btn('Acknowledge'));
    await flush();
    expect(api.acknowledgeEvaluation).toHaveBeenCalledWith(41);
    expect($('[data-evaluation-row="41"]').textContent).toContain('Acknowledged');
    expect($('[data-evaluation-row="41"]').textContent).not.toContain('New');
    expect(host.textContent).toContain('You acknowledged this on');
    expect(btn('Acknowledge')).toBeUndefined();
    expect(btn('Dispute')).toBeUndefined();
    expect(onNewCount).toHaveBeenLastCalledWith(0);
  });

  it('dispute without a reason is refused in the browser (empty and spaces)', async () => {
    await render(createElement(QualityPage, {}));
    await flush();
    await click(btn('Dispute'));
    expect(api.disputeEvaluation).not.toHaveBeenCalled();
    const ta = $('textarea');
    expect(ta.getAttribute('aria-invalid')).toBe('true');
    expect(host.textContent).toContain('A reason is required to dispute');
    expect(document.activeElement).toBe(ta);
    await setValue(ta, '    ');
    await click(btn('Dispute'));
    expect(api.disputeEvaluation).not.toHaveBeenCalled();
    expect(ta.getAttribute('maxlength')).toBe('2000');
  });

  it('dispute with a reason sends the trimmed reason once and shows Disputed', async () => {
    const onNewCount = vi.fn();
    api.disputeEvaluation = vi.fn(async (id, reason) => detailOf({ ...ROWS[0], status: 'disputed', isNew: false }, {
      dispute: { reason, createdAt: '2026-12-13T08:00:00Z', reply: null, outcome: null, repliedAt: null, oldScore: null, newScore: null },
      canAcknowledge: false, canDispute: false,
    }));
    await render(createElement(QualityPage, { onNewCount }));
    await flush();
    await setValue($('textarea'), '  The category was not in SAP yet, so this should be N/A.  ');
    await click(btn('Dispute'));
    await flush();
    expect(api.disputeEvaluation).toHaveBeenCalledTimes(1);
    expect(api.disputeEvaluation).toHaveBeenCalledWith(41, 'The category was not in SAP yet, so this should be N/A.');
    expect($('[data-evaluation-row="41"]').textContent).toContain('Disputed');
    expect(host.textContent).toContain("Waiting for a supervisor's reply");
    // no disputedAt in this answer: falls back to the dispute's own time
    expect(host.textContent).toContain(`Your dispute · ${h.shortWhen('2026-12-13T08:00:00Z')}`);
    expect(btn('Dispute')).toBeUndefined();   // only once
    expect($('textarea')).toBeNull();
    expect(onNewCount).toHaveBeenLastCalledWith(0);
  });

  it('server refusal (already disputed) is shown and nothing changes', async () => {
    api.disputeEvaluation = vi.fn(async () => { const e = new Error('You can dispute an evaluation only once'); e.status = 409; e.code = 'DISPUTE_EXISTS'; throw e; });
    await render(createElement(QualityPage, {}));
    await flush();
    await setValue($('textarea'), 'Reason');
    await click(btn('Dispute'));
    await flush();
    expect(host.textContent).toContain('You can dispute an evaluation only once');
    expect($('[data-evaluation-row="41"]').textContent).toContain('New');
  });
});

describe('no recording on the desk (decision 1)', () => {
  it('renders no audio/video player, play button or recording link in list or any detail', async () => {
    await render(createElement(QualityPage, {}));
    await flush();
    for (const id of [41, 40, 39, 38]) {
      await click($(`[data-evaluation-row="${id}"]`));
      await flush();
      expect($$('audio, video, source, iframe, object, embed')).toHaveLength(0);
      expect($$('a[href]')).toHaveLength(0);
      const labels = $$('button').map((b) => `${b.textContent} ${b.getAttribute('aria-label') || ''}`.toLowerCase());
      expect(labels.some((l) => /play|listen|recording|download/.test(l))).toBe(false);
    }
    // only own-evaluation endpoints are used; nothing about recordings
    const called = Object.entries(api).filter(([, f]) => f?.mock?.calls?.length).map(([k]) => k);
    expect(called.every((k) => !/record/i.test(k))).toBe(true);
    expect(host.textContent).toContain('Listening to the call is not available on the desk yet');
  });
});

describe('rail count', () => {
  const Icon = () => null;
  it('AppShell shows the count on the Quality item with words for screen readers; hidden at 0', async () => {
    const shell = (badge) => createElement(AppShell, {
      agent: { full_name: 'A' }, lamps: [], theme: { isDark: false, toggle: () => {} }, onLogout: () => {},
      nav: [{ key: 'dashboard', label: 'Workspace', Icon }, { key: 'quality', label: 'Quality', Icon, badge, badgeLabel: (c) => `${c} new evaluations` }],
      activeView: 'dashboard', onNavigate: () => {},
    });
    await render(shell(3));
    expect($('[data-nav-badge="quality"]').textContent).toBe('3');
    expect($$('nav button')[1].textContent).toContain('3 new evaluations');
    await render(shell(0));
    expect($('[data-nav-badge="quality"]')).toBeNull();
  });

  function Probe({ busy, out }) {
    const c = useNewEvaluationCount({ busy });
    out.count = c.count;
    out.renders = (out.renders || 0) + 1;
    return null;
  }

  it('asks once on load, never while busy, and applies a late answer only when idle', async () => {
    let resolve;
    api.newEvaluationCount = vi.fn(() => new Promise((r) => { resolve = r; }));
    const out = {};
    await render(createElement(Probe, { busy: false, out }));
    expect(api.newEvaluationCount).toHaveBeenCalledTimes(1);
    // a call starts before the answer arrives
    await render(createElement(Probe, { busy: true, out }));
    const rendersInCall = out.renders;
    await act(async () => { resolve({ count: 2 }); });
    await flush();
    expect(out.renders).toBe(rendersInCall);   // no re-render during the call
    expect(out.count).toBeNull();
    // call ends: the kept answer is shown; within the gap no new request
    await render(createElement(Probe, { busy: false, out }));
    await flush();
    expect(out.count).toBe(2);
    expect(api.newEvaluationCount).toHaveBeenCalledTimes(1);
  });

  it('busy from the start: no request until idle; a second mount reuses the answer (no storm)', async () => {
    const out = {};
    await render(createElement(Probe, { busy: true, out }));
    await flush();
    expect(api.newEvaluationCount).not.toHaveBeenCalled();
    await render(createElement(Probe, { busy: false, out }));
    await flush();
    expect(api.newEvaluationCount).toHaveBeenCalledTimes(1);
    expect(out.count).toBe(1);
    act(() => root.unmount());
    root = createRoot(host);
    const out2 = {};
    await render(createElement(Probe, { busy: false, out: out2 }));
    await flush();
    expect(api.newEvaluationCount).toHaveBeenCalledTimes(1);
    expect(out2.count).toBe(1);
  });

  it('server error leaves no badge and is not retried in a loop', async () => {
    api.newEvaluationCount = vi.fn(async () => { throw new Error('HTTP 500'); });
    const out = {};
    await render(createElement(Probe, { busy: false, out }));
    await flush();
    await render(createElement(Probe, { busy: true, out }));
    await render(createElement(Probe, { busy: false, out }));
    await flush();
    expect(api.newEvaluationCount).toHaveBeenCalledTimes(1);
    expect(out.count).toBeNull();
  });
});

describe('Desk wiring', () => {
  const NAV = [
    { key: 'dashboard', label: 'Workspace', Icon: LayoutDashboard },
    { key: 'quality', label: 'Quality', Icon: ClipboardCheck },
  ];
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
  const desk = (phone, view = 'dashboard') => createElement(Desk, {
    phone, theme: { isDark: false, toggle: () => {} }, nav: NAV,
    data: {
      agent: { agent_id: 'alice', full_name: 'Alice', status: 'Available' }, agentStatus: 'Available', view,
      queues: [], perf: null, perfLoading: false, callState: null, apiOk: true, socketUp: true, eslConn: true,
      breakCodes: [], currentBreakCfg: null, toast: null, recentCalls: [], recentLoading: false,
      dialRequest: null, webrtcAllowed: true, serverPhone: 'online',
    },
    actions: { setView: vi.fn(), setToast: vi.fn(), setDialRequest: vi.fn(), onLogout: vi.fn(), onStatusChange: vi.fn(), onReturnFromBreak: vi.fn() },
  });

  it('during a call the count is not requested; after the call it is, and the rail shows it', async () => {
    api.newEvaluationCount = vi.fn(async () => ({ count: 2 }));
    const talking = { id: 's1', direction: 'inbound', remoteIdentity: '0501234567 <0501234567>', status: 'active', muted: false, held: false, answeredAt: new Date().toISOString() };
    await render(desk(makePhone(talking)));
    await flush();
    expect(api.newEvaluationCount).not.toHaveBeenCalled();
    expect($('[data-nav-badge="quality"]')).toBeNull();
    await render(desk(makePhone(null)));
    await flush();
    expect(api.newEvaluationCount).toHaveBeenCalledTimes(1);
    expect($('[data-nav-badge="quality"]').textContent).toBe('2');
    // the Quality page is not loaded until opened
    expect(api.myEvaluations).not.toHaveBeenCalled();
  });

  it('opening Quality lazy-loads the page, which reports the exact count to the rail', async () => {
    api.newEvaluationCount = vi.fn(async () => ({ count: 5 }));
    await render(desk(makePhone(null), 'quality'));
    await flush();
    await flush();
    expect(api.myEvaluations).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('My evaluations');
    expect($('[data-nav-badge="quality"]').textContent).toBe('1');
  });
});
