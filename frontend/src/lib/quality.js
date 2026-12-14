// QM1 quality scoring — small pure helpers shared by the quality screens, Call History and the
// Activity Log. Words follow the approved mockup (feature-briefs/qm1-quality-scoring-mockup.html).

import { scoreEvaluation, questionsOf } from './qmScore.js';

export { scoreEvaluation, questionsOf };

/** Permission key and its label in the user permission editor. */
export const EVALUATE_PERMISSION = 'evaluate_calls';

const perms = (user) => (Array.isArray(user?.permissions) ? user.permissions : []);
export const isAdminUser = (user) => user?.role === 'admin';
/** May score calls (the server still checks queues and own calls). */
export const canEvaluateCalls = (user) => isAdminUser(user) || perms(user).includes(EVALUATE_PERMISSION);
/** May open the quality report. */
export const canViewQualityReport = (user) => isAdminUser(user) || perms(user).includes('view_reports');
/** May open a call's scoring page or an evaluation (read or score). */
export const canOpenQuality = (user) => canEvaluateCalls(user) || canViewQualityReport(user);

/** "70 %" / "81.4 %"; null → "—". */
export function pct(v) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  const n = Math.round(Number(v) * 100) / 100;
  return `${n} %`;
}

/**
 * Colour band of a score (contract: ≥ 85 green, 70–84.99 plain, < 70 amber, critical fail red).
 * @returns 'good' | 'plain' | 'low' | 'fail' | 'none'
 */
export function scoreBand(score, criticalFail = false) {
  if (criticalFail) return 'fail';
  if (score == null || !Number.isFinite(Number(score))) return 'none';
  const s = Number(score);
  if (s >= 85) return 'good';
  if (s >= 70) return 'plain';
  return 'low';
}

/** Full static class strings per band (purge-safe). */
export const BAND_BADGE = {
  good:  'border-success/30 bg-success/10 text-success',
  plain: 'border-border bg-surface-2 text-ink',
  low:   'border-warning/30 bg-warning/10 text-warning',
  fail:  'border-danger/30 bg-danger/10 text-danger',
  none:  'border-border bg-surface-2 text-ink-faint',
};
export const BAND_TEXT = {
  good: 'text-success', plain: 'text-ink', low: 'text-warning', fail: 'text-danger', none: 'text-ink-faint',
};

/** Text of a score badge. */
export const scoreLabel = (score, criticalFail) => (criticalFail ? `Critical fail · ${pct(0)}` : pct(score));

export const STATUS_WORDS = {
  draft: 'Draft',
  submitted: 'Submitted',
  acknowledged: 'Acknowledged',
  disputed: 'Disputed',
  dispute_answered: 'Dispute answered',
};
export const statusWord = (s) => STATUS_WORDS[s] || s || '—';

/** Why a Call History row cannot be scored ("—" + this text). */
export const REASON_WORDS = {
  not_answered: 'not answered',
  call_in_progress: 'call still running',
  own_call: 'your own call',
  not_your_queue: 'not your queue',
  no_permission: 'not scored',
  already_scored: 'already scored',
  draft_by_other: 'someone else is scoring it',
};
export const reasonWord = (r) => REASON_WORDS[r] || 'cannot be scored';

/** Error codes of the quality API → plain words. */
export const ERROR_WORDS = {
  OWN_CALL: 'You cannot score your own call.',
  NOT_SCORABLE: 'Only answered queue calls with an agent can be scored, after the call has ended.',
  ALREADY_SCORED: 'This call is already scored with this form.',
  DRAFT_BY_OTHER: 'Someone else is already scoring this call with this form.',
  NO_FORM: 'There is no quality form for this queue and no default form. Ask an admin to publish one.',
  FORM_NOT_PUBLISHED: 'This form is not published (or was retired). Pick another form.',
  EDIT_LOCKED: 'This evaluation can no longer be changed by you: 7 days have passed or the agent has answered. An admin can change it, with a reason.',
  BAD_STATUS: 'This was already done, or the evaluation changed meanwhile. Reload the page.',
  DISPUTE_EXISTS: 'This evaluation was already disputed.',
  DISPUTE_OPEN: 'The agent disputed this evaluation. Answer the dispute and choose “Change the score” there.',
  FORM_IN_USE: 'This form has scored calls. Retire it instead of deleting it.',
  NO_DRAFT: 'This form has no draft to publish.',
  WEIGHTS_NOT_100: 'Section weights must add up to 100 % before you publish.',
  REASON_REQUIRED: 'Give a reason for this change.',
  NO_PERMISSION: 'You do not have the right to do this.',
};

/** Plain error text from an axios error. */
export function apiError(err, fallback = 'Something went wrong. Try again.') {
  const status = err?.response?.status;
  const data = err?.response?.data || {};
  if (status === 404) return 'Not found, or outside the queues you manage.';
  if (data.code === 'INVALID' && Array.isArray(data.details) && data.details.length) {
    return data.details.map((d) => d.message).filter(Boolean).join(' · ') || data.error || fallback;
  }
  if (data.code === 'INCOMPLETE') return 'Answer every question (or N/A) before you submit.';
  return ERROR_WORDS[data.code] || data.error || fallback;
}

export const TYPE_WORDS = { yes_no: 'Yes / No / N/A', scale: 'Scale 1–5', points: 'Points' };
export function typeLabel(q) {
  if (q?.type === 'yes_no') return q.allowNa ? 'Yes / No / N/A' : 'Yes / No';
  if (q?.type === 'scale') return 'Scale 1–5';
  if (q?.type === 'points') return `Points, 0 to ${q.maxPoints ?? '—'}`;
  return '—';
}

/** An answer value in words: "Yes", "N/A", "4", "5 of 10". */
export function answerText(value, q = {}) {
  if (value == null) return '—';
  if (value === 'yes') return 'Yes';
  if (value === 'no') return 'No';
  if (value === 'na') return 'N/A';
  if (q.type === 'points' && q.maxPoints != null) return `${value} of ${q.maxPoints}`;
  return String(value);
}
/** Same, without the question (Activity Log values). */
const valueWord = (v) => (v == null ? '—' : answerText(v));

/** "1:24" from seconds. */
export function stamp(sec) {
  if (sec == null || !Number.isFinite(Number(sec))) return '';
  const s = Math.max(0, Math.floor(Number(sec)));
  const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const r = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(r)}` : `${m}:${p(r)}`;
}

/** Sum of section weights, rounded to 2 decimals. */
export function weightSum(definition) {
  const t = (definition?.sections || []).reduce((a, s) => a + (Number(s.weight) || 0), 0);
  return Math.round(t * 100) / 100;
}

/** Question count / critical count of a definition. */
export function formCounts(definition) {
  const qs = questionsOf(definition);
  return { questions: qs.length, critical: qs.filter((q) => q.critical).length };
}

/** Section letters as in the mockup: A, B, C … */
export const sectionLetter = (i) => (i < 26 ? String.fromCharCode(65 + i) : String(i + 1));

/** Short date + time: "12 Dec 10:41". */
export function shortTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}
export function shortDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
}

// ── Activity wording (Activity Log + evaluation history) ──────────────────────

const changesText = (oldV, newV) => {
  const olds = Array.isArray(oldV?.answers) ? oldV.answers : [];
  const news = Array.isArray(newV?.answers) ? newV.answers : [];
  return news.map((n, i) => {
    const o = olds[i] && olds[i].question === n.question ? olds[i] : olds.find((x) => x.question === n.question);
    const moved = o && o.value !== n.value ? ` ${valueWord(o.value)} → ${valueWord(n.value)}` : '';
    const comment = n.comment_changed ? `${moved ? ',' : ''} comment changed` : '';
    return `"${n.question}"${moved}${comment}`;
  });
};
const totalText = (oldV, newV) => {
  const o = oldV?.critical_fail ? 'critical fail' : pct(oldV?.score);
  const n = newV?.critical_fail ? 'critical fail' : pct(newV?.score);
  return o === n ? `total ${n}` : `total ${o} → ${n}`;
};
const scoreOf = (v) => (v?.critical_fail ? `Critical fail · ${pct(0)}` : pct(v?.score));

/**
 * Short history line for one audit row of an evaluation (detail page): the actor is shown separately.
 * e.g. "submitted · 64 %", "edited · "Gave correct information" 6 → 5 · total 66 % → 64 %".
 */
export function historyText(h) {
  const o = h?.oldValue || {}; const n = h?.newValue || {};
  switch (h?.action) {
    case 'QM_EVALUATION_SUBMITTED': return `submitted · ${scoreOf(n)}`;
    case 'QM_EVALUATION_EDITED': {
      const parts = changesText(o, n);
      if (n.overall_comment_changed) parts.push('overall comment changed');
      parts.push(totalText(o, n));
      if (n.reason) parts.push(`reason: ${n.reason}`);
      return `edited · ${parts.join(' · ')}`;
    }
    case 'QM_EVALUATION_ACKNOWLEDGED': return 'acknowledged';
    case 'QM_EVALUATION_DISPUTED': return 'disputed';
    case 'QM_DISPUTE_ANSWERED': {
      if (n.outcome === 'change_score') {
        const parts = changesText(o, n);
        return `answered the dispute · changed the score${parts.length ? ` · ${parts.join(' · ')}` : ''} · total ${pct(o.score)} → ${pct(n.score)}`;
      }
      return `answered the dispute · score stays (${pct(n.score ?? o.score)})`;
    }
    case 'QM_EVALUATION_DELETED': return `deleted${n.reason ? ` · reason: ${n.reason}` : ''}`;
    default: return String(h?.action || 'changed').toLowerCase().replace(/^qm_/, '').replace(/_/g, ' ');
  }
}

const callOf = (v) => {
  const bits = [v?.queue, v?.agent_id ? `agent ${v.agent_id}` : null].filter(Boolean);
  return bits.length ? ` (${bits.join(', ')})` : '';
};
/** "09:58" — or "12 Dec 09:58" when the call was on another day than the log entry. */
export function callClock(iso, at) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return null;
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const ref = at ? new Date(at) : null;
  const sameDay = ref && !Number.isNaN(ref.getTime()) && ref.toDateString() === d.toDateString();
  return sameDay ? hm : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${hm}`;
}
/**
 * "evaluation of call 09:58 (SAPAPPS, Vikram N)" when the entry carries the call start time;
 * older entries (no call_started_at) keep "evaluation #41" plus whatever they carry.
 */
const evaluationOf = (r, v, { legacyCall = false } = {}) => {
  const clock = callClock(v?.call_started_at, r.at ?? r.created_at);
  if (!clock) return `evaluation #${r.entity_id}${legacyCall ? ` of a call${callOf(v)}` : ''}`;
  const who = v.agent_name || (v.agent_id ? `agent ${v.agent_id}` : null);
  const bits = [v.queue, who].filter(Boolean);
  return `evaluation of call ${clock}${bits.length ? ` (${bits.join(', ')})` : ''}`;
};
const formName = (r) => r.new_value?.name || r.old_value?.name;
const formRef = (r) => (formName(r) ? `"${formName(r)}"` : `#${r.entity_id}`);
const yesNo = (b) => (b ? 'yes' : 'no');

function formChanges(oldV = {}, newV = {}) {
  const parts = [];
  if ('name' in newV) parts.push(`name: "${oldV.name ?? '—'}" → "${newV.name}"`);
  if (newV.description_changed) parts.push('description changed');
  if ('queue_ids' in newV) parts.push('queues using it changed');
  if ('is_default' in newV) parts.push(`default form: ${yesNo(oldV.is_default)} → ${yesNo(newV.is_default)}`);
  return parts.length ? ` (${parts.join('; ')})` : '';
}

/** Activity Log sentences for the QM_* actions (merged into lib/activityText.js). */
export const QUALITY_SENTENCES = {
  QM_FORM_CREATED:   (r) => `Quality form ${formRef(r)} added${r.new_value?.is_default ? ' as the default form' : ''}`,
  QM_FORM_UPDATED:   (r) => `Quality form ${formRef(r)} changed${formChanges(r.old_value, r.new_value)}`,
  QM_FORM_PUBLISHED: (r) => {
    const v = r.new_value?.version; const prev = r.old_value?.version;
    return `Published ${formRef(r)} v${v ?? '—'}${prev ? ` (new evaluations use v${v}; earlier ones keep v${prev})` : ''}`;
  },
  QM_FORM_RETIRED:   (r) => `Retired quality form ${formRef(r)} (scored calls keep it; queues using it now use the default form)`,
  QM_FORM_DELETED:   (r) => `Quality form ${formRef(r)} removed (never published)`,
  QM_EVALUATION_SUBMITTED: (r) => `Submitted ${evaluationOf(r, r.new_value, { legacyCall: true })} · ${scoreOf(r.new_value)}`,
  QM_EVALUATION_EDITED: (r) => `Edited ${evaluationOf(r, r.new_value)} · ${historyText({ action: 'QM_EVALUATION_EDITED', oldValue: r.old_value, newValue: r.new_value }).replace(/^edited · /, '')}`,
  QM_EVALUATION_DELETED: (r) => `Deleted ${r.old_value?.call_started_at ? evaluationOf(r, r.old_value) : `evaluation #${r.entity_id}${callOf(r.old_value)}`} · was ${pct(r.old_value?.score)}${r.new_value?.reason ? ` · reason: ${r.new_value.reason}` : ''}`,
  QM_EVALUATION_ACKNOWLEDGED: (r) => `Acknowledged ${evaluationOf(r, r.new_value)} · ${pct(r.new_value?.score)}`,
  QM_EVALUATION_DISPUTED: (r) => `Disputed ${evaluationOf(r, r.new_value)} · ${pct(r.new_value?.score)}`,
  QM_DISPUTE_ANSWERED: (r) => `Answered the dispute on ${r.new_value?.call_started_at ? 'the ' : ''}${evaluationOf(r, r.new_value)} · ${historyText({ action: 'QM_DISPUTE_ANSWERED', oldValue: r.old_value, newValue: r.new_value }).replace(/^answered the dispute · /, '')}`,
};

// ── Form builder helpers ─────────────────────────────────────────────────────

let seq = 0;
/** A new id that does not clash with the ones in the definition. */
export function newId(prefix, definition) {
  const used = new Set();
  for (const s of definition?.sections || []) { used.add(s.id); for (const q of s.questions || []) used.add(q.id); }
  let id;
  do { seq += 1; id = `${prefix}${Date.now().toString(36).slice(-4)}${seq}`; } while (used.has(id));
  return id.slice(0, 32);
}

export const blankQuestion = (definition) => ({
  id: newId('q', definition), text: '', help: '', type: 'yes_no', allowNa: true, critical: false,
});
export const blankSection = (definition) => ({
  id: newId('s', definition), title: '', weight: '', questions: [blankQuestion(definition)],
});

/**
 * Problems that stop Publish, in plain words (the server checks again). Empty list = ready.
 * forPublish=false: what also stops Save draft (names, weights above 0, question texts, points).
 */
export function publishProblems(definition, { forPublish = true } = {}) {
  const out = [];
  const sections = definition?.sections || [];
  if (forPublish && !sections.length) out.push('Add at least one section.');
  sections.forEach((s, i) => {
    const name = `Section ${sectionLetter(i)}`;
    if (!String(s.title || '').trim()) out.push(`${name} needs a name.`);
    const w = Number(s.weight);
    if (!Number.isFinite(w) || w <= 0 || w > 100) out.push(`${name}: weight must be above 0 and at most 100.`);
    if (forPublish && !(s.questions || []).length) out.push(`${name} needs at least one question.`);
    (s.questions || []).forEach((q, j) => {
      if (!String(q.text || '').trim()) out.push(`${name}, question ${j + 1}: write the question.`);
      if (q.type === 'points') {
        const m = Number(q.maxPoints);
        if (!Number.isInteger(m) || m < 1 || m > 100) out.push(`${name}, question ${j + 1}: points from 1 to 100.`);
      }
    });
  });
  if (forPublish && sections.length && weightSum(definition) !== 100) out.push(`Weights add up to ${weightSum(definition)} %, not 100 %.`);
  return out;
}

/** The CSV the browser should save (Blob) under a filename. Kept in an object so tests can replace it. */
export const saveFile = {
  save(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename; a.style.display = 'none';
    document.body.appendChild(a);
    try { a.click(); } finally { a.remove(); setTimeout(() => URL.revokeObjectURL(url), 0); }
  },
};
