import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Pencil, Trash2 } from 'lucide-react';
import { Quality } from '../../api/client.js';
import Panel from '../../components/Panel.jsx';
import LoadingState from '../../components/LoadingState.jsx';
import RecordingPlayer from '../../components/reports/RecordingPlayer.jsx';
import {
  AnswersTable, ScoreTotal, ScoringQuestions, Segmented, StatusTag, answersForScore, answersFromApi, answersToApi,
} from '../../components/quality/Scoring.jsx';
import { RecordingLine } from './EvaluateCall.jsx';
import { useAuth } from '../../hooks/useAuth.js';
import {
  BAND_TEXT, apiError, historyText, isAdminUser, pct, scoreBand, scoreEvaluation, shortDate, shortTime,
} from '../../lib/quality.js';

// QM1 screen 5 — evaluation detail: score, form version, evaluator, recording, history (Activity
// Log lines of this evaluation), the dispute with one reply (Score stays / Change the score), answers.

const OUTCOMES = [
  { value: 'score_stays', label: 'Score stays' },
  { value: 'change_score', label: 'Change the score' },
];
const OUTCOME_WORDS = { score_stays: 'Score stays', change_score: 'Score changed' };

export default function EvaluationDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const isAdmin = isAdminUser(user);
  const [ev, setEv] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [player, setPlayer] = useState(null);
  const [seekTo, setSeekTo] = useState(null);
  // Dispute reply
  const [reply, setReply] = useState('');
  const [outcome, setOutcome] = useState(null);
  const [newAnswers, setNewAnswers] = useState({});
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  // Delete
  const [deleting, setDeleting] = useState(false);
  const [delReason, setDelReason] = useState('');

  const load = useCallback(async () => {
    setLoading(true); setLoadError(null);
    try {
      const e = await Quality.evaluation(id);
      setEv(e);
      setNewAnswers(answersFromApi(e.answers));
    } catch (err) {
      setLoadError(apiError(err, 'The evaluation could not be loaded. Try again.'));
    } finally { setLoading(false); }
  }, [id]);
  useEffect(() => { load(); }, [load]);

  const newBreakdown = useMemo(() => (ev?.definition ? scoreEvaluation(ev.definition, answersForScore(newAnswers)) : null), [ev, newAnswers]);
  const marks = useMemo(() => (ev?.answers || []).map((a) => a.timestampSec).filter((t) => t != null), [ev]);

  async function sendReply() {
    if (!reply.trim()) { setError('Write your reply to the agent.'); return; }
    if (!outcome) { setError('Choose an outcome: Score stays or Change the score.'); return; }
    setBusy('reply'); setError(null);
    try {
      const body = { reply: reply.trim(), outcome };
      if (outcome === 'change_score') body.answers = answersToApi(newAnswers);
      const e = await Quality.replyDispute(ev.id, body);
      setEv(e); setOutcome(null); setReply('');
    } catch (err) {
      setError(apiError(err, 'The reply could not be sent. Try again.'));
    } finally { setBusy(null); }
  }

  async function remove() {
    const draft = ev.status === 'draft';
    if (!draft && !delReason.trim()) { setError('Give a reason for deleting this evaluation.'); return; }
    setBusy('delete'); setError(null);
    try {
      await Quality.deleteEvaluation(ev.id, delReason.trim() || 'Draft discarded');
      navigate('/reports/call-history');
    } catch (err) {
      setError(apiError(err, 'The evaluation could not be deleted. Try again.'));
      setBusy(null);
    }
  }

  if (loading) return <div className="card p-4"><LoadingState rows={4} cols={3} label="Loading the evaluation…" /></div>;
  if (loadError) {
    return (
      <div className="max-w-3xl card p-6 text-center">
        <p className="text-sm text-danger mb-2" role="alert">{loadError}</p>
        <Link to="/reports/call-history" className="btn-secondary">Back to Call History</Link>
      </div>
    );
  }

  const band = scoreBand(ev.score, ev.criticalFail);
  const d = ev.dispute;
  const waiting = d && !d.repliedAt;
  const older = ev.form?.currentVersion != null && ev.form.currentVersion !== ev.form.version;
  const editPath = `/quality/calls/${encodeURIComponent(ev.callUuid)}?evaluation=${ev.id}`;

  return (
    <div className="space-y-3">
      <Link to="/reports/call-history" className="inline-flex items-center gap-1 text-xs text-ink-dim hover:text-ink"><ArrowLeft size={13} aria-hidden="true" /> Call History</Link>
      <div className="grid gap-4 items-start xl:grid-cols-[5fr_7fr]">
        <div className="space-y-4 min-w-0">
          <Panel title={`${ev.agentName || ev.agentId || '—'} · ${ev.queue || '—'} · ${shortTime(ev.callStartedAt)}`}
            action={<StatusTag status={ev.status} />}>
            <div className="flex flex-wrap items-start gap-x-6 gap-y-3 mb-3">
              <div>
                <p className="text-xs text-ink-faint">Score</p>
                <p className={`text-2xl font-bold tabular-nums leading-tight ${BAND_TEXT[band]}`} data-testid="detail-score">
                  {ev.criticalFail ? pct(0) : pct(ev.score)}
                </p>
                {ev.criticalFail && (
                  <p className="text-xs text-danger font-semibold">Critical fail{ev.wouldHaveBeen != null ? <span className="font-normal text-ink-dim"> · would have been {pct(ev.wouldHaveBeen)}</span> : ''}</p>
                )}
              </div>
              <div className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs min-w-0 flex-1">
                <span className="text-ink-faint">Form</span>
                <span>{ev.form?.name ?? ev.formName} <span className="text-ink-dim">v{ev.form?.version ?? ev.version}</span>{older ? <span className="text-ink-faint"> (current is v{ev.form.currentVersion})</span> : ''}</span>
                <span className="text-ink-faint">Evaluator</span>
                <span>{ev.evaluator?.name ?? ev.evaluatorName ?? '—'}{ev.submittedAt ? ` · submitted ${shortTime(ev.submittedAt)}` : ' · not submitted yet'}</span>
                <span className="text-ink-faint">Recording</span>
                <span>
                  <RecordingLine recording={ev.recording} open={Boolean(player)} onPlay={() => setPlayer({ n: Date.now() })} />
                  {ev.recording?.status === 'available' && !player && ev.recording.availableUntil
                    ? <span className="text-ink-faint"> available until {shortDate(ev.recording.availableUntil)}</span> : null}
                </span>
              </div>
            </div>
            {player && (
              <div className="-mx-4 mb-3 border-y border-border">
                <RecordingPlayer key={player.n} callUuid={ev.callUuid} recording={null} isAdmin={isAdmin} showHold={false} marks={marks} seekTo={seekTo}
                  onClose={() => setPlayer(null)} />
              </div>
            )}
            {ev.overallComment && (
              <div className="mb-3">
                <p className="text-xs text-ink-faint mb-1">Overall comment</p>
                <p className="border-l-[3px] border-border-strong bg-surface-raised px-3 py-1.5 text-[0.8125rem] text-ink whitespace-pre-wrap">{ev.overallComment}</p>
              </div>
            )}
            <p className="text-xs text-ink-faint mb-1">History</p>
            <ul className="text-xs" aria-label="History">
              {(ev.history || []).map((h, i) => (
                <li key={i} className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-3 py-1.5 border-b border-border last:border-b-0">
                  <span className="text-ink-faint tabular-nums">{shortTime(h.at)}</span>
                  <span><b className="text-ink">{h.actor || '—'}</b> {historyText(h)}</span>
                </li>
              ))}
              {(ev.history || []).length === 0 && <li className="py-1.5 text-ink-faint">— nothing recorded yet</li>}
              {waiting && (
                <li className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-3 py-1.5">
                  <span className="text-ink-faint">—</span>
                  <span className="text-ink-dim">Waiting for a reply from a {ev.queue || 'queue'} supervisor or an admin</span>
                </li>
              )}
            </ul>
            {(ev.can?.edit || ev.can?.delete) && (
              <div className="mt-3 pt-3 border-t border-border flex flex-wrap items-center gap-2">
                {ev.can?.edit && (
                  <Link to={editPath} className="btn-secondary px-3 py-1.5 text-xs"><Pencil size={13} aria-hidden="true" />
                    {ev.status === 'draft' ? 'Continue scoring' : ev.can.editNeedsReason ? 'Edit (with a reason)' : 'Edit'}
                  </Link>
                )}
                {ev.can?.delete && !deleting && (
                  <button type="button" className="btn-secondary px-3 py-1.5 text-xs" onClick={() => setDeleting(true)}>
                    <Trash2 size={13} aria-hidden="true" /> {ev.status === 'draft' ? 'Discard draft' : 'Delete'}
                  </button>
                )}
                {deleting && (
                  <span className="flex flex-wrap items-center gap-2 w-full">
                    {ev.status !== 'draft' && (
                      <input className="input-sm flex-1 min-w-[12rem]" maxLength={500} aria-label="Reason for deleting"
                        placeholder="Why is this evaluation deleted? (kept in the Activity Log)" value={delReason} onChange={(e) => setDelReason(e.target.value)} />
                    )}
                    <button type="button" className="btn-danger px-3 py-1.5 text-xs" disabled={busy === 'delete'} onClick={remove}>
                      {ev.status === 'draft' ? 'Discard draft' : 'Delete evaluation'}
                    </button>
                    <button type="button" className="btn-secondary px-3 py-1.5 text-xs" onClick={() => { setDeleting(false); setDelReason(''); }}>Cancel</button>
                  </span>
                )}
              </div>
            )}
            {error && !ev.can?.reply && <p className="mt-2 text-sm text-danger" role="alert">{error}</p>}
          </Panel>
        </div>

        <div className="space-y-4 min-w-0">
          {d && (
            <Panel title="Dispute" eyebrow={d.repliedAt ? 'answered' : 'one reply; the agent cannot reopen it'}>
              <p className="text-xs text-ink-faint">{ev.agentName || ev.agentId} · {shortTime(d.createdAt)}</p>
              <p className="my-1.5 border-l-[3px] border-border-strong bg-surface-raised px-3 py-1.5 text-[0.8125rem] text-ink whitespace-pre-wrap">{d.reason}</p>
              {d.repliedAt ? (
                <div className="mt-3">
                  <p className="text-xs text-ink-faint">{d.repliedBy} · {shortTime(d.repliedAt)} · <b className="text-ink">{OUTCOME_WORDS[d.outcome] || d.outcome}</b>
                    {d.outcome === 'change_score' ? <span className="tabular-nums"> · {pct(d.oldScore)} → {pct(d.newScore)}</span> : ''}</p>
                  <p className="my-1.5 border-l-[3px] border-primary/40 bg-surface-raised px-3 py-1.5 text-[0.8125rem] text-ink whitespace-pre-wrap">{d.reply}</p>
                </div>
              ) : ev.can?.reply ? (
                <div className="mt-3 space-y-3">
                  <label className="block">
                    <span className="block text-[0.8125rem] font-semibold text-ink mb-1">Your reply</span>
                    <textarea className="field-input min-h-[4.5rem]" maxLength={2000} aria-label="Your reply" value={reply}
                      onChange={(e) => { setReply(e.target.value); setError(null); }} />
                  </label>
                  <div>
                    <span className="block text-[0.8125rem] font-semibold text-ink mb-1">Outcome</span>
                    <Segmented options={OUTCOMES} value={outcome} onChange={(v) => { setOutcome(v); setError(null); }} label="Outcome" size="md" />
                    <p className="text-xs text-ink-dim mt-1">
                      {outcome === 'change_score'
                        ? <>Change the answers below; old and new values go to the Activity Log. New score after save: <b className="tabular-nums">{newBreakdown?.criticalFail ? `Critical fail · ${pct(0)}` : pct(newBreakdown?.score)}</b>.</>
                        : '“Change the score” opens the answers for editing; old and new values go to the Activity Log.'}
                    </p>
                  </div>
                  {error && <p className="text-sm text-danger" role="alert">{error}</p>}
                  <div className="text-right">
                    <button type="button" className="btn-primary" disabled={busy === 'reply'} onClick={sendReply}>{busy === 'reply' ? 'Sending…' : 'Send reply'}</button>
                  </div>
                </div>
              ) : (
                <p className="mt-2 text-xs text-ink-dim">A supervisor of {ev.queue || 'this queue'} with “Evaluate calls”, or an admin, replies here.</p>
              )}
            </Panel>
          )}

          {outcome === 'change_score' && ev.can?.reply ? (
            <section className="card" aria-label="Change the answers">
              <div className="flex items-center justify-between gap-2 px-4 py-2 border-b border-border min-h-[2.75rem]">
                <h2 className="text-section-title">Answers <span className="ml-1.5 text-xs font-normal text-ink-faint">change them for the new score</span></h2>
              </div>
              <ScoringQuestions definition={ev.definition} answers={newAnswers} breakdown={newBreakdown}
                onAnswer={(qId, patch) => setNewAnswers((a) => ({ ...a, [qId]: { ...a[qId], ...patch } }))} />
              <ScoreTotal breakdown={newBreakdown} definition={ev.definition} note={`Score now: ${ev.criticalFail ? 'critical fail' : pct(ev.score)}. Saved when you send the reply.`} />
            </section>
          ) : (
            <Panel title="Answers" eyebrow={`question text as it was in v${ev.form?.version ?? ev.version}`} noPad>
              <AnswersTable answers={ev.answers} onJump={player ? (t) => setSeekTo({ t, n: Date.now() }) : undefined} />
            </Panel>
          )}
        </div>
      </div>
    </div>
  );
}
