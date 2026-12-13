/**
 * QM1 quality scoring — admin portal screens: Quality forms list + builder, Call History Score
 * column, Evaluate call, evaluation detail with dispute reply, Quality report, the "Evaluate calls"
 * permission and the sidebar gating. Fake API only (no backend, no lab).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { MOCK_DEF, MOCK_ANSWERS } from '../../test/qmFixtures.js';

const m = vi.hoisted(() => ({
  user: { id: 1, role: 'admin', username: 'admin', permissions: [] },
  forms: vi.fn(), form: vi.fn(), formVersion: vi.fn(), createForm: vi.fn(), updateForm: vi.fn(), publishForm: vi.fn(),
  discardDraft: vi.fn(), retireForm: vi.fn(), deleteForm: vi.fn(), call: vi.fn(), evaluations: vi.fn(), evaluation: vi.fn(),
  createEvaluation: vi.fn(), updateEvaluation: vi.fn(), deleteEvaluation: vi.fn(), replyDispute: vi.fn(),
  report: vi.fn(), exportReport: vi.fn(),
  queues: vi.fn(), agents: vi.fn(), callHistory: vi.fn(), ticket: vi.fn(),
  users: vi.fn(), updatePermissions: vi.fn(),
}));
vi.mock('../../api/client.js', () => ({
  Quality: {
    forms: m.forms, form: m.form, formVersion: m.formVersion, createForm: m.createForm, updateForm: m.updateForm,
    publishForm: m.publishForm, discardDraft: m.discardDraft, retireForm: m.retireForm, deleteForm: m.deleteForm,
    call: m.call, evaluations: m.evaluations, evaluation: m.evaluation, createEvaluation: m.createEvaluation,
    updateEvaluation: m.updateEvaluation, deleteEvaluation: m.deleteEvaluation, replyDispute: m.replyDispute,
    report: m.report, exportReport: m.exportReport,
  },
  Queues: { list: m.queues },
  Agents: { list: m.agents },
  Reports: { callHistory: m.callHistory },
  Recordings: { ticket: m.ticket, setHold: vi.fn() },
  Users: { list: m.users, updatePermissions: m.updatePermissions, queues: vi.fn(), setQueues: vi.fn(), update: vi.fn(),
    setMonitorExtension: vi.fn(), create: vi.fn(), remove: vi.fn(), resetPassword: vi.fn() },
}));
vi.mock('../../hooks/useAuth.js', () => ({ useAuth: () => ({ user: m.user, isAuth: true }) }));

const { default: QualityForms } = await import('../quality/QualityForms.jsx');
const { default: QualityFormBuilder } = await import('../quality/QualityFormBuilder.jsx');
const { default: EvaluateCall } = await import('../quality/EvaluateCall.jsx');
const { default: EvaluationDetail } = await import('../quality/EvaluationDetail.jsx');
const { default: QualityReport, reportParams } = await import('../quality/QualityReport.jsx');
const { default: CallHistoryReport } = await import('../reports/CallHistoryReport.jsx');
const { default: UserManagement } = await import('../UserManagement.jsx');
const { default: Sidebar } = await import('../../components/layout/Sidebar.jsx');
const { scoreEvaluation, saveFile } = await import('../../lib/quality.js');
const { guardPrompt, UNSAVED_MESSAGE } = await import('../../hooks/useUnsavedGuard.js');

let host; let root;
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const click = async (el) => { if (!el) throw new Error('element not found'); await act(async () => { el.click(); }); await flush(); };
const text = () => document.body.textContent;
const button = (t, scope = document) => [...scope.querySelectorAll('button')].find((b) => b.textContent.trim() === t);
const link = (t, scope = document) => [...scope.querySelectorAll('a')].find((a) => a.textContent.trim() === t);
const byLabel = (l, scope = document) => scope.querySelector(`[aria-label="${l}"]`);
const setValue = async (el, v) => {
  if (!el) throw new Error('field not found');
  await act(async () => {
    const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
  await flush();
};

function Where() { const l = useLocation(); return createElement('p', { 'data-testid': 'where' }, `${l.pathname}${l.search}`); }
const where = () => document.querySelector('[data-testid="where"]')?.textContent;
async function renderAt(url, routes) {
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: [url] },
    createElement(Routes, null,
      ...routes.map(([p, C]) => createElement(Route, { key: p, path: p, element: createElement(C) })),
      createElement(Route, { key: '*', path: '*', element: createElement(Where) })))));
  await flush();
}

const Q = Object.fromEntries(MOCK_DEF.sections.flatMap((s) => s.questions).map((q) => [q.id, q.text]));
const group = (qid, scope = document) => scope.querySelector(`[role="group"][aria-label="Answer: ${Q[qid]}"]`);
const pick = (qid, label, scope = document) => click(button(label, group(qid, scope)));
async function answerMock(scope = document) {
  for (const a of MOCK_ANSWERS) {
    if (a.questionId === 'q4') await setValue(scope.querySelector(`input[aria-label="Answer: ${Q.q4}"]`), String(a.value));
    else await pick(a.questionId, a.value === 'yes' ? 'Yes' : a.value === 'no' ? 'No' : a.value === 'na' ? 'N/A' : String(a.value), scope);
  }
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  for (const f of Object.values(m)) if (typeof f === 'function') f.mockReset?.();
  m.user = { id: 1, role: 'admin', username: 'admin', permissions: [] };
  m.queues.mockResolvedValue([{ id: 2, name: 'ComputerCommunication', display_name: 'ComputerCommunication' }, { id: 4, name: 'SAPAPPS', display_name: 'SAPAPPS' }]);
  m.agents.mockResolvedValue([{ agent_id: '1004', full_name: 'Anil K' }]);
  m.forms.mockResolvedValue({ data: [] });
  host = document.createElement('div'); document.body.appendChild(host);
  root = createRoot(host);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});
afterEach(() => { act(() => root.unmount()); host.remove(); document.body.innerHTML = ''; vi.restoreAllMocks(); });

// ── Sidebar and permission ────────────────────────────────────────────────────
describe('sidebar gating and the "Evaluate calls" permission', () => {
  const links = () => [...document.querySelectorAll('aside a')].map((a) => a.textContent.trim());
  it('admin sees Quality forms and Quality; view_reports supervisor only Quality; evaluate-only supervisor neither', async () => {
    await renderAt('/', [['/', Sidebar]]);
    expect(links()).toEqual(expect.arrayContaining(['Quality forms', 'Quality']));
    act(() => root.unmount()); root = createRoot(host);
    m.user = { id: 2, role: 'supervisor', username: 'priya', permissions: ['view_reports', 'evaluate_calls'] };
    await renderAt('/', [['/', Sidebar]]);
    expect(links()).toContain('Quality');
    expect(links()).not.toContain('Quality forms');
    act(() => root.unmount()); root = createRoot(host);
    m.user = { id: 3, role: 'supervisor', username: 'sam', permissions: ['evaluate_calls'] };
    await renderAt('/', [['/', Sidebar]]);
    expect(links()).not.toContain('Quality');
    expect(links()).not.toContain('Quality forms');
  });

  it('user permission editor offers "Evaluate calls" and saves evaluate_calls', async () => {
    m.users.mockResolvedValue([{ id: 7, username: 'priya', role: 'supervisor', permissions: [], created_at: '2026-01-01T00:00:00Z' }]);
    m.updatePermissions.mockResolvedValue({ id: 7, username: 'priya', role: 'supervisor', permissions: ['evaluate_calls'] });
    await renderAt('/', [['/', UserManagement]]);
    await click(document.querySelector('button[title="Permissions"]'));
    const row = [...document.querySelectorAll('label')].find((l) => l.textContent.startsWith('Evaluate calls'));
    expect(row.textContent).toContain('never their own calls');
    await click(row.querySelector('input[type="checkbox"]'));
    await click(button('Save Permissions'));
    expect(m.updatePermissions).toHaveBeenCalledWith(7, ['evaluate_calls']);
  });
});

// ── Screen 1: forms list ──────────────────────────────────────────────────────
const FORMS = [
  { id: 3, name: 'Service call standard', isDefault: true, status: 'published', currentVersion: { id: 11, version: 3 }, draftVersion: { id: 12, version: 4 },
    queues: [{ id: 2, name: 'ComputerCommunication' }], questionCount: 7, criticalCount: 1, scoredCount: 112 },
  { id: 5, name: 'SAP application support', isDefault: false, status: 'draft', currentVersion: null, draftVersion: { id: 20, version: 1 },
    queues: [], questionCount: 9, criticalCount: 1, scoredCount: 0 },
  { id: 6, name: 'Helpdesk 2025 (old)', isDefault: false, status: 'retired', currentVersion: { id: 2, version: 2 }, draftVersion: null,
    queues: [], questionCount: 5, criticalCount: 0, scoredCount: 340 },
];

describe('Quality forms list', () => {
  it('shows use, versions, scored count ("—" before publishing) and status', async () => {
    m.forms.mockResolvedValue({ data: FORMS });
    await renderAt('/quality-forms', [['/quality-forms', QualityForms]]);
    const rows = [...document.querySelectorAll('tbody tr')].map((r) => r.textContent);
    expect(rows[0]).toContain('7 questions · 1 critical');
    expect(rows[0]).toContain('Default'); expect(rows[0]).toContain('ComputerCommunication');
    expect(rows[0]).toContain('v3'); expect(rows[0]).toContain('v4 draft'); expect(rows[0]).toContain('112'); expect(rows[0]).toContain('Published');
    expect(rows[1]).toContain('— not assigned yet'); expect(rows[1]).toMatch(/v1 draft—Draft$/);
    expect(rows[2]).toContain('340'); expect(rows[2]).toContain('Retired');
  });

  it('New form asks for a name, creates the form and opens the builder', async () => {
    m.createForm.mockResolvedValue({ id: 9, name: 'Radio paging request' });
    await renderAt('/quality-forms', [['/quality-forms', QualityForms]]);
    expect(text()).toContain('No quality forms yet');
    await click(button('New form'));
    await click(button('Create and edit'));
    expect(text()).toContain('Give the form a name.');
    expect(m.createForm).not.toHaveBeenCalled();
    await setValue(byLabel('Name of the new form'), 'Radio paging request');
    await click(button('Create and edit'));
    expect(m.createForm).toHaveBeenCalledWith({ name: 'Radio paging request' });
    expect(where()).toBe('/quality-forms/9');
  });
});

// ── Screen 2: builder ─────────────────────────────────────────────────────────
const withWeights = (ws) => ({ sections: MOCK_DEF.sections.map((s, i) => ({ ...s, weight: ws[i] })) });
const DETAIL = {
  ...FORMS[0],
  draft: { id: 12, version: 4, definition: withWeights([20, 40, 30]) },
  published: { id: 11, version: 3, definition: MOCK_DEF, publishedAt: '2026-12-01T10:00:00Z', publishedBy: 'admin' },
  versions: [{ id: 11, version: 3, publishedAt: '2026-12-01T10:00:00Z', publishedBy: 'admin', scoredCount: 112 }],
};
const builderAt = () => renderAt('/quality-forms/3', [['/quality-forms/:id', QualityFormBuilder]]);

describe('Quality form builder', () => {
  it('Publish stays disabled until the weights add up to 100; then saves the draft and publishes', async () => {
    m.form.mockResolvedValue(DETAIL);
    m.updateForm.mockImplementation(async (id, p) => ({ ...DETAIL, draft: { ...DETAIL.draft, definition: p.definition } }));
    m.publishForm.mockResolvedValue({ ...DETAIL, draft: null, currentVersion: { id: 12, version: 4 }, published: { ...DETAIL.published, version: 4 } });
    await builderAt();
    expect(text()).toContain('v3 is live and stays live until you publish');
    expect(document.querySelector('[data-testid="weight-sum"]').textContent).toContain('90 %');
    expect(button('Publish v4').disabled).toBe(true);
    expect(text()).toContain('Weights add up to 90 %, not 100 %.');
    await setValue(byLabel('Section B weight'), '50');
    expect(document.querySelector('[data-testid="weight-sum"]').textContent).toContain('100 % ✓');
    expect(button('Publish v4').disabled).toBe(false);
    await click(button('Publish v4'));
    expect(m.updateForm).toHaveBeenCalledTimes(1);
    const [id, payload] = m.updateForm.mock.calls[0];
    expect(id).toBe(3);
    expect(payload.queueIds).toBeUndefined();                     // only the definition changed
    expect(payload.definition.sections.map((s) => s.weight)).toEqual([20, 50, 30]);
    expect(payload.definition.sections[0].questions[1]).toEqual({ id: 'q2', text: Q.q2, help: MOCK_DEF.sections[0].questions[1].help,
      type: 'yes_no', allowNa: false, critical: true });
    expect(m.publishForm).toHaveBeenCalledWith(3);
    expect(text()).toContain('Published v4.');
  });

  it('critical turns N/A off; only Yes / No questions can be critical; a blank question blocks Save draft', async () => {
    m.form.mockResolvedValue(DETAIL);
    await builderAt();
    await click(byLabel(`Edit question: ${Q.q1}`));
    const allowNa = () => [...document.querySelectorAll('[role="switch"]')].find((s) => s.getAttribute('aria-label') === 'Allow N/A');
    expect(allowNa().getAttribute('aria-checked')).toBe('true');
    await click(byLabel(`Critical: ${Q.q1}`));
    expect(allowNa().getAttribute('aria-checked')).toBe('false');
    expect(allowNa().disabled).toBe(true);
    expect(text()).toContain('Critical questions must always be answered Yes or No.');
    expect(byLabel(`Critical: ${Q.q3}`).disabled).toBe(true);    // scale question
    // Add a question and leave it empty
    await click(button('Question', document.querySelectorAll('section[aria-label^="Section"]')[0]));
    await click(button('Save draft'));
    expect(text()).toContain('Section A, question 3: write the question.');
    expect(m.updateForm).not.toHaveBeenCalled();
  });

  it('Preview: click answers and watch the total (mockup example = 70 %); nothing is saved', async () => {
    m.form.mockResolvedValue({ ...DETAIL, draft: { ...DETAIL.draft, definition: MOCK_DEF } });
    await builderAt();
    await click(button('Preview'));
    const pv = document.querySelector('section[aria-label="Preview"]');
    expect(pv.textContent).toContain('nothing is saved');
    await answerMock(pv);
    expect(pv.querySelector('[data-testid="score-total"]').textContent).toBe('70 %');
    expect(pv.textContent).toContain('20 + 38.75 + 11.25 · 7 of 7 answered, 1 N/A');
    expect(m.updateForm).not.toHaveBeenCalled();
  });

  it('a retired form is read-only', async () => {
    m.form.mockResolvedValue({ ...FORMS[2], draft: null, published: { id: 2, version: 2, definition: MOCK_DEF }, versions: [] });
    await builderAt();
    expect(text()).toContain('This form is retired.');
    expect(button('Publish v3')).toBeUndefined();
    expect(button('Save draft')).toBeUndefined();
    expect(byLabel('Form name').disabled).toBe(true);
  });

  it('queues and default: change is saved without a new draft version', async () => {
    m.form.mockResolvedValue({ ...DETAIL, draft: null });
    m.updateForm.mockResolvedValue({ ...DETAIL, draft: null, queues: [{ id: 2, name: 'ComputerCommunication' }, { id: 4, name: 'SAPAPPS' }] });
    await builderAt();
    await setValue(byLabel('Add a queue'), '4');
    await click(byLabel('Remove Default'));
    await click(button('Save draft'));
    expect(m.updateForm).toHaveBeenCalledWith(3, { name: 'Service call standard', queueIds: [2, 4], isDefault: false });
  });
});

// ── Screen 3: Call History ────────────────────────────────────────────────────
const rec = { id: 1, durationSec: 252, sizeBytes: 1, legalHold: false, deleted: false };
const row = (uuid, quality, extra = {}) => ({ call_uuid: uuid, direction: 'inbound', ani: '1001', queue_name: 'SAPAPPS', agent_id: '1004',
  start_time: '2026-12-12T10:41:00Z', talk_seconds: 252, recording: rec, quality, ...extra });
const HISTORY = [
  row('u-1', { evaluation: null, canEvaluate: true, reason: null }),
  row('u-2', { evaluation: { id: 7, status: 'submitted', score: 88, criticalFail: false, evaluatorName: 'priya', mine: false }, canEvaluate: false, reason: 'already_scored' }),
  row('u-3', { evaluation: { id: 8, status: 'acknowledged', score: 0, criticalFail: true, evaluatorName: 'priya', mine: false }, canEvaluate: false, reason: 'already_scored' }),
  row('u-4', { evaluation: { id: 12, status: 'draft', score: null, criticalFail: false, evaluatorName: 'admin', mine: true }, canEvaluate: true, reason: null }),
  row('u-5', { evaluation: { id: 41, status: 'disputed', score: 64, criticalFail: false, evaluatorName: 'priya', mine: false }, canEvaluate: false, reason: 'already_scored' }),
  row('u-6', { evaluation: null, canEvaluate: true, reason: null }, { recording: null }),
  row('u-7', { evaluation: null, canEvaluate: false, reason: 'not_answered' }, { agent_id: null, recording: null }),
  row('u-8', { evaluation: null, canEvaluate: false, reason: 'own_call' }),
  row('u-9', null),
  row('u-10', { evaluation: { id: 50, status: 'draft', score: null, criticalFail: false, evaluatorName: 'mallory', mine: false }, canEvaluate: false, reason: 'draft_by_other' }),
];
describe('Call History — Score column', () => {
  const cell = (i) => document.querySelectorAll('tbody tr')[i].lastElementChild;
  it('shows Evaluate, scores, Draft/Continue, Disputed and the reason a call cannot be scored', async () => {
    m.callHistory.mockResolvedValue({ data: HISTORY, total: HISTORY.length });
    await renderAt('/reports/call-history', [['/reports/call-history', CallHistoryReport]]);
    expect([...document.querySelectorAll('thead th')].pop().textContent).toBe('Score');
    expect(link('Evaluate', cell(0)).className).toContain('btn-primary');
    expect(link('Evaluate', cell(0)).getAttribute('href')).toBe('/quality/calls/u-1');
    expect(cell(1).textContent).toBe('88 %priya');
    expect(cell(1).querySelector('a').getAttribute('href')).toBe('/quality/evaluations/7');
    expect(cell(2).textContent).toContain('Critical fail · 0 %');
    expect(cell(3).textContent).toContain('Draft');
    expect(link('Continue', cell(3)).getAttribute('href')).toBe('/quality/calls/u-4?evaluation=12');
    expect(cell(4).textContent).toBe('64 %Disputed');
    expect(link('Evaluate', cell(5)).className).toContain('btn-secondary');
    expect(cell(5).textContent).toContain('no recording');
    expect(cell(6).textContent).toBe('— not answered');
    expect(cell(7).textContent).toBe('— your own call');
    expect(cell(8).textContent).toBe('—');
    expect(cell(9).textContent).toBe('Draftsomeone else is scoring it');     // never the other evaluator's name
    expect(text()).toContain('Score “—” = the call cannot be scored');
    await click(link('Evaluate', cell(0)));
    expect(where()).toBe('/quality/calls/u-1');
  });

  it('Score filter sends evaluation=scored / unscored', async () => {
    m.callHistory.mockResolvedValue({ data: HISTORY, total: HISTORY.length });
    await renderAt('/reports/call-history', [['/reports/call-history', CallHistoryReport]]);
    expect(m.callHistory.mock.calls[0][0].evaluation).toBeUndefined();
    await setValue(byLabel('Score'), 'scored');
    expect(m.callHistory).toHaveBeenLastCalledWith(expect.objectContaining({ evaluation: 'scored', page: 1 }));
    m.callHistory.mockResolvedValue({ data: [], total: 0 });
    await setValue(byLabel('Score'), 'unscored');
    expect(m.callHistory).toHaveBeenLastCalledWith(expect.objectContaining({ evaluation: 'unscored' }));
    expect(text()).toContain('No unscored calls match the selected filters.');
  });
});

// ── Screen 4: Evaluate call ───────────────────────────────────────────────────
const CALL = {
  call: { callUuid: 'u-1', agentId: '1004', agentName: 'Anil K', queue: 'ComputerCommunication', ani: '+919800000412', callerName: null,
    startTime: '2026-12-12T10:41:00Z', endTime: '2026-12-12T10:45:30Z', waitSeconds: 18, talkSeconds: 252,
    outcomeName: 'Resolved', outcomeNotes: 'Laptop VPN reset, ticket INC-20418' },
  recording: { status: 'available', availableUntil: '2027-03-12T00:00:00Z' },
  canEvaluate: true, reason: null,
  suggestedForm: { formId: 3, name: 'Service call standard', versionId: 11, version: 3, source: 'queue', definition: MOCK_DEF },
  forms: [{ formId: 3, name: 'Service call standard', versionId: 11, version: 3 }, { formId: 4, name: 'Radio paging request', versionId: 15, version: 1 }],
  evaluations: [],
};
const evalAt = (url = '/quality/calls/u-1') => renderAt(url, [['/quality/calls/:callUuid', EvaluateCall]]);
const EV_BASE = {
  id: 41, callUuid: 'u-1', agentId: '1004', agentName: 'Anil K', queue: 'ComputerCommunication', callStartedAt: '2026-12-12T10:41:00Z',
  formId: 3, formName: 'Service call standard', version: 3, evaluatorName: 'admin', score: null, criticalFail: false,
  form: { id: 3, name: 'Service call standard', versionId: 11, version: 3, currentVersion: 3 }, evaluator: { id: 1, name: 'admin' },
  definition: MOCK_DEF, overallComment: '', answers: [], history: [], dispute: null, recording: CALL.recording,
  can: { edit: true, editNeedsReason: false, delete: true, reply: false },
};

describe('Evaluate call', () => {
  it('live total matches the mockup (70 %), and a critical No shows the critical-fail state', async () => {
    m.call.mockResolvedValue(CALL);
    await evalAt();
    expect(text()).toContain('Anil K');
    expect(text()).toContain('Resolved · “Laptop VPN reset, ticket INC-20418”');
    expect(text()).toContain('Queue form, chosen for you. You may pick another published form.');
    expect(document.querySelector('[data-testid="score-total"]').textContent).toBe('—');
    await answerMock();
    expect(document.querySelector('[data-testid="score-total"]').textContent).toBe('70 %');
    expect(text()).toContain('20 + 38.75 + 11.25 · 7 of 7 answered, 1 N/A');
    expect(text()).toContain('50 % · section 77.5 %');
    await pick('q2', 'No');
    const total = document.querySelector('[data-testid="score-total"]');
    expect(total.textContent).toBe('0 %');
    expect(total.className).toContain('text-danger');
    expect(text()).toContain('Critical fail');
    expect(text()).toContain(`"${Q.q2}" was No. Without that question the total would be 60 %.`);
  });

  it('Submit needs every answer and the overall comment; then saves and opens the evaluation', async () => {
    m.call.mockResolvedValue(CALL);
    m.createEvaluation.mockResolvedValue({ ...EV_BASE, status: 'submitted' });
    await evalAt();
    await click(button('Submit'));
    expect(text()).toContain('Answer every question (or N/A) before you submit: 7 still open.');
    await answerMock();
    await click(button('Submit'));
    expect(text()).toContain('Write an overall comment before you submit.');
    expect(m.createEvaluation).not.toHaveBeenCalled();
    await setValue(byLabel('Overall comment'), 'Good diagnosis and calm tone.');
    await click(button('Submit'));
    expect(m.createEvaluation).toHaveBeenCalledWith({
      callUuid: 'u-1', formId: 3, overallComment: 'Good diagnosis and calm tone.', submit: true,
      answers: MOCK_ANSWERS.map((a) => ({ questionId: a.questionId, value: a.value })),
    });
    expect(where()).toBe('/quality/evaluations/41');
  });

  it('Save draft creates, then updates the same draft; server errors show in plain words', async () => {
    m.call.mockResolvedValue(CALL);
    m.createEvaluation.mockResolvedValue({ ...EV_BASE, status: 'draft' });
    m.updateEvaluation.mockRejectedValueOnce({ response: { status: 409, data: { code: 'DRAFT_BY_OTHER', error: 'x' } } });
    await evalAt();
    await pick('q1', 'Yes');
    await click(button('Save draft'));
    expect(m.createEvaluation).toHaveBeenCalledWith(expect.objectContaining({ submit: false, answers: [{ questionId: 'q1', value: 'yes' }] }));
    expect(text()).toContain('Draft saved');
    await click(button('Save draft'));
    expect(m.updateEvaluation).toHaveBeenCalledWith(41, expect.objectContaining({ submit: false }));
    expect(text()).toContain('Someone else is already scoring this call with this form.');
  });

  it('player: "Add timestamp" puts the position on the comment, an amber mark appears and the draft carries it', async () => {
    m.call.mockResolvedValue(CALL);
    m.ticket.mockResolvedValue({ url: '/api/recordings/u-1/stream?t=tk' });
    m.createEvaluation.mockResolvedValue({ ...EV_BASE, status: 'draft' });
    await evalAt();
    const addBtn = () => button('Add timestamp', document.querySelector('[data-question="q4"]'));
    await click(byLabel(`Add a comment: ${Q.q4}`));
    expect(addBtn().disabled).toBe(true);                       // no player yet
    await click(button('Play recording'));
    expect(m.ticket).toHaveBeenCalledWith('u-1');
    // Quality pages do not know the hold state: no Legal hold switch; Download stays for admins.
    expect(document.querySelector('[role="switch"][aria-label="Legal hold"]')).toBeNull();
    expect(button('Download')).toBeDefined();
    const audio = document.querySelector('audio');
    Object.defineProperty(audio, 'duration', { value: 252, configurable: true });
    Object.defineProperty(audio, 'currentTime', { value: 84, writable: true, configurable: true });
    await act(async () => { audio.dispatchEvent(new Event('loadedmetadata')); audio.dispatchEvent(new Event('timeupdate')); });
    await flush();
    await click(addBtn());
    await setValue(byLabel(`Comment: ${Q.q4}`), 'Told the caller the reset takes 1 hour.');
    expect(document.querySelector('[data-question="q4"]').textContent).toContain('1:24');
    expect(byLabel('Jump to 1:24')).not.toBeNull();
    await click(button('Save draft'));
    expect(m.createEvaluation.mock.calls[0][0].answers).toEqual([
      { questionId: 'q4', value: null, comment: 'Told the caller the reset takes 1 hour.', timestampSec: 84 }]);
  });

  it('another published form can be picked', async () => {
    m.call.mockResolvedValue(CALL);
    const def = { sections: [{ id: 'r1', title: 'Paging', weight: 100, questions: [{ id: 'p1', text: 'Read back the paging message', type: 'yes_no', allowNa: false }] }] };
    m.formVersion.mockResolvedValue({ formId: 4, version: 1, name: 'Radio paging request', definition: def });
    await evalAt();
    await setValue(byLabel('Form'), '4');
    expect(m.formVersion).toHaveBeenCalledWith(4, 1);
    expect(text()).toContain('Read back the paging message');
    expect(text()).toContain('Chosen by you.');
  });

  it('own call / not scorable: no Submit, a plain reason', async () => {
    m.call.mockResolvedValue({ ...CALL, canEvaluate: false, reason: 'own_call', recording: { status: 'deleted', availableUntil: null } });
    await evalAt();
    expect(text()).toContain('This call cannot be scored by you: your own call.');
    expect(text()).toContain('recording no longer available');
    expect(button('Submit')).toBeUndefined();
  });

  it('continues an own draft (?evaluation=) and submits it with PUT', async () => {
    m.call.mockResolvedValue({ ...CALL, evaluations: [{ id: 12, status: 'draft', evaluatorName: 'admin' }] });
    m.evaluation.mockResolvedValue({ ...EV_BASE, id: 12, status: 'draft', overallComment: 'Fine',
      answers: MOCK_ANSWERS.map((a) => ({ ...a, comment: null, timestampSec: null })) });
    m.updateEvaluation.mockResolvedValue({ ...EV_BASE, id: 12, status: 'submitted' });
    await evalAt('/quality/calls/u-1?evaluation=12');
    expect(m.evaluation).toHaveBeenCalledWith('12');
    expect(document.querySelector('[data-testid="score-total"]').textContent).toBe('70 %');
    await click(button('Submit'));
    expect(m.updateEvaluation).toHaveBeenCalledWith(12, expect.objectContaining({ submit: true, overallComment: 'Fine' }));
    expect(where()).toBe('/quality/evaluations/12');
  });

  it('opens my own draft by the server "mine" flag, not by matching the evaluator name', async () => {
    m.evaluation.mockResolvedValue({ ...EV_BASE, id: 12, status: 'draft', overallComment: 'Fine',
      answers: MOCK_ANSWERS.map((a) => ({ ...a, comment: null, timestampSec: null })) });
    // Same name as the user but not mine (e.g. a renamed account): not opened.
    m.call.mockResolvedValue({ ...CALL, evaluations: [{ id: 12, status: 'draft', evaluatorName: 'admin', mine: false }] });
    await evalAt();
    expect(m.evaluation).not.toHaveBeenCalled();
    // mine: true opens it, whatever the name (fresh page).
    act(() => root.unmount()); root = createRoot(host);
    m.call.mockResolvedValue({ ...CALL, evaluations: [{ id: 12, status: 'draft', evaluatorName: 'someone', mine: true }] });
    await evalAt('/quality/calls/u-2');
    expect(m.evaluation).toHaveBeenCalledWith(12);
  });

  it('unsaved answers: leaving by a link asks first (no = stay); the tab close is guarded; after Save draft no question', async () => {
    m.call.mockResolvedValue(CALL);
    m.createEvaluation.mockResolvedValue({ ...EV_BASE, status: 'draft' });
    const ask = vi.spyOn(guardPrompt, 'confirm').mockReturnValue(false);
    await evalAt();
    const unload = () => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
    expect(unload()).toBe(false);                                   // nothing changed yet
    await pick('q1', 'Yes');
    expect(unload()).toBe(true);
    await click(link('Call History'));
    expect(ask).toHaveBeenCalledWith(UNSAVED_MESSAGE);
    expect(where()).toBeUndefined();                                // still on the evaluate page
    expect(button('Save draft')).toBeDefined();
    await click(button('Save draft'));
    ask.mockClear();
    expect(unload()).toBe(false);
    await click(link('Call History'));
    expect(ask).not.toHaveBeenCalled();
    expect(where()).toBe('/reports/call-history');
  });

  it('unsaved answers: yes leaves the page', async () => {
    m.call.mockResolvedValue(CALL);
    vi.spyOn(guardPrompt, 'confirm').mockReturnValue(true);
    await evalAt();
    await setValue(byLabel('Overall comment'), 'Half written');
    await click(link('Call History'));
    expect(where()).toBe('/reports/call-history');
  });

  it('admin edit after the lock needs a reason', async () => {
    m.call.mockResolvedValue({ ...CALL, canEvaluate: false, reason: 'already_scored' });
    m.evaluation.mockResolvedValue({ ...EV_BASE, status: 'acknowledged', score: 70, overallComment: 'Ok',
      answers: MOCK_ANSWERS.map((a) => ({ ...a })), can: { edit: true, editNeedsReason: true, delete: true, reply: false } });
    m.updateEvaluation.mockResolvedValue({ ...EV_BASE, status: 'acknowledged' });
    await evalAt('/quality/calls/u-1?evaluation=41');
    expect(button('Save draft')).toBeUndefined();
    await pick('q7', 'Yes');
    await click(button('Save changes'));
    expect(text()).toContain('Give a reason');
    await setValue(byLabel('Reason for the change'), 'Wrong answer picked');
    await click(button('Save changes'));
    expect(m.updateEvaluation).toHaveBeenCalledWith(41, expect.objectContaining({ reason: 'Wrong answer picked' }));
    expect(m.updateEvaluation.mock.calls[0][1].submit).toBeUndefined();
  });
});

// ── Screen 5: evaluation detail + dispute ─────────────────────────────────────
const STORED = MOCK_ANSWERS.map((a) => {
  const q = MOCK_DEF.sections.flatMap((s) => s.questions.map((x) => ({ ...x, sectionId: s.id }))).find((x) => x.id === a.questionId);
  return { questionId: q.id, sectionId: q.sectionId, questionText: q.text, type: q.type, maxPoints: q.maxPoints ?? null, critical: q.critical,
    value: a.questionId === 'q5' ? 'no' : a.value, comment: a.questionId === 'q5' ? 'Used "General" instead of "FI-AP"' : null,
    timestampSec: a.questionId === 'q4' ? 130 : null };
});
const DETAIL_EV = {
  ...EV_BASE, id: 41, callUuid: 'u-5', agentId: '1009', agentName: 'Vikram N', queue: 'SAPAPPS', status: 'disputed', score: 64,
  version: 2, form: { id: 3, name: 'Service call standard', versionId: 9, version: 2, currentVersion: 3 }, evaluatorName: 'priya',
  evaluator: { id: 7, name: 'priya' }, submittedAt: '2026-12-12T11:05:00Z', overallComment: 'Solved the issue.', answers: STORED,
  dispute: { reason: 'The category was not in SAP yet, so this should be N/A.', createdAt: '2026-12-12T14:12:00Z', reply: null, outcome: null,
    repliedBy: null, repliedAt: null, oldScore: null, newScore: null },
  can: { edit: false, editNeedsReason: false, delete: false, reply: true },
  history: [
    { at: '2026-12-12T11:05:00Z', actor: 'priya', action: 'QM_EVALUATION_SUBMITTED', oldValue: null, newValue: { score: 66, critical_fail: false } },
    { at: '2026-12-12T11:40:00Z', actor: 'priya', action: 'QM_EVALUATION_EDITED',
      oldValue: { score: 66, critical_fail: false, answers: [{ question: 'Gave correct information', value: 6 }] },
      newValue: { score: 64, critical_fail: false, answers: [{ question: 'Gave correct information', value: 5 }] } },
    { at: '2026-12-12T14:12:00Z', actor: 'Vikram N', action: 'QM_EVALUATION_DISPUTED', oldValue: { status: 'submitted' }, newValue: { status: 'disputed', score: 64 } },
  ],
};
const detailAt = () => renderAt('/quality/evaluations/41', [['/quality/evaluations/:id', EvaluationDetail]]);

describe('Evaluation detail and dispute reply', () => {
  it('shows score, version, history in words and the waiting line', async () => {
    m.evaluation.mockResolvedValue(DETAIL_EV);
    await detailAt();
    expect(document.querySelector('[data-testid="detail-score"]').textContent).toBe('64 %');
    expect(document.querySelector('[data-testid="detail-score"]').className).toContain('text-warning');
    expect(text()).toContain('(current is v3)');
    const hist = byLabel('History').textContent;
    expect(hist).toContain('priya submitted · 66 %');
    expect(hist).toContain('priya edited · "Gave correct information" 6 → 5 · total 66 % → 64 %');
    expect(hist).toContain('Vikram N disputed');
    expect(hist).toContain('Waiting for a reply from a SAPAPPS supervisor or an admin');
    expect(text()).toContain('question text as it was in v2');
    expect(text()).toContain('Used "General" instead of "FI-AP"');
  });

  it('reply needs words and an outcome; "Score stays" sends no answers', async () => {
    m.evaluation.mockResolvedValue(DETAIL_EV);
    m.replyDispute.mockResolvedValue({ ...DETAIL_EV, status: 'dispute_answered', can: { ...DETAIL_EV.can, reply: false },
      dispute: { ...DETAIL_EV.dispute, reply: 'The category existed.', outcome: 'score_stays', repliedBy: 'admin', repliedAt: '2026-12-12T15:00:00Z' } });
    await detailAt();
    await click(button('Send reply'));
    expect(text()).toContain('Write your reply to the agent.');
    await setValue(byLabel('Your reply'), 'The category existed.');
    await click(button('Send reply'));
    expect(text()).toContain('Choose an outcome');
    await click(button('Score stays'));
    await click(button('Send reply'));
    expect(m.replyDispute).toHaveBeenCalledWith(41, { reply: 'The category existed.', outcome: 'score_stays' });
    expect(text()).toContain('Score stays');
    expect(button('Send reply')).toBeUndefined();
  });

  it('"Change the score" opens the answers, shows the new score and sends the full new set', async () => {
    m.evaluation.mockResolvedValue(DETAIL_EV);
    m.replyDispute.mockResolvedValue({ ...DETAIL_EV, status: 'dispute_answered', can: { ...DETAIL_EV.can, reply: false } });
    await detailAt();
    await setValue(byLabel('Your reply'), 'Agreed, changed to N/A.');
    await click(button('Change the score'));
    const edit = byLabel('Change the answers');
    await pick('q5', 'N/A', edit);
    const expected = scoreEvaluation(MOCK_DEF, STORED.map((a) => ({ questionId: a.questionId, value: a.questionId === 'q5' ? 'na' : a.value })));
    expect(text()).toContain(`New score after save: ${expected.score} %`);
    await click(button('Send reply'));
    const [, body] = m.replyDispute.mock.calls[0];
    expect(body.outcome).toBe('change_score');
    expect(body.answers).toHaveLength(7);
    expect(body.answers.find((a) => a.questionId === 'q5')).toEqual({ questionId: 'q5', value: 'na', comment: 'Used "General" instead of "FI-AP"' });
    expect(body.answers.find((a) => a.questionId === 'q4')).toMatchObject({ value: 8, timestampSec: 130 });
  });

  it('without the right to reply: no form; deleted recording is said plainly; admin delete needs a reason', async () => {
    m.evaluation.mockResolvedValue({ ...DETAIL_EV, recording: { status: 'deleted', availableUntil: null },
      can: { edit: true, editNeedsReason: true, delete: true, reply: false } });
    m.deleteEvaluation.mockResolvedValue({});
    await detailAt();
    expect(button('Send reply')).toBeUndefined();
    expect(text()).toContain('A supervisor of SAPAPPS with “Evaluate calls”, or an admin, replies here.');
    expect(text()).toContain('recording no longer available');
    expect(link('Edit (with a reason)').getAttribute('href')).toBe('/quality/calls/u-5?evaluation=41');
    await click(button('Delete'));
    await click(button('Delete evaluation'));
    expect(text()).toContain('Give a reason for deleting this evaluation.');
    await setValue(byLabel('Reason for deleting'), 'Wrong call');
    await click(button('Delete evaluation'));
    expect(m.deleteEvaluation).toHaveBeenCalledWith(41, 'Wrong call');
    expect(where()).toBe('/reports/call-history');
  });

  it('player on the detail page: no Legal hold switch (state unknown here), Download for admins', async () => {
    m.evaluation.mockResolvedValue(DETAIL_EV);
    m.ticket.mockResolvedValue({ url: '/api/recordings/u-5/stream?t=tk' });
    await detailAt();
    await click(button('Play recording'));
    expect(byLabel('Recording player')).not.toBeNull();
    expect(document.querySelector('[role="switch"][aria-label="Legal hold"]')).toBeNull();
    expect(button('Download')).toBeDefined();
  });

  it('outside your queues → 404 in plain words', async () => {
    m.evaluation.mockRejectedValue({ response: { status: 404 } });
    await detailAt();
    expect(text()).toContain('Not found, or outside the queues you manage.');
  });
});

// ── Screen 6: Quality report ──────────────────────────────────────────────────
const REPORT = {
  range: { from: '2026-11-02', to: '2026-12-13' },
  kpis: { scored: 148, answeredCalls: 2904, scoredPct: 5.1, averageScore: 81.4, criticalFails: 6, criticalFailPct: 4.1, disputes: 5, disputesOpen: 2 },
  byAgent: [
    { agentId: '1011', agentName: 'Rahul S', answered: 300, scored: 18, average: 68.2, criticalFails: 3, disputes: 1 },
    { agentId: '1002', agentName: 'Sneha P', answered: 280, scored: 37, average: 88.1, criticalFails: 0, disputes: 1 },
    { agentId: '1013', agentName: 'Kiran T', answered: 90, scored: 0, average: null, criticalFails: 0, disputes: 0 },
  ],
  byQueue: [{ queue: 'ComputerCommunication', answered: 1500, scored: 71, average: 84.6, criticalFails: 2 }],
  weeks: [
    { weekStart: '2026-11-02', scored: 20, average: 78.1, low: false },
    { weekStart: '2026-11-16', scored: 0, average: null, low: true },
    { weekStart: '2026-11-23', scored: 3, average: 80.2, low: true },
  ],
  weakestQuestions: [
    { questionText: 'Asked if there was anything else', formId: 3, formName: 'Service call standard', answered: 96, marksPct: 58 },
    { questionText: 'Summarised the next steps', formId: 3, formName: 'Service call standard', answered: 121, marksPct: 74 },
  ],
};
const reportAt = () => renderAt('/reports/quality', [['/reports/quality', QualityReport]]);

describe('Quality report', () => {
  it('KPIs, agents (unscored last with a reason), grey weeks under 5, weak questions in amber', async () => {
    m.report.mockResolvedValue(REPORT);
    await reportAt();
    expect(m.report).toHaveBeenCalledWith({});                  // server default: last 42 days
    expect(text()).toContain('of 2,904 answered calls (5.1 %)');
    expect(text()).toContain('81.4 %');
    expect(text()).toContain('4.1 % of scored calls');
    expect(text()).toContain('2 waiting for a reply');
    const agentRows = [...document.querySelectorAll('tbody tr')].slice(0, 3).map((r) => r.textContent);
    expect(agentRows[0]).toContain('68.2 %');
    expect(agentRows[2]).toContain('— not scored in this period');
    expect([...document.querySelectorAll('[data-low]')].map((b) => b.dataset.low)).toEqual(['false', 'true', 'true']);
    const weeks = [...document.querySelectorAll('[role="listitem"]')].map((w) => w.getAttribute('aria-label'));
    expect(weeks[1]).toMatch(/: no calls scored$/);
    expect(weeks[2]).toContain('80.2 %, 3 scored (fewer than 5)');
    const weak = [...document.querySelectorAll('td')].find((td) => td.textContent === '58 %');
    expect(weak.className).toContain('text-warning');
  });

  it('nothing scored: "—" with a reason, never a fake 0', async () => {
    m.report.mockResolvedValue({ ...REPORT, kpis: { scored: 0, answeredCalls: 40, scoredPct: 0, averageScore: null, criticalFails: 0, criticalFailPct: null, disputes: 0, disputesOpen: 0 },
      byAgent: [], byQueue: [], weeks: [], weakestQuestions: [] });
    await reportAt();
    expect(text()).toContain('no calls scored in this period');
    expect(text()).not.toContain('0 waiting');
    expect(text()).toContain('no answered calls in this period');
  });

  it('filters go to the API; Export CSV saves the chosen view', async () => {
    m.report.mockResolvedValue(REPORT);
    m.exportReport.mockResolvedValue(new Blob(['a,b\n'], { type: 'text/csv' }));
    const save = vi.spyOn(saveFile, 'save').mockImplementation(() => {});
    await reportAt();
    await setValue(byLabel('Queue'), 'SAPAPPS');
    expect(m.report).toHaveBeenLastCalledWith({ queue: 'SAPAPPS' });
    await click(button('Export CSV'));
    await click(button('By agent'));
    expect(m.exportReport).toHaveBeenCalledWith({ queue: 'SAPAPPS', view: 'agents' });
    expect(save).toHaveBeenCalledWith(expect.any(Blob), 'quality-agents-2026-11-02-2026-12-13.csv');
  });

  it('period helper: 13 weeks and chosen dates', () => {
    const p = reportParams({ period: '91', queue: '', agent: '1004', formId: '3' });
    expect(p.start_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(p).toMatchObject({ agent: '1004', formId: '3' });
    expect(reportParams({ period: 'custom', from: '2026-12-01', to: '2026-12-07' })).toEqual({ start_date: '2026-12-01', end_date: '2026-12-07' });
  });
});
