// ─────────────────────────────────────────────────────────────────────────────
// QM1 quality scoring — pure functions (no database). Contract:
// FS-ENGINEERING/feature-briefs/qm1-api-contract.md ("Score maths").
//
//  - yes_no: yes = 100 %, no = 0 %; scale 1–5: 1 = 0 % … 5 = 100 %; points: value / maxPoints
//  - "na" (only where allowNa) leaves the question out
//  - a section's % is the plain average of its answered questions
//  - total = Σ(weight × section %) / Σ(weight of sections that have an answer)
//  - a critical question answered "no" → total 0, criticalFail, wouldHaveBeen = total without the fail
//  - rounded to 2 decimals at the end (half up)
// ─────────────────────────────────────────────────────────────────────────────

export const QUESTION_TYPES = ['yes_no', 'scale', 'points'];
export const LIMITS = Object.freeze({
  name: 128, description: 1000, title: 128, text: 300, help: 500,
  sections: 20, questions: 100, maxPoints: 100,
  comment: 1000, overallComment: 4000, timestampSec: 86400,
});
const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

// Half up on the decimal value: toPrecision(12) removes binary noise first (38.745 * 100 = 3874.4999… → 3874.5).
const roundTo = (x, f) => (x == null || x === '' || !Number.isFinite(Number(x)) ? null
  : Math.round(Number((Number(x) * f).toPrecision(12))) / f);
export const round2 = (x) => roundTo(x, 100);
export const round1 = (x) => roundTo(x, 10);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v.trim() : '');

/**
 * Check and normalise a form definition. Drafts may have any weights; `forPublish`
 * also needs at least one section, one question per section and weights adding up to 100.
 * @returns {{ value: object|null, errors: {path:string,message:string}[], weightsOk: boolean }}
 */
export function validateDefinition(def, { forPublish = false } = {}) {
  const errors = [];
  const err = (path, message) => errors.push({ path, message });
  if (!isObj(def) || !Array.isArray(def.sections)) {
    return { value: null, errors: [{ path: 'definition', message: 'The form needs a list of sections' }], weightsOk: false };
  }
  if (def.sections.length > LIMITS.sections) err('definition.sections', `At most ${LIMITS.sections} sections`);
  const seen = new Set();
  let qCount = 0; let sCount = 0;
  const sections = def.sections.slice(0, LIMITS.sections).map((s, i) => {
    const p = `definition.sections[${i}]`;
    if (!isObj(s)) { err(p, 'Each section must be an object'); return null; }
    const title = str(s.title);
    if (!title) err(`${p}.title`, 'Give the section a name');
    else if (title.length > LIMITS.title) err(`${p}.title`, `Section name: at most ${LIMITS.title} characters`);
    let id = s.id;
    if (id === undefined || id === null || id === '') { do { sCount += 1; id = `s${sCount}`; } while (seen.has(id)); }
    if (typeof id !== 'string' || !ID_RE.test(id)) err(`${p}.id`, 'Section id: letters, digits, - or _ (1–32)');
    else if (seen.has(id)) err(`${p}.id`, 'Section ids must be unique');
    seen.add(id);
    const weight = Number(s.weight);
    if (s.weight === null || s.weight === undefined || s.weight === '' || !Number.isFinite(weight) || weight <= 0 || weight > 100
        || Math.round(weight * 100) !== weight * 100) {
      err(`${p}.weight`, 'Weight: a number above 0 and at most 100 (2 decimals)');
    }
    const qs = Array.isArray(s.questions) ? s.questions : null;
    if (!qs) { err(`${p}.questions`, 'A section needs a list of questions'); return { id, title, weight, questions: [] }; }
    if (forPublish && qs.length === 0) err(`${p}.questions`, 'Each section needs at least one question');
    const questions = qs.map((q, j) => {
      const qp = `${p}.questions[${j}]`;
      qCount += 1;
      if (!isObj(q)) { err(qp, 'Each question must be an object'); return null; }
      const text = str(q.text);
      if (!text) err(`${qp}.text`, 'Write the question');
      else if (text.length > LIMITS.text) err(`${qp}.text`, `Question: at most ${LIMITS.text} characters`);
      const help = q.help == null ? '' : str(q.help);
      if (q.help != null && typeof q.help !== 'string') err(`${qp}.help`, 'Help text must be text');
      if (help.length > LIMITS.help) err(`${qp}.help`, `Help text: at most ${LIMITS.help} characters`);
      let qid = q.id;
      if (qid === undefined || qid === null || qid === '') { let n = qCount; do { qid = `q${n}`; n += 1; } while (seen.has(qid)); }
      if (typeof qid !== 'string' || !ID_RE.test(qid)) err(`${qp}.id`, 'Question id: letters, digits, - or _ (1–32)');
      else if (seen.has(qid)) err(`${qp}.id`, 'Question ids must be unique');
      seen.add(qid);
      const type = q.type;
      if (!QUESTION_TYPES.includes(type)) err(`${qp}.type`, 'Type: yes_no, scale or points');
      const critical = q.critical === true;
      if (q.critical !== undefined && typeof q.critical !== 'boolean') err(`${qp}.critical`, 'critical must be true or false');
      if (q.allowNa !== undefined && typeof q.allowNa !== 'boolean') err(`${qp}.allowNa`, 'allowNa must be true or false');
      const allowNa = critical ? false : q.allowNa === true;
      if (critical && type !== 'yes_no') err(`${qp}.critical`, 'Only Yes / No questions can be critical');
      if (critical && q.allowNa === true) err(`${qp}.allowNa`, 'Critical questions must always be answered Yes or No');
      const out = { id: qid, text, help, type, allowNa, critical };
      if (type === 'points') {
        const m = Number(q.maxPoints);
        if (!Number.isInteger(m) || m < 1 || m > LIMITS.maxPoints) err(`${qp}.maxPoints`, `Points: a whole number from 1 to ${LIMITS.maxPoints}`);
        out.maxPoints = m;
      }
      return out;
    });
    return { id, title, weight, questions };
  });
  if (qCount > LIMITS.questions) err('definition.sections', `At most ${LIMITS.questions} questions`);
  if (forPublish && sections.length === 0) err('definition.sections', 'The form needs at least one section');
  const total = sections.reduce((a, s) => a + (s && Number.isFinite(s.weight) ? s.weight : 0), 0);
  const weightsOk = sections.length > 0 && Math.round(total * 100) === 10000;
  if (forPublish && !weightsOk) err('definition.sections', `Section weights add up to ${round2(total)} %, not 100 %`);
  return { value: errors.length ? null : { sections }, errors, weightsOk };
}

/** Every question of a definition, with its section id. */
export function questionsOf(definition) {
  const out = [];
  for (const s of definition?.sections || []) for (const q of s.questions || []) out.push({ ...q, sectionId: s.id });
  return out;
}

/**
 * Share of full marks for one answer.
 * @returns {{ ok: true, na: boolean, fraction: number|null, valueText: string|null, valueNum: number|null } | { ok: false, message: string }}
 */
export function answerFraction(q, value) {
  if (value === 'na') {
    return q.allowNa ? { ok: true, na: true, fraction: null, valueText: 'na', valueNum: null }
      : { ok: false, message: q.critical ? 'Critical questions must be answered Yes or No' : 'N/A is not allowed for this question' };
  }
  if (q.type === 'yes_no') {
    if (value === 'yes') return { ok: true, na: false, fraction: 1, valueText: 'yes', valueNum: null };
    if (value === 'no') return { ok: true, na: false, fraction: 0, valueText: 'no', valueNum: null };
    return { ok: false, message: 'Answer yes, no or na' };
  }
  if (q.type === 'scale') {
    if (Number.isInteger(value) && value >= 1 && value <= 5) return { ok: true, na: false, fraction: (value - 1) / 4, valueText: null, valueNum: value };
    return { ok: false, message: 'Answer a whole number from 1 to 5' };
  }
  if (q.type === 'points') {
    if (Number.isInteger(value) && value >= 0 && value <= q.maxPoints) {
      return { ok: true, na: false, fraction: value / q.maxPoints, valueText: null, valueNum: value };
    }
    return { ok: false, message: `Answer a whole number from 0 to ${q.maxPoints}` };
  }
  return { ok: false, message: 'Unknown question type' };
}

/**
 * Check answers against a definition. Unknown question ids, duplicates and wrong values are errors.
 * @returns {{ value: object[]|null, errors: {path:string,message:string}[], missing: string[] }}
 */
export function normalizeAnswers(definition, answers) {
  const errors = [];
  if (answers === undefined || answers === null) answers = [];
  if (!Array.isArray(answers)) return { value: null, errors: [{ path: 'answers', message: 'answers must be a list' }], missing: [] };
  const byId = new Map(questionsOf(definition).map((q) => [q.id, q]));
  const seen = new Set();
  const value = [];
  answers.forEach((a, i) => {
    const p = `answers[${i}]`;
    if (!isObj(a)) { errors.push({ path: p, message: 'Each answer must be an object' }); return; }
    const q = byId.get(a.questionId);
    if (!q) { errors.push({ path: `${p}.questionId`, message: 'Unknown question' }); return; }
    if (seen.has(q.id)) { errors.push({ path: `${p}.questionId`, message: 'Question answered twice' }); return; }
    seen.add(q.id);
    let comment = null;
    if (a.comment !== undefined && a.comment !== null) {
      if (typeof a.comment !== 'string') errors.push({ path: `${p}.comment`, message: 'Comment must be text' });
      else if (a.comment.trim().length > LIMITS.comment) errors.push({ path: `${p}.comment`, message: `Comment: at most ${LIMITS.comment} characters` });
      else comment = a.comment.trim() || null;
    }
    let timestampSec = null;
    if (a.timestampSec !== undefined && a.timestampSec !== null) {
      if (!Number.isInteger(a.timestampSec) || a.timestampSec < 0 || a.timestampSec > LIMITS.timestampSec) {
        errors.push({ path: `${p}.timestampSec`, message: 'Timestamp: whole seconds from 0 to 86400' });
      } else timestampSec = a.timestampSec;
    }
    // An answer row may carry only a comment while the evaluator has not chosen yet (drafts).
    if (a.value === undefined || a.value === null) {
      value.push({ question: q, answered: false, na: false, fraction: null, valueText: null, valueNum: null, comment, timestampSec });
      return;
    }
    const f = answerFraction(q, a.value);
    if (!f.ok) { errors.push({ path: `${p}.value`, message: f.message }); return; }
    value.push({ question: q, answered: true, na: f.na, fraction: f.fraction, valueText: f.valueText, valueNum: f.valueNum, comment, timestampSec });
  });
  const answered = new Set(value.filter((v) => v.answered).map((v) => v.question.id));
  const missing = [...byId.keys()].filter((id) => !answered.has(id));
  return { value: errors.length ? null : value, errors, missing };
}

/**
 * The score of a set of answers on a definition.
 * `answers`: [{ questionId, value }] (raw API values) — unknown ids and invalid values are ignored here
 * (normalizeAnswers reports them).
 */
export function scoreEvaluation(definition, answers) {
  const byQ = new Map();
  for (const a of answers || []) if (a && a.questionId != null && a.value !== undefined && a.value !== null) byQ.set(a.questionId, a.value);
  let wSum = 0; let acc = 0; let answered = 0; let na = 0; let total = 0;
  const criticalFailed = [];
  const sections = [];
  for (const s of definition?.sections || []) {
    let sum = 0; let n = 0;
    for (const q of s.questions || []) {
      total += 1;
      if (!byQ.has(q.id)) continue;
      const f = answerFraction(q, byQ.get(q.id));
      if (!f.ok) continue;
      answered += 1;
      if (f.na) { na += 1; continue; }
      if (q.critical && f.fraction === 0) criticalFailed.push(q.id);
      sum += f.fraction; n += 1;
    }
    const frac = n ? sum / n : null;
    if (frac !== null) { wSum += s.weight; acc += s.weight * frac; }
    sections.push({ id: s.id, weight: s.weight, score: frac === null ? null : round2(frac * 100), fraction: frac });
  }
  for (const s of sections) {
    s.contribution = s.fraction === null || !wSum ? null : round2((s.weight * s.fraction * 100) / wSum);
    delete s.fraction;
  }
  const raw = wSum ? round2((acc / wSum) * 100) : null;
  const criticalFail = criticalFailed.length > 0;
  return {
    score: criticalFail ? 0 : raw,
    wouldHaveBeen: criticalFail ? raw : null,
    rawScore: raw,
    criticalFail,
    criticalFailed,
    answered, na, total,
    complete: answered === total && total > 0,
    sections,
  };
}

/** Score from normalised answers (normalizeAnswers().value). */
export function scoreNormalized(definition, normalized) {
  return scoreEvaluation(definition, (normalized || []).filter((a) => a.answered).map((a) => ({
    questionId: a.question.id, value: a.na ? 'na' : (a.valueText ?? a.valueNum),
  })));
}

/** The API value of a stored answer row. */
export const answerValueOf = (row) => {
  if (row.value_text) return row.value_text;
  if (row.value_num !== null && row.value_num !== undefined) return Number(row.value_num);
  return null;
};

// ── Edit window (decision 4) ─────────────────────────────────────────────────
export const EDIT_WINDOW_DAYS = 7;
export const EDIT_WINDOW_MS = EDIT_WINDOW_DAYS * 24 * 3600 * 1000;

/**
 * May this user change this evaluation?
 * Draft: its evaluator only. Disputed: nobody (DISPUTE_OPEN; the dispute reply changes the score).
 * Submitted, within 7 days of the first submit and before the agent acknowledges: the evaluator, no reason.
 * Otherwise an admin, with a reason (also an admin who is not the evaluator inside the window).
 * @returns {{ allowed: boolean, needsReason: boolean, code?: string }}
 */
export function editRights(ev, user, now = Date.now()) {
  if (!ev || !user) return { allowed: false, needsReason: false, code: 'NO_PERMISSION' };
  const isAdmin = user.role === 'admin';
  const isEvaluator = ev.evaluator_id != null && Number(ev.evaluator_id) === Number(user.id);
  if (ev.status === 'draft') {
    return isEvaluator ? { allowed: true, needsReason: false } : { allowed: false, needsReason: false, code: 'NO_PERMISSION' };
  }
  // An open dispute is answered with the reply ("Change the score"), never with a plain edit — not even by an admin.
  if (ev.status === 'disputed') return { allowed: false, needsReason: false, code: 'DISPUTE_OPEN' };
  const submittedMs = ev.submitted_at ? new Date(ev.submitted_at).getTime() : 0;
  const inWindow = ev.status === 'submitted' && now - submittedMs <= EDIT_WINDOW_MS;
  if (isEvaluator && inWindow) return { allowed: true, needsReason: false };
  if (isAdmin) return { allowed: true, needsReason: true };
  return { allowed: false, needsReason: false, code: isEvaluator ? 'EDIT_LOCKED' : 'NO_PERMISSION' };
}
