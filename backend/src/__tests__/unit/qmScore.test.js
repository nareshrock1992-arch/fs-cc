/**
 * QM1 score maths fixtures (owner-approved: equal questions in a section; Yes = 100, 1–5 scale
 * 1 = 0 % … 5 = 100 %, points as given; sections by weight; N/A left out; critical "No" = 0),
 * form validation and the 7-day edit window.
 *
 * Run: cd backend && npx vitest run src/__tests__/unit/qmScore.test.js
 */
import { describe, it, expect } from 'vitest';
import {
  scoreEvaluation, validateDefinition, normalizeAnswers, scoreNormalized, answerFraction, editRights,
  EDIT_WINDOW_MS, round2, round1,
} from '../../../services/qmScore.js';

// The mockup's "Service call standard" (screen 4).
const FORM = {
  sections: [
    { id: 'A', title: 'Greeting and identification', weight: 20, questions: [
      { id: 'q1', text: 'Greeted with the company name and own name', type: 'yes_no', allowNa: true, critical: false },
      { id: 'q2', text: "Verified the caller's identity", type: 'yes_no', allowNa: false, critical: true },
    ] },
    { id: 'B', title: 'Understanding and resolution', weight: 50, questions: [
      { id: 'q3', text: 'Understood the problem', type: 'scale', allowNa: false, critical: false },
      { id: 'q4', text: 'Gave correct, complete information', type: 'points', maxPoints: 10, allowNa: false, critical: false },
      { id: 'q5', text: 'Logged a ticket in the right SAP category', type: 'yes_no', allowNa: true, critical: false },
    ] },
    { id: 'C', title: 'Closing', weight: 30, questions: [
      { id: 'q6', text: 'Summarised the next steps', type: 'scale', allowNa: false, critical: false },
      { id: 'q7', text: 'Asked if there was anything else', type: 'yes_no', allowNa: true, critical: false },
    ] },
  ],
};
const MOCKUP_ANSWERS = [
  { questionId: 'q1', value: 'yes' }, { questionId: 'q2', value: 'yes' },
  { questionId: 'q3', value: 4 }, { questionId: 'q4', value: 8 }, { questionId: 'q5', value: 'na' },
  { questionId: 'q6', value: 4 }, { questionId: 'q7', value: 'no' },
];

describe('score maths fixtures', () => {
  it('mockup example: 20 + 38.75 + 11.25 = 70 %, 7 of 7 answered, 1 N/A', () => {
    const r = scoreEvaluation(FORM, MOCKUP_ANSWERS);
    expect(r.score).toBe(70);
    expect(r.criticalFail).toBe(false);
    expect(r.wouldHaveBeen).toBeNull();
    expect(r.sections).toEqual([
      { id: 'A', weight: 20, score: 100, contribution: 20 },
      { id: 'B', weight: 50, score: 77.5, contribution: 38.75 },
      { id: 'C', weight: 30, score: 37.5, contribution: 11.25 },
    ]);
    expect(r).toMatchObject({ answered: 7, na: 1, total: 7, complete: true });
  });

  it('answer values: yes 100 / no 0; scale 1=0 2=25 3=50 4=75 5=100; points 7 of 10 = 70 %', () => {
    const yn = { type: 'yes_no', allowNa: true };
    expect(answerFraction(yn, 'yes').fraction).toBe(1);
    expect(answerFraction(yn, 'no').fraction).toBe(0);
    expect(answerFraction(yn, 'na')).toMatchObject({ ok: true, na: true, fraction: null });
    const sc = { type: 'scale' };
    expect([1, 2, 3, 4, 5].map((v) => answerFraction(sc, v).fraction)).toEqual([0, 0.25, 0.5, 0.75, 1]);
    expect(answerFraction(sc, 0).ok).toBe(false);
    expect(answerFraction(sc, 6).ok).toBe(false);
    expect(answerFraction(sc, 2.5).ok).toBe(false);
    expect(answerFraction(sc, 'na').ok).toBe(false);          // allowNa off
    expect(answerFraction({ type: 'points', maxPoints: 10 }, 7).fraction).toBe(0.7);
    expect(answerFraction({ type: 'points', maxPoints: 10 }, 11).ok).toBe(false);
    expect(answerFraction({ type: 'points', maxPoints: 10 }, -1).ok).toBe(false);
  });

  it('critical question answered No: total 0, critical fail, "would have been" the score without it', () => {
    const answers = MOCKUP_ANSWERS.map((a) => (a.questionId === 'q2' ? { ...a, value: 'no' } : a));
    const r = scoreEvaluation(FORM, answers);
    // A = (100 + 0) / 2 = 50 % → 10 + 38.75 + 11.25 = 60
    expect(r).toMatchObject({ score: 0, criticalFail: true, wouldHaveBeen: 60, rawScore: 60, criticalFailed: ['q2'] });
  });

  it('critical questions cannot be N/A', () => {
    expect(answerFraction(FORM.sections[0].questions[1], 'na')).toMatchObject({ ok: false });
  });

  it('N/A leaves the question out of its section', () => {
    // B with q5 = yes instead of N/A: (75 + 80 + 100) / 3 = 85 → 20 + 42.5 + 11.25 = 73.75
    const r = scoreEvaluation(FORM, MOCKUP_ANSWERS.map((a) => (a.questionId === 'q5' ? { ...a, value: 'yes' } : a)));
    expect(r.score).toBe(73.75);
    expect(r.sections[1].score).toBe(85);
  });

  it('a section where everything is N/A drops out and the other weights count proportionally', () => {
    const def = { sections: [
      { id: 'x', title: 'X', weight: 40, questions: [{ id: 'a', text: 'a', type: 'yes_no', allowNa: true }] },
      { id: 'y', title: 'Y', weight: 60, questions: [{ id: 'b', text: 'b', type: 'scale' }] },
    ] };
    const r = scoreEvaluation(def, [{ questionId: 'a', value: 'na' }, { questionId: 'b', value: 3 }]);
    expect(r.score).toBe(50);
    expect(r.sections).toEqual([{ id: 'x', weight: 40, score: null, contribution: null }, { id: 'y', weight: 60, score: 50, contribution: 50 }]);
    expect(scoreEvaluation(def, [{ questionId: 'a', value: 'na' }]).score).toBeNull();   // nothing scorable
  });

  it('partial answers: the live total uses what is answered; complete is false', () => {
    const r = scoreEvaluation(FORM, [{ questionId: 'q1', value: 'yes' }, { questionId: 'q3', value: 5 }]);
    expect(r).toMatchObject({ score: 100, answered: 2, total: 7, complete: false });
  });

  it('rounds to 2 decimals half up', () => {
    const def = { sections: [{ id: 's', title: 'S', weight: 100, questions: [{ id: 'p', text: 'p', type: 'points', maxPoints: 3 }] }] };
    expect(scoreEvaluation(def, [{ questionId: 'p', value: 1 }]).score).toBe(33.33);
    expect(scoreEvaluation(def, [{ questionId: 'p', value: 2 }]).score).toBe(66.67);
    expect(round2(38.745)).toBe(38.75);
    expect(round2(null)).toBeNull();
    expect([round1(81.75), round1(65.875), round1('26.666666'), round1(null)]).toEqual([81.8, 65.9, 26.7, null]);
  });

  it('scoreNormalized gives the same result as scoreEvaluation on API answers', () => {
    const n = normalizeAnswers(FORM, MOCKUP_ANSWERS);
    expect(n.errors).toEqual([]);
    expect(scoreNormalized(FORM, n.value)).toEqual(scoreEvaluation(FORM, MOCKUP_ANSWERS));
  });
});

describe('normalizeAnswers', () => {
  it('rejects unknown questions, duplicates, wrong values, long comments and bad timestamps', () => {
    const r = normalizeAnswers(FORM, [
      { questionId: 'zz', value: 'yes' },
      { questionId: 'q1', value: 'maybe' },
      { questionId: 'q3', value: 3 }, { questionId: 'q3', value: 4 },
      { questionId: 'q4', value: 5, comment: 'x'.repeat(1001) },
      { questionId: 'q6', value: 2, timestampSec: -1 },
    ]);
    expect(r.value).toBeNull();
    expect(r.errors.map((e) => e.path)).toEqual(['answers[0].questionId', 'answers[1].value', 'answers[3].questionId', 'answers[4].comment', 'answers[5].timestampSec']);
  });
  it('lists unanswered questions; a comment-only row is kept but counts as missing', () => {
    const r = normalizeAnswers(FORM, [{ questionId: 'q1', value: 'yes' }, { questionId: 'q2', comment: ' later ', timestampSec: 84 }]);
    expect(r.errors).toEqual([]);
    expect(r.missing).toEqual(['q2', 'q3', 'q4', 'q5', 'q6', 'q7']);
    expect(r.value[1]).toMatchObject({ answered: false, comment: 'later', timestampSec: 84 });
  });
});

describe('validateDefinition', () => {
  it('accepts the mockup form for publishing', () => {
    const v = validateDefinition(FORM, { forPublish: true });
    expect(v.errors).toEqual([]);
    expect(v.weightsOk).toBe(true);
    expect(v.value.sections[1].questions[1]).toEqual({ id: 'q4', text: 'Gave correct, complete information', help: '', type: 'points', allowNa: false, critical: false, maxPoints: 10 });
  });
  it('drafts may have weights that do not add up; publishing may not', () => {
    const def = { sections: [{ title: 'A', weight: 30, questions: [{ text: 'x', type: 'yes_no' }] }] };
    expect(validateDefinition(def).errors).toEqual([]);
    const p = validateDefinition(def, { forPublish: true });
    expect(p.weightsOk).toBe(false);
    expect(p.errors[0].message).toMatch(/30 %, not 100 %/);
  });
  it('fills missing ids, refuses duplicates', () => {
    const v = validateDefinition({ sections: [{ title: 'A', weight: 100, questions: [{ text: 'x', type: 'yes_no' }, { text: 'y', type: 'scale' }] }] });
    expect(v.value.sections[0].id).toBe('s1');
    expect(v.value.sections[0].questions.map((q) => q.id)).toEqual(['q1', 'q2']);
    const d = validateDefinition({ sections: [{ id: 'a', title: 'A', weight: 100, questions: [{ id: 'a', text: 'x', type: 'yes_no' }] }] });
    expect(d.errors.map((e) => e.message)).toContain('Question ids must be unique');
  });
  it('critical only on Yes / No without N/A; points need 1–100; weights > 0 with 2 decimals', () => {
    const bad = validateDefinition({ sections: [{ title: 'A', weight: 100.001, questions: [
      { text: 'a', type: 'scale', critical: true },
      { text: 'b', type: 'yes_no', critical: true, allowNa: true },
      { text: 'c', type: 'points', maxPoints: 0 },
      { text: '', type: 'nope' },
    ] }] });
    const msgs = bad.errors.map((e) => e.message);
    expect(msgs).toEqual(expect.arrayContaining([
      'Only Yes / No questions can be critical',
      'Critical questions must always be answered Yes or No',
      'Points: a whole number from 1 to 100',
      'Write the question', 'Type: yes_no, scale or points',
      'Weight: a number above 0 and at most 100 (2 decimals)',
    ]));
    expect(validateDefinition(null).errors[0].path).toBe('definition');
    expect(validateDefinition({ sections: [] }, { forPublish: true }).errors.length).toBeGreaterThan(0);
  });
});

describe('edit window (decision 4)', () => {
  const now = Date.parse('2026-12-20T12:00:00Z');
  const ev = (o) => ({ evaluator_id: 7, status: 'submitted', submitted_at: new Date(now - 2 * 86400000).toISOString(), ...o });
  const evaluator = { id: 7, role: 'supervisor' };
  const admin = { id: 1, role: 'admin' };
  const other = { id: 8, role: 'supervisor' };
  it('evaluator may edit within 7 days while submitted', () => {
    expect(editRights(ev(), evaluator, now)).toEqual({ allowed: true, needsReason: false });
    expect(editRights(ev({ submitted_at: new Date(now - EDIT_WINDOW_MS).toISOString() }), evaluator, now).allowed).toBe(true);
  });
  it('after 7 days or after the agent acknowledged/disputed: locked for the evaluator, admin with a reason', () => {
    const late = ev({ submitted_at: new Date(now - EDIT_WINDOW_MS - 1000).toISOString() });
    expect(editRights(late, evaluator, now)).toMatchObject({ allowed: false, code: 'EDIT_LOCKED' });
    for (const status of ['acknowledged', 'dispute_answered']) {
      expect(editRights(ev({ status }), evaluator, now)).toMatchObject({ allowed: false, code: 'EDIT_LOCKED' });
      expect(editRights(ev({ status }), admin, now)).toEqual({ allowed: true, needsReason: true });
    }
    expect(editRights(late, admin, now)).toEqual({ allowed: true, needsReason: true });
  });
  it('admin who is not the evaluator needs a reason even inside the window', () => {
    expect(editRights(ev(), admin, now)).toEqual({ allowed: true, needsReason: true });
    expect(editRights(ev(), { id: 7, role: 'admin' }, now)).toEqual({ allowed: true, needsReason: false });
  });
  it('while disputed nobody edits directly (DISPUTE_OPEN): the dispute reply changes the score', () => {
    for (const u of [evaluator, admin, other]) {
      expect(editRights(ev({ status: 'disputed' }), u, now)).toEqual({ allowed: false, needsReason: false, code: 'DISPUTE_OPEN' });
    }
  });
  it('another supervisor may not edit; drafts only by their evaluator', () => {
    expect(editRights(ev(), other, now)).toMatchObject({ allowed: false, code: 'NO_PERMISSION' });
    expect(editRights(ev({ status: 'draft', submitted_at: null }), evaluator, now)).toEqual({ allowed: true, needsReason: false });
    expect(editRights(ev({ status: 'draft', submitted_at: null }), admin, now).allowed).toBe(false);
  });
});
