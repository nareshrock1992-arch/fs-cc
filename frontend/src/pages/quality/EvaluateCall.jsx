import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Play } from 'lucide-react';
import { Quality } from '../../api/client.js';
import Panel from '../../components/Panel.jsx';
import LoadingState from '../../components/LoadingState.jsx';
import RecordingPlayer from '../../components/reports/RecordingPlayer.jsx';
import {
  ScoreBadge, ScoreTotal, ScoringQuestions, StatusTag, answersForScore, answersFromApi, answersToApi,
} from '../../components/quality/Scoring.jsx';
import { useAuth } from '../../hooks/useAuth.js';
import { useUnsavedGuard } from '../../hooks/useUnsavedGuard.js';
import { clock } from '../../lib/recording.js';
import {
  apiError, isAdminUser, questionsOf, reasonWord, scoreEvaluation, shortDate, shortTime,
} from '../../lib/quality.js';

// QM1 screen 4 — Evaluate call: the call and its recording on the left (timestamp marks on the
// bar), the form on the right with a live total (same maths as the backend), Save draft / Submit.
// Also used to edit a submitted evaluation (?evaluation=<id>), with a reason when an admin edits
// after the lock.

const kvRow = 'grid grid-cols-[7.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[0.8125rem]';

export function RecordingLine({ recording, onPlay, open }) {
  if (recording?.status === 'available') {
    return open ? null : (
      <button type="button" className="btn-secondary px-3 py-1.5 text-xs" onClick={onPlay}>
        <Play size={13} aria-hidden="true" /> Play recording
      </button>
    );
  }
  if (recording?.status === 'deleted') return <span className="text-ink-faint">— recording no longer available (past the keep period). The score and comments stay.</span>;
  return <span className="text-ink-faint">— no recording. You can still score the call.</span>;
}

export default function EvaluateCall() {
  const { callUuid } = useParams();
  const [params] = useSearchParams();
  const evalParam = params.get('evaluation');
  const navigate = useNavigate();
  const { user } = useAuth();
  const isAdmin = isAdminUser(user);

  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [evaluation, setEvaluation] = useState(null); // existing (draft or submitted) being edited
  const [formId, setFormId] = useState(null);
  const [definition, setDefinition] = useState(null);
  const [formInfo, setFormInfo] = useState(null);     // { name, version }
  const [defError, setDefError] = useState(null);
  const [answers, setAnswers] = useState({});
  const [overall, setOverall] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const [savedAt, setSavedAt] = useState(null);
  const [player, setPlayer] = useState(null);         // { n } while open
  const [time, setTime] = useState(null);
  const [seekTo, setSeekTo] = useState(null);
  const [dirty, setDirty] = useState(false);          // answers / comment / reason changed since load or save
  useUnsavedGuard(dirty);

  const takeEvaluation = useCallback((ev) => {
    setEvaluation(ev);
    setFormId(ev.form?.id ?? ev.formId);
    setDefinition(ev.definition);
    setFormInfo({ name: ev.form?.name ?? ev.formName, version: ev.form?.version ?? ev.version });
    setAnswers(answersFromApi(ev.answers));
    setOverall(ev.overallComment || '');
    setDirty(false);
  }, []);

  const load = useCallback(async () => {
    setLoading(true); setLoadError(null);
    try {
      const d = await Quality.call(callUuid);
      setData(d);
      // An evaluation to continue: the one in the link, else my own draft on this call.
      const mineDraft = (d.evaluations || []).find((e) => e.status === 'draft' && e.mine === true);
      const evId = evalParam || mineDraft?.id;
      if (evId) {
        takeEvaluation(await Quality.evaluation(evId));
      } else if (d.suggestedForm) {
        setFormId(d.suggestedForm.formId);
        setDefinition(d.suggestedForm.definition);
        setFormInfo({ name: d.suggestedForm.name, version: d.suggestedForm.version });
      }
    } catch (err) {
      setLoadError(apiError(err, 'The call could not be loaded. Try again.'));
    } finally { setLoading(false); }
  }, [callUuid, evalParam, takeEvaluation]);
  useEffect(() => { load(); }, [load]);

  async function pickForm(id) {
    const f = (data?.forms || []).find((x) => String(x.formId) === String(id));
    if (!f) return;
    setFormId(f.formId); setDefError(null); setAnswers({});
    if (data.suggestedForm && f.formId === data.suggestedForm.formId) {
      setDefinition(data.suggestedForm.definition); setFormInfo({ name: f.name, version: f.version });
      return;
    }
    setDefinition(null);
    try {
      const v = await Quality.formVersion(f.formId, f.version);
      setDefinition(v.definition); setFormInfo({ name: v.name ?? f.name, version: v.version ?? f.version });
    } catch (err) {
      setDefError(apiError(err, 'This form could not be loaded.'));
    }
  }

  const breakdown = useMemo(() => (definition ? scoreEvaluation(definition, answersForScore(answers)) : null), [definition, answers]);
  const marks = useMemo(() => Object.values(answers).map((a) => a?.timestampSec).filter((t) => t != null), [answers]);
  const onAnswer = (qId, patch) => { setAnswers((a) => ({ ...a, [qId]: { ...a[qId], ...patch } })); setError(null); setDirty(true); };

  const editingSubmitted = evaluation && evaluation.status !== 'draft';
  const needsReason = Boolean(editingSubmitted && evaluation.can?.editNeedsReason);
  const formCount = (data?.forms || []).length;
  const canWork = evaluation ? Boolean(evaluation.can?.edit ?? true) : Boolean(data?.canEvaluate && (definition || formCount));
  const showFormPick = !evaluation && Boolean(data?.canEvaluate) && formCount > 0 && (formCount > 1 || !data?.suggestedForm);

  async function persist(submit) {
    const missing = definition ? questionsOf(definition).filter((q) => answers[q.id]?.value == null).length : 0;
    if (submit && (missing || !overall.trim())) {
      setError(missing
        ? `Answer every question (or N/A) before you submit: ${missing} still open.`
        : 'Write an overall comment before you submit.');
      return;
    }
    if (needsReason && !reason.trim()) { setError('Give a reason: this evaluation is locked, so the change is recorded with your reason.'); return; }
    setBusy(submit ? 'submit' : 'save'); setError(null);
    const body = { answers: answersToApi(answers), overallComment: overall.trim() || undefined };
    try {
      let ev;
      if (evaluation) {
        ev = await Quality.updateEvaluation(evaluation.id, {
          ...body, ...(evaluation.status === 'draft' ? { submit } : {}), ...(needsReason ? { reason: reason.trim() } : {}),
        });
      } else {
        ev = await Quality.createEvaluation({ callUuid, formId, ...body, submit });
      }
      setDirty(false);
      if (submit || editingSubmitted) { navigate(`/quality/evaluations/${ev.id}`); return; }
      setEvaluation(ev);
      setSavedAt(new Date().toISOString());
    } catch (err) {
      setError(apiError(err, submit ? 'The evaluation could not be submitted. Try again.' : 'The draft could not be saved. Try again.'));
    } finally { setBusy(null); }
  }

  if (loading) return <div className="card p-4"><LoadingState rows={4} cols={3} label="Loading the call…" /></div>;
  if (loadError) {
    return (
      <div className="max-w-3xl card p-6 text-center">
        <p className="text-sm text-danger mb-2" role="alert">{loadError}</p>
        <Link to="/reports/call-history" className="btn-secondary">Back to Call History</Link>
      </div>
    );
  }

  const c = data.call || {};
  const others = (data.evaluations || []).filter((e) => e.id !== evaluation?.id);
  const formSource = evaluation ? null
    : data.suggestedForm && String(formId) === String(data.suggestedForm.formId)
      ? (data.suggestedForm.source === 'queue' ? 'Queue form, chosen for you.' : 'Default form, chosen for you (this queue has no form of its own).')
      : 'Chosen by you.';

  return (
    <div className="space-y-3">
      <Link to="/reports/call-history" className="inline-flex items-center gap-1 text-xs text-ink-dim hover:text-ink"><ArrowLeft size={13} aria-hidden="true" /> Call History</Link>
      <div className="grid gap-4 items-start xl:grid-cols-[5fr_7fr]">
        <div className="space-y-4 min-w-0">
          <Panel title={`Call ${shortTime(c.startTime)}`} eyebrow={c.queue} noPad>
            <div className="p-4">
              <div className={kvRow}>
                <span className="text-ink-faint">Agent</span>
                <span><b>{c.agentName || c.agentId || '—'}</b>{c.agentName && c.agentId ? ` (${c.agentId})` : ''}</span>
                <span className="text-ink-faint">Caller</span>
                <span>{c.callerName ? `${c.callerName} (${c.ani || '—'})` : (c.ani || 'Anonymous')}</span>
                <span className="text-ink-faint">Wait / talk</span>
                <span className="tabular-nums">{clock(c.waitSeconds)} / {clock(c.talkSeconds)}</span>
                <span className="text-ink-faint">Disposition</span>
                <span>{c.outcomeName || '—'}{c.outcomeNotes ? ` · “${c.outcomeNotes}”` : ''}</span>
                <span className="text-ink-faint">Form</span>
                <span>
                  {!showFormPick ? (
                    formInfo ? <>{formInfo.name} · v{formInfo.version}</> : <span className="text-ink-faint">— no published form for this queue and no default form</span>
                  ) : (
                    <select className="input-sm w-auto max-w-full" aria-label="Form" value={formId ?? ''} onChange={(e) => pickForm(e.target.value)}>
                      {formId == null && <option value="">Pick a form</option>}
                      {data.forms.map((f) => <option key={f.formId} value={f.formId}>{f.name} · v{f.version}</option>)}
                    </select>
                  )}
                  {formSource && formInfo && <span className="block text-xs text-ink-dim mt-0.5">{formSource}{(data.forms || []).length > 1 ? ' You may pick another published form.' : ''}</span>}
                  {defError && <span className="block text-xs text-danger mt-0.5" role="alert">{defError}</span>}
                </span>
              </div>
            </div>
            <div className="border-t border-border">
              {player ? (
                <RecordingPlayer key={player.n} callUuid={c.callUuid || callUuid} recording={null} isAdmin={isAdmin} showHold={false}
                  marks={marks} onTimeChange={setTime} seekTo={seekTo}
                  onClose={() => { setPlayer(null); setTime(null); }} />
              ) : (
                <div className="px-4 py-3 bg-surface-2 text-[0.8125rem]">
                  <RecordingLine recording={data.recording} onPlay={() => setPlayer({ n: Date.now() })} />
                </div>
              )}
              {data.recording?.status === 'available' && (
                <p className="px-4 pb-3 pt-1 bg-surface-2 text-xs text-ink-dim">
                  Amber marks are your timestamps; click one to jump there.
                  {data.recording.availableUntil ? ` Kept until ${shortDate(data.recording.availableUntil)}.` : ''}
                </p>
              )}
            </div>
          </Panel>

          {others.length > 0 && (
            <Panel title="Other evaluations of this call" noPad>
              <ul>
                {others.map((e) => (
                  <li key={e.id} className="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-border last:border-b-0 text-[0.8125rem]">
                    <Link to={`/quality/evaluations/${e.id}`} className="text-primary hover:underline">{e.formName} · v{e.version}</Link>
                    <ScoreBadge score={e.score} criticalFail={e.criticalFail} /><StatusTag status={e.status} />
                    <span className="text-xs text-ink-faint">{e.evaluatorName}</span>
                  </li>
                ))}
              </ul>
            </Panel>
          )}
        </div>

        <div className="min-w-0">
          {!canWork ? (
            <Panel title="Scoring">
              <p className="text-sm text-ink-dim" role="status">
                {data.reason ? `This call cannot be scored by you: ${reasonWord(data.reason)}.`
                  : !definition ? 'There is no published quality form for this queue and no default form. Ask an admin to publish one.'
                    : 'You cannot change this evaluation.'}
              </p>
            </Panel>
          ) : !definition ? (
            <Panel title="Scoring">
              {formId == null ? <p className="text-sm text-ink-dim">This queue has no form of its own and there is no default form. Pick a published form on the left to start.</p>
                : defError ? <p className="text-sm text-danger">{defError}</p>
                  : <LoadingState rows={3} cols={2} label="Loading the form…" />}
            </Panel>
          ) : (
            <section className="card" aria-label="Scoring">
              <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-border min-h-[2.75rem]">
                <h2 className="text-section-title">Scoring <span className="ml-1.5 text-xs font-normal text-ink-faint">{formInfo?.name} · v{formInfo?.version}</span></h2>
                <span className="text-xs text-ink-faint">
                  {editingSubmitted ? <>Editing a submitted evaluation <StatusTag status={evaluation.status} /></>
                    : savedAt ? `Draft saved ${new Date(savedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                      : evaluation ? 'Draft' : null}
                </span>
              </div>
              <ScoringQuestions definition={definition} answers={answers} breakdown={breakdown} onAnswer={onAnswer}
                getTime={() => (player ? time : null)} onJump={player ? (t) => setSeekTo({ t, n: Date.now() }) : undefined} />
              <div className="px-4 py-3 border-t border-border">
                <label className="block">
                  <span className="text-[0.8125rem] font-semibold text-ink">Overall comment</span> <span className="text-xs text-ink-faint">(required)</span>
                  <textarea className="field-input mt-1 min-h-[4.5rem]" maxLength={4000} aria-label="Overall comment"
                    value={overall} onChange={(e) => { setOverall(e.target.value); setError(null); setDirty(true); }}
                    placeholder="What went well, and what to do differently next time" />
                </label>
                {needsReason && (
                  <label className="block mt-3">
                    <span className="text-[0.8125rem] font-semibold text-ink">Reason for the change</span> <span className="text-xs text-ink-faint">(required, kept in the Activity Log)</span>
                    <input className="field-input mt-1" maxLength={500} aria-label="Reason for the change" value={reason}
                      onChange={(e) => { setReason(e.target.value); setDirty(true); }} />
                  </label>
                )}
                {error && <p className="mt-2 text-sm text-danger" role="alert">{error}</p>}
              </div>
              <ScoreTotal breakdown={breakdown} definition={definition}
                note={editingSubmitted ? 'The agent sees the new score on the desk.' : 'The agent sees it on the desk after Submit.'}>
                {editingSubmitted ? (
                  <button type="button" className="btn-primary" disabled={!!busy} onClick={() => persist(false)}>{busy ? 'Saving…' : 'Save changes'}</button>
                ) : (
                  <>
                    <button type="button" className="btn-secondary" disabled={!!busy} onClick={() => persist(false)}>{busy === 'save' ? 'Saving…' : 'Save draft'}</button>
                    <button type="button" className="btn-primary" disabled={!!busy} onClick={() => persist(true)}>{busy === 'submit' ? 'Submitting…' : 'Submit'}</button>
                  </>
                )}
              </ScoreTotal>
            </section>
          )}
          <p className="mt-2 text-xs text-ink-dim">
            Comments per question are optional; “Add timestamp” puts the player position on the comment. After Submit you can still edit
            for 7 days or until the agent acknowledges; after that only an admin can, with a reason.
          </p>
        </div>
      </div>
    </div>
  );
}
