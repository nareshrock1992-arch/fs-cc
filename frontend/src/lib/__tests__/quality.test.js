/**
 * QM1 quality scoring — pure helpers: the live total uses the same maths as the backend, colour
 * bands, publish checks, history / Activity Log wording, error words and the permission gates.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scoreEvaluation, validateDefinition } from '../qmScore.js';
import {
  apiError, answerText, canEvaluateCalls, canOpenQuality, canViewQualityReport, historyText, pct, publishProblems,
  reasonWord, scoreBand, scoreLabel, typeLabel, weightSum,
} from '../quality.js';
import { describeActivity } from '../activityText.js';
import { MOCK_ANSWERS, MOCK_DEF } from '../../test/qmFixtures.js';

const here = path.dirname(fileURLToPath(import.meta.url));

describe('score maths (same as backend/services/qmScore.js)', () => {
  it('the UI copy is identical to the backend file (no drift)', () => {
    const backend = path.resolve(here, '../../../../backend/services/qmScore.js');
    if (!fs.existsSync(backend)) return;      // frontend-only checkout: nothing to compare
    const norm = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
    expect(norm(path.resolve(here, '../qmScore.js'))).toBe(norm(backend));
  });

  it('mockup example: 20 + 38.75 + 11.25 = 70, 7 of 7 answered, 1 N/A', () => {
    const r = scoreEvaluation(MOCK_DEF, MOCK_ANSWERS);
    expect(r.score).toBe(70);
    expect(r.sections.map((s) => s.contribution)).toEqual([20, 38.75, 11.25]);
    expect(r.sections.map((s) => s.score)).toEqual([100, 77.5, 37.5]);
    expect(r).toMatchObject({ answered: 7, na: 1, total: 7, complete: true, criticalFail: false });
  });

  it('critical No → 0 with "would have been"; all N/A → no score', () => {
    const r = scoreEvaluation(MOCK_DEF, MOCK_ANSWERS.map((a) => (a.questionId === 'q2' ? { ...a, value: 'no' } : a)));
    expect(r).toMatchObject({ score: 0, criticalFail: true, wouldHaveBeen: 60, criticalFailed: ['q2'] });
    const one = { sections: [{ id: 's', title: 'S', weight: 100, questions: [{ id: 'a', text: 'A', type: 'yes_no', allowNa: true }] }] };
    expect(scoreEvaluation(one, [{ questionId: 'a', value: 'na' }]).score).toBeNull();
  });

  it('the mockup form is a valid, publishable definition', () => {
    expect(validateDefinition(MOCK_DEF, { forPublish: true }).errors).toEqual([]);
    expect(publishProblems(MOCK_DEF)).toEqual([]);
  });
});

describe('words and bands', () => {
  it('colour bands: ≥85 green, 70–84.99 plain, <70 amber, critical red, none', () => {
    expect([scoreBand(85), scoreBand(84.99), scoreBand(70), scoreBand(69.99), scoreBand(90, true), scoreBand(null)])
      .toEqual(['good', 'plain', 'plain', 'low', 'fail', 'none']);
    expect(scoreLabel(64)).toBe('64 %');
    expect(scoreLabel(0, true)).toBe('Critical fail · 0 %');
    expect(pct(null)).toBe('—');
  });
  it('answers and types in admin words', () => {
    expect(answerText('na')).toBe('N/A');
    expect(answerText(5, { type: 'points', maxPoints: 10 })).toBe('5 of 10');
    expect(typeLabel({ type: 'yes_no', allowNa: false })).toBe('Yes / No');
    expect(typeLabel({ type: 'points', maxPoints: 10 })).toBe('Points, 0 to 10');
    expect(reasonWord('own_call')).toBe('your own call');
    expect(reasonWord('not_answered')).toBe('not answered');
  });
  it('publish checks: weights must add up to 100; drafts only need names, weights and texts', () => {
    const d = { sections: [{ id: 's', title: '', weight: 40, questions: [{ id: 'q', text: '', type: 'points', maxPoints: 0 }] }] };
    expect(publishProblems(d)).toEqual([
      'Section A needs a name.', 'Section A, question 1: write the question.', 'Section A, question 1: points from 1 to 100.',
      'Weights add up to 40 %, not 100 %.',
    ]);
    expect(publishProblems({ sections: [{ id: 's', title: 'A', weight: 40, questions: [] }] }, { forPublish: false })).toEqual([]);
    expect(publishProblems({ sections: [] })).toEqual(['Add at least one section.']);
    expect(weightSum({ sections: [{ weight: 33.33 }, { weight: 33.33 }, { weight: 33.34 }] })).toBe(100);
  });
  it('API errors in plain words', () => {
    expect(apiError({ response: { status: 404 } })).toBe('Not found, or outside the queues you manage.');
    expect(apiError({ response: { status: 409, data: { code: 'OWN_CALL', error: 'x' } } })).toBe('You cannot score your own call.');
    expect(apiError({ response: { status: 400, data: { code: 'INVALID', details: [{ path: 'a', message: 'Give the section a name' }] } } }))
      .toBe('Give the section a name');
    expect(apiError({ response: { status: 400, data: { code: 'INCOMPLETE' } } })).toMatch(/Answer every question/);
  });
});

describe('permission gates', () => {
  const sup = (permissions) => ({ role: 'supervisor', permissions });
  it('admin: everything; supervisor by permission', () => {
    expect([canEvaluateCalls({ role: 'admin' }), canViewQualityReport({ role: 'admin' }), canOpenQuality({ role: 'admin' })]).toEqual([true, true, true]);
    expect([canEvaluateCalls(sup(['evaluate_calls'])), canViewQualityReport(sup(['evaluate_calls'])), canOpenQuality(sup(['evaluate_calls']))]).toEqual([true, false, true]);
    expect([canEvaluateCalls(sup(['view_reports'])), canViewQualityReport(sup(['view_reports'])), canOpenQuality(sup(['view_reports']))]).toEqual([false, true, true]);
    expect(canOpenQuality(sup([]))).toBe(false);
    expect(canOpenQuality(null)).toBe(false);
  });
});

describe('history and Activity Log wording (mockup)', () => {
  const edited = {
    oldValue: { score: 66, critical_fail: false, answers: [{ question: 'Gave correct information', value: 6 }] },
    newValue: { score: 64, critical_fail: false, answers: [{ question: 'Gave correct information', value: 5 }] },
  };
  it('evaluation history lines', () => {
    expect(historyText({ action: 'QM_EVALUATION_SUBMITTED', newValue: { score: 64, critical_fail: false } })).toBe('submitted · 64 %');
    expect(historyText({ action: 'QM_EVALUATION_EDITED', ...edited })).toBe('edited · "Gave correct information" 6 → 5 · total 66 % → 64 %');
    expect(historyText({ action: 'QM_EVALUATION_DISPUTED', newValue: { status: 'disputed', score: 64 } })).toBe('disputed');
    expect(historyText({ action: 'QM_DISPUTE_ANSWERED', oldValue: { score: 64 }, newValue: { outcome: 'score_stays', score: 64 } }))
      .toBe('answered the dispute · score stays (64 %)');
    expect(historyText({ action: 'QM_DISPUTE_ANSWERED',
      oldValue: { score: 64, answers: [{ question: 'Logged a ticket', value: 'no' }] },
      newValue: { outcome: 'change_score', score: 72, answers: [{ question: 'Logged a ticket', value: 'na' }] } }))
      .toBe('answered the dispute · changed the score · "Logged a ticket" No → N/A · total 64 % → 72 %');
    expect(historyText({ action: 'QM_EVALUATION_EDITED', oldValue: { score: 50, answers: [] },
      newValue: { score: 50, answers: [], overall_comment_changed: true, reason: 'typo' } }))
      .toBe('edited · overall comment changed · total 50 % · reason: typo');
  });
  it('Activity Log sentences', () => {
    expect(describeActivity({ action: 'QM_EVALUATION_SUBMITTED', entity_id: '41',
      new_value: { queue: 'SAPAPPS', agent_id: '1009', score: 66, critical_fail: false } }))
      .toBe('Submitted evaluation #41 of a call (SAPAPPS, agent 1009) · 66 %');
    expect(describeActivity({ action: 'QM_EVALUATION_EDITED', entity_id: '41', old_value: edited.oldValue, new_value: edited.newValue }))
      .toBe('Edited evaluation #41 · "Gave correct information" 6 → 5 · total 66 % → 64 %');
    expect(describeActivity({ action: 'QM_EVALUATION_DISPUTED', entity_id: '41', new_value: { score: 64 } })).toBe('Disputed evaluation #41 · 64 %');
    expect(describeActivity({ action: 'QM_FORM_PUBLISHED', entity_id: '3', old_value: { version: 2 }, new_value: { name: 'Service call standard', version: 3 } }))
      .toBe('Published "Service call standard" v3 (new evaluations use v3; earlier ones keep v2)');
    expect(describeActivity({ action: 'QM_FORM_PUBLISHED', entity_id: '3', old_value: { version: null }, new_value: { name: 'X', version: 1 } }))
      .toBe('Published "X" v1');
    expect(describeActivity({ action: 'QM_FORM_UPDATED', entity_id: '3', old_value: { is_default: false }, new_value: { is_default: true } }))
      .toBe('Quality form #3 changed (default form: no → yes)');
    expect(describeActivity({ action: 'QM_EVALUATION_DELETED', entity_id: '9', old_value: { queue: 'Q', agent_id: '1', score: 50 }, new_value: { reason: 'wrong call' } }))
      .toBe('Deleted evaluation #9 (Q, agent 1) · was 50 % · reason: wrong call');
  });
  it('Activity Log names the call by start time, queue and agent when the entry carries them', () => {
    const at = '2026-12-12T09:58:00';
    const call = { call_started_at: new Date('2026-12-12T09:58:30').toISOString(), queue: 'SAPAPPS', agent_id: '1009', agent_name: 'Vikram N' };
    expect(describeActivity({ action: 'QM_EVALUATION_SUBMITTED', entity_id: '41', at: '2026-12-12T11:05:00',
      new_value: { ...call, score: 66, critical_fail: false } }))
      .toBe('Submitted evaluation of call 09:58 (SAPAPPS, Vikram N) · 66 %');
    expect(describeActivity({ action: 'QM_EVALUATION_EDITED', entity_id: '41', at, old_value: edited.oldValue, new_value: { ...call, ...edited.newValue } }))
      .toBe('Edited evaluation of call 09:58 (SAPAPPS, Vikram N) · "Gave correct information" 6 → 5 · total 66 % → 64 %');
    expect(describeActivity({ action: 'QM_EVALUATION_ACKNOWLEDGED', entity_id: '41', at, new_value: { ...call, score: 64 } }))
      .toBe('Acknowledged evaluation of call 09:58 (SAPAPPS, Vikram N) · 64 %');
    expect(describeActivity({ action: 'QM_EVALUATION_DISPUTED', entity_id: '41', at, new_value: { ...call, status: 'disputed', score: 64 } }))
      .toBe('Disputed evaluation of call 09:58 (SAPAPPS, Vikram N) · 64 %');
    expect(describeActivity({ action: 'QM_DISPUTE_ANSWERED', entity_id: '41', at, old_value: { score: 64 },
      new_value: { ...call, outcome: 'score_stays', score: 64 } }))
      .toBe('Answered the dispute on the evaluation of call 09:58 (SAPAPPS, Vikram N) · score stays (64 %)');
    expect(describeActivity({ action: 'QM_EVALUATION_DELETED', entity_id: '9', at,
      old_value: { ...call, agent_name: null, score: 50 }, new_value: { reason: 'wrong call' } }))
      .toBe('Deleted evaluation of call 09:58 (SAPAPPS, agent 1009) · was 50 % · reason: wrong call');
    // A call on another day than the log entry shows its date too.
    expect(describeActivity({ action: 'QM_EVALUATION_SUBMITTED', entity_id: '41', at: '2026-12-14T08:00:00', new_value: { ...call, score: 66 } }))
      .toMatch(/^Submitted evaluation of call (12 Dec|Dec 12) 09:58 \(SAPAPPS, Vikram N\) · 66 %$/);
    // Older entries without the call start time keep the previous wording.
    expect(describeActivity({ action: 'QM_EVALUATION_ACKNOWLEDGED', entity_id: '41', new_value: { score: 64 } })).toBe('Acknowledged evaluation #41 · 64 %');
    expect(describeActivity({ action: 'USER_PERMISSIONS_SET', entity_id: 'sup1', new_value: { permissions: ['evaluate_calls'] } }))
      .toBe('User sup1 may now: evaluate calls');
  });
});
