// QM1 "My evaluations" — pure helpers (no React, no network) for the desk Quality page.
// Score and comments only: the desk never offers call recordings (owner decision 1).

export const REASON_MAX = 2000;

/** Status shown to the agent: label + badge tone (colour is always paired with text). */
const STATUS = {
  submitted:        { label: 'New',              tone: 'busy' },
  acknowledged:     { label: 'Acknowledged',     tone: 'neutral' },
  disputed:         { label: 'Disputed',         tone: 'break' },
  dispute_answered: { label: 'Dispute answered', tone: 'break' },
};

export function statusInfo(status) {
  return STATUS[status] || { label: status ? String(status) : 'Unknown', tone: 'neutral' };
}

/** Score badge: >= 85 green, 70–84.99 plain, < 70 amber, critical fail red (QM1 colour bands). */
export function scoreInfo(score, criticalFail) {
  if (criticalFail) return { label: 'Critical fail', tone: 'error' };
  if (score === null || score === undefined || Number.isNaN(Number(score))) return { label: 'No score', tone: 'neutral' };
  const n = Number(score);
  const label = `${formatPct(n)} %`;
  if (n >= 85) return { label, tone: 'ok' };
  if (n >= 70) return { label, tone: 'neutral' };
  return { label, tone: 'warn' };
}

/** 64 -> "64", 74.5 -> "74.5", 81.25 -> "81.25" (server rounds; we only drop trailing zeros). */
export function formatPct(n) {
  return String(Math.round(Number(n) * 100) / 100);
}

/** Recorded answer in plain words. */
export function answerLabel(q) {
  const v = q?.value;
  if (v === null || v === undefined || v === '') return 'Not answered';
  if (v === 'na') return 'N/A';
  if (q.type === 'yes_no') return v === 'yes' ? 'Yes' : v === 'no' ? 'No' : String(v);
  if (q.type === 'scale') return `${v} of 5`;
  if (q.type === 'points') return q.maxPoints ? `${v} of ${q.maxPoints}` : String(v);
  return String(v);
}

/** True when the answer lost marks (shown in the warning colour, with the text itself). */
export function answerLostMarks(q) {
  const v = q?.value;
  if (v === 'no') return true;
  if (q?.type === 'scale' && typeof v === 'number') return v < 3;
  if (q?.type === 'points' && typeof v === 'number' && q.maxPoints) return v / q.maxPoints < 0.5;
  return false;
}

/** 130 -> "2:10", 3725 -> "1:02:05". Position in the call the evaluator noted (text only). */
export function formatOffset(sec) {
  if (sec === null || sec === undefined || Number.isNaN(Number(sec))) return null;
  const s = Math.max(0, Math.floor(Number(sec)));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

/** Caller number shortened as in the mockup: "+91 90•• ••• 227". Short numbers stay as they are. */
export function maskNumber(n) {
  if (!n) return null;
  const s = String(n);
  const digits = s.replace(/\D/g, '');
  if (digits.length < 7) return s;
  const plus = s.trim().startsWith('+') ? '+' : '';
  return `${plus}${digits.slice(0, 4)}•• ••• ${digits.slice(-3)}`;
}

/** "12 Dec 09:58" in the browser's locale/time zone. */
export function shortWhen(iso) {
  if (!iso) return '—';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '—';
  const d = new Date(t);
  const date = d.toLocaleDateString([], { day: 'numeric', month: 'short' });
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return `${date} ${time}`;
}

/** Dispute reason check before sending. Returns an error text or null. */
export function disputeReasonError(reason) {
  const r = typeof reason === 'string' ? reason.trim() : '';
  if (!r) return 'Say why you disagree with this score. A reason is required to dispute.';
  if (r.length > REASON_MAX) return `Keep the reason under ${REASON_MAX} characters.`;
  return null;
}

/** Outcome of an answered dispute in plain words. */
export function disputeOutcomeLabel(d) {
  if (!d?.reply) return null;
  if (d.outcome === 'change_score') {
    const from = d.oldScore === null || d.oldScore === undefined ? '—' : `${formatPct(d.oldScore)} %`;
    const to = d.newScore === null || d.newScore === undefined ? '—' : `${formatPct(d.newScore)} %`;
    return `Score changed from ${from} to ${to}`;
  }
  return 'Score stays';
}

/** Apply a changed evaluation (after acknowledge / dispute) to the list rows. */
export function mergeRow(rows, ev) {
  return rows.map((r) => (r.id === ev.id
    ? { ...r, status: ev.status, isNew: ev.status === 'submitted', score: ev.score, criticalFail: ev.criticalFail }
    : r));
}
