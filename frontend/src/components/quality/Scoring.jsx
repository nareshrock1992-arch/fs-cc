import { useState } from 'react';
import { MessageSquarePlus, Clock } from 'lucide-react';
import {
  BAND_BADGE, BAND_TEXT, answerText, pct, scoreBand, scoreLabel, sectionLetter, stamp, statusWord,
} from '../../lib/quality.js';

// QM1 shared pieces: score badge, the question list with answer controls (Evaluate, dispute
// "Change the score", form Preview), and the live total footer. The total comes from
// lib/qmScore.js — the same maths as the backend (services/qmScore.js).

export function ScoreBadge({ score, criticalFail = false, className = '' }) {
  const band = scoreBand(score, criticalFail);
  return (
    <span className={`inline-flex items-center rounded border px-1.5 py-px text-[0.6875rem] font-semibold tabular-nums whitespace-nowrap ${BAND_BADGE[band]} ${className}`}>
      {score == null && !criticalFail ? '—' : scoreLabel(score, criticalFail)}
    </span>
  );
}

const STATUS_CLS = {
  draft: 'border-border bg-surface-2 text-ink-dim',
  submitted: 'border-primary/25 bg-primary/10 text-primary',
  acknowledged: 'border-border bg-surface-2 text-ink-dim',
  disputed: 'border-status-onbreak/30 bg-status-onbreak/10 text-status-onbreak',
  dispute_answered: 'border-status-onbreak/30 bg-status-onbreak/10 text-status-onbreak',
};
export function StatusTag({ status }) {
  return (
    <span className={`inline-flex items-center rounded border px-1.5 py-px text-[0.6875rem] font-semibold whitespace-nowrap ${STATUS_CLS[status] || STATUS_CLS.draft}`}>
      {statusWord(status)}
    </span>
  );
}

export function CriticalTag() {
  return <span className="inline-flex items-center rounded border border-danger/30 bg-danger/10 text-danger px-1.5 py-px text-[0.6875rem] font-semibold">Critical</span>;
}

/** Segmented single choice. options: [{ value, label, tone? }] */
export function Segmented({ options, value, onChange, label, disabled = false, size = 'sm' }) {
  return (
    <div className="inline-flex shrink-0 rounded-md border border-border-strong overflow-hidden" role="group" aria-label={label}>
      {options.map((o) => {
        const on = value === o.value;
        const tone = on ? (o.tone === 'bad' ? 'bg-danger/10 text-danger font-semibold' : 'bg-primary/10 text-primary font-semibold')
          : 'bg-surface text-ink-dim hover:bg-surface-2';
        return (
          <button key={String(o.value)} type="button" aria-pressed={on} disabled={disabled}
            onClick={() => onChange(on && o.toggle ? null : o.value)}
            className={`${size === 'sm' ? 'px-2.5 py-1 text-xs' : 'px-3 py-1.5 text-[0.8125rem]'} tabular-nums border-r border-border last:border-r-0
              focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus/50 disabled:opacity-60 disabled:cursor-not-allowed ${tone}`}>
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

function AnswerControl({ q, value, onChange, disabled }) {
  const label = `Answer: ${q.text}`;
  if (q.type === 'yes_no') {
    const opts = [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No', tone: 'bad' }];
    if (q.allowNa) opts.push({ value: 'na', label: 'N/A' });
    return <Segmented options={opts} value={value} onChange={onChange} label={label} disabled={disabled} />;
  }
  if (q.type === 'scale') {
    const opts = [1, 2, 3, 4, 5].map((n) => ({ value: n, label: String(n) }));
    if (q.allowNa) opts.push({ value: 'na', label: 'N/A' });
    return <Segmented options={opts} value={value} onChange={onChange} label={label} disabled={disabled} />;
  }
  if (q.type === 'points') {
    const isNa = value === 'na';
    return (
      <span className="inline-flex items-center gap-2 shrink-0">
        <input type="number" min={0} max={q.maxPoints} step={1} disabled={disabled || isNa}
          className="input-sm w-16 text-right tabular-nums" aria-label={label}
          value={isNa || value == null ? '' : value}
          onChange={(e) => {
            const raw = e.target.value;
            if (raw === '') { onChange(null); return; }
            const n = Number(raw);
            onChange(Number.isInteger(n) ? Math.min(Math.max(n, 0), q.maxPoints) : null);
          }} />
        <span className="text-xs text-ink-faint whitespace-nowrap">of {q.maxPoints}</span>
        {q.allowNa && (
          <Segmented options={[{ value: 'na', label: 'N/A', toggle: true }]} value={value} onChange={(v) => onChange(v)}
            label={`N/A: ${q.text}`} disabled={disabled} />
        )}
      </span>
    );
  }
  return <span className="text-xs text-ink-faint">—</span>;
}

function QuestionRow({ q, a, onAnswer, disabled, comments, getTime, onJump }) {
  const [open, setOpen] = useState(Boolean(a?.comment));
  const value = a?.value ?? null;
  const showComment = comments && (open || a?.comment || a?.timestampSec != null);
  const now = getTime ? getTime() : null;
  return (
    <div className="px-4 py-2.5 border-b border-border last:border-b-0" data-question={q.id}>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-56">
          <p className="text-[0.8125rem] font-semibold text-ink">
            {q.text || <span className="text-ink-faint font-normal">Question not written yet</span>}
            {q.critical && <span className="ml-1.5 align-middle"><CriticalTag /></span>}
          </p>
          {q.help && <p className="text-xs text-ink-dim mt-0.5">{q.help}{q.critical ? ' If No, the whole call scores 0.' : ''}</p>}
          {!q.help && q.critical && <p className="text-xs text-ink-dim mt-0.5">If No, the whole call scores 0.</p>}
        </div>
        <AnswerControl q={q} value={value} disabled={disabled} onChange={(v) => onAnswer(q.id, { value: v })} />
      </div>
      {value === 'na' && <p className="text-xs text-ink-faint mt-1">N/A: left out of the score.</p>}
      {comments && !showComment && !disabled && (
        <button type="button" className="mt-1 inline-flex items-center gap-1 text-xs text-primary hover:underline"
          onClick={() => setOpen(true)} aria-label={`Add a comment: ${q.text}`}>
          <MessageSquarePlus size={12} aria-hidden="true" /> Comment
        </button>
      )}
      {showComment && (
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          {a?.timestampSec != null && (
            <button type="button" onClick={() => onJump?.(a.timestampSec)} disabled={!onJump}
              title={onJump ? 'Jump to this point in the recording' : undefined}
              className="inline-flex items-center rounded border border-warning/30 px-1.5 text-[0.6875rem] text-warning tabular-nums hover:bg-warning/10 disabled:hover:bg-transparent">
              {stamp(a.timestampSec)}
            </button>
          )}
          <input className="input-sm flex-1 min-w-[12rem]" maxLength={1000} disabled={disabled}
            aria-label={`Comment: ${q.text}`} placeholder="Comment (optional)"
            value={a?.comment || ''} onChange={(e) => onAnswer(q.id, { comment: e.target.value })} />
          {getTime && !disabled && (
            <button type="button" className="btn-secondary px-2.5 py-1 text-xs" disabled={now == null}
              title={now == null ? 'Play the recording first' : `Put ${stamp(now)} on this comment`}
              onClick={() => { const t = getTime(); if (t != null) onAnswer(q.id, { timestampSec: Math.floor(t) }); }}>
              <Clock size={12} aria-hidden="true" /> Add timestamp
            </button>
          )}
          {a?.timestampSec != null && !disabled && (
            <button type="button" className="text-xs text-ink-faint hover:text-ink" aria-label={`Remove the timestamp: ${q.text}`}
              onClick={() => onAnswer(q.id, { timestampSec: null })}>Remove time</button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The questions of a form version, grouped by section.
 * answers: { [questionId]: { value, comment, timestampSec } }; onAnswer(questionId, patch).
 */
export function ScoringQuestions({ definition, answers = {}, onAnswer, breakdown, disabled = false, comments = true, getTime, onJump }) {
  const bySection = new Map((breakdown?.sections || []).map((s) => [s.id, s]));
  return (
    <div>
      {(definition?.sections || []).map((s, i) => {
        const b = bySection.get(s.id);
        return (
          <div key={s.id} role="group" aria-label={`Section ${sectionLetter(i)}: ${s.title}`}>
            <div className="flex items-center justify-between gap-3 px-4 py-1.5 bg-surface-2 border-b border-border text-xs font-semibold text-ink">
              <span>{sectionLetter(i)} · {s.title || 'Untitled section'}</span>
              <span className="font-normal text-ink-dim tabular-nums">
                {pct(s.weight)}{b && b.score != null ? ` · section ${pct(b.score)}` : ''}
              </span>
            </div>
            {(s.questions || []).map((q) => (
              <QuestionRow key={q.id} q={q} a={answers[q.id]} onAnswer={onAnswer} disabled={disabled}
                comments={comments} getTime={getTime} onJump={onJump} />
            ))}
          </div>
        );
      })}
    </div>
  );
}

/** Live total: "70 %", how it adds up, and the critical-fail state. */
export function ScoreTotal({ breakdown, definition, note, children }) {
  const fail = Boolean(breakdown?.criticalFail);
  const band = scoreBand(breakdown?.score, fail);
  const failedTexts = fail ? (breakdown.criticalFailed || []).map((id) => {
    for (const s of definition?.sections || []) for (const q of s.questions || []) if (q.id === id) return q.text;
    return id;
  }) : [];
  const parts = (breakdown?.sections || []).filter((s) => s.contribution != null).map((s) => s.contribution);
  const counts = breakdown ? `${breakdown.answered} of ${breakdown.total} answered${breakdown.na ? `, ${breakdown.na} N/A` : ''}` : '';
  return (
    <div className={`flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5 border-t border-border rounded-b-md ${fail ? 'bg-danger/5' : 'bg-surface-raised'}`}
      aria-live="polite">
      <div>
        <p className="text-xs text-ink-faint">Total</p>
        <p className={`text-2xl font-bold tabular-nums leading-tight ${BAND_TEXT[band]}`} data-testid="score-total">
          {breakdown?.score == null && !fail ? '—' : pct(fail ? 0 : breakdown.score)}
        </p>
      </div>
      <div className="flex-1 min-w-[12rem] text-xs text-ink-dim">
        {fail ? (
          <>
            <span className="inline-flex items-center rounded border border-danger/30 bg-danger/10 text-danger px-1.5 py-px text-[0.6875rem] font-semibold">Critical fail</span>
            <p className="mt-1">
              {failedTexts.map((t) => `"${t}"`).join(', ')} {failedTexts.length > 1 ? 'were' : 'was'} No.
              {breakdown.wouldHaveBeen != null && <> Without that question the total would be <b className="tabular-nums">{pct(breakdown.wouldHaveBeen)}</b>.</>}
            </p>
          </>
        ) : (
          <p>
            {parts.length > 1 ? `${parts.join(' + ')} · ` : ''}{counts || 'Nothing answered yet'}
            {breakdown?.score == null && breakdown?.answered > 0 ? ' · every answer is N/A, so there is no score' : ''}
          </p>
        )}
        {note && <p className="mt-0.5">{note}</p>}
      </div>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </div>
  );
}

/** Answers object → API list (only questions with something in them). */
export function answersToApi(answers) {
  return Object.entries(answers || {})
    .filter(([, a]) => a && (a.value != null || (a.comment && a.comment.trim()) || a.timestampSec != null))
    .map(([questionId, a]) => {
      const out = { questionId, value: a.value ?? null };
      if (a.comment && a.comment.trim()) out.comment = a.comment.trim();
      if (a.timestampSec != null) out.timestampSec = a.timestampSec;
      return out;
    });
}

/** API answers list → answers object. */
export function answersFromApi(list) {
  const out = {};
  for (const a of list || []) out[a.questionId] = { value: a.value ?? null, comment: a.comment || '', timestampSec: a.timestampSec ?? null };
  return out;
}

/** Answers object → the list the score maths reads. */
export const answersForScore = (answers) =>
  Object.entries(answers || {}).filter(([, a]) => a?.value != null).map(([questionId, a]) => ({ questionId, value: a.value }));

/** Read-only answers table (detail page). */
export function AnswersTable({ answers, onJump }) {
  return (
    <div className="overflow-x-auto">
      <table className="data-table">
        <thead><tr><th className="th">Question</th><th className="th">Answer</th><th className="th">Comment</th></tr></thead>
        <tbody>
          {(answers || []).map((a) => (
            <tr key={a.questionId} className="tr-row align-top">
              <td className="td">{a.questionText}{a.critical && <span className="ml-1.5"><CriticalTag /></span>}</td>
              <td className={`td tabular-nums whitespace-nowrap ${a.value === 'no' ? 'text-danger' : ''}`}>{answerText(a.value, a)}</td>
              <td className="td">
                {a.timestampSec != null && (
                  <button type="button" disabled={!onJump} onClick={() => onJump?.(a.timestampSec)}
                    className="mr-1.5 inline-flex items-center rounded border border-warning/30 px-1.5 text-[0.6875rem] text-warning tabular-nums">
                    {stamp(a.timestampSec)}
                  </button>
                )}
                {a.comment || (a.timestampSec == null ? <span className="text-ink-faint">—</span> : null)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
