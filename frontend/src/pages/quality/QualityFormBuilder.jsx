import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowDown, ArrowLeft, ArrowUp, Eye, Plus, Trash2, X } from 'lucide-react';
import { Quality, Queues } from '../../api/client.js';
import Panel from '../../components/Panel.jsx';
import Switch from '../../components/Switch.jsx';
import LoadingState from '../../components/LoadingState.jsx';
import { ScoringQuestions, ScoreTotal, answersForScore } from '../../components/quality/Scoring.jsx';
import { FormStatus } from './QualityForms.jsx';
import {
  apiError, blankQuestion, blankSection, pct, publishProblems, scoreEvaluation, sectionLetter, shortDate, typeLabel, weightSum,
} from '../../lib/quality.js';

// QM1 screen 2 — form builder (admins). Sections with a weight, questions (Yes/No/N/A, 1–5,
// points), help for the evaluator, critical questions, Preview (nothing is saved), Publish.
// Published versions never change: editing a published form saves draft v(n+1).

const tag = 'inline-flex items-center rounded border px-1.5 py-px text-[0.6875rem] font-semibold whitespace-nowrap';
const iconBtn = 'h-7 w-7 inline-flex items-center justify-center rounded-md text-ink-faint hover:text-ink hover:bg-surface-2 disabled:opacity-40 disabled:hover:bg-transparent';

/** Clean definition for the API (no UI-only fields, numbers as numbers). */
export function cleanDefinition(def) {
  return {
    sections: (def?.sections || []).map((s) => ({
      id: s.id,
      title: String(s.title || '').trim(),
      weight: s.weight === '' || s.weight == null ? 0 : Number(s.weight),
      questions: (s.questions || []).map((q) => {
        const out = { id: q.id, text: String(q.text || '').trim(), help: String(q.help || '').trim(), type: q.type,
          allowNa: q.critical ? false : Boolean(q.allowNa), critical: q.type === 'yes_no' && Boolean(q.critical) };
        if (q.type === 'points') out.maxPoints = Number(q.maxPoints);
        return out;
      }),
    })),
  };
}

const move = (arr, i, d) => {
  const j = i + d;
  if (j < 0 || j >= arr.length) return arr;
  const out = [...arr];
  [out[i], out[j]] = [out[j], out[i]];
  return out;
};

function QuestionEditor({ q, onChange }) {
  return (
    <div className="space-y-2">
      <input className="field-input" maxLength={300} aria-label="Question" placeholder="Write the question, e.g. Greeted the caller with the company name"
        value={q.text} onChange={(e) => onChange({ text: e.target.value })} />
      <label className="block">
        <span className="block text-xs font-medium text-ink mb-1">Help for the evaluator</span>
        <input className="field-input" maxLength={500} aria-label="Help for the evaluator" placeholder="Optional: what counts as Yes, how to give points"
          value={q.help || ''} onChange={(e) => onChange({ help: e.target.value })} />
      </label>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <label className="inline-flex items-center gap-2 text-xs text-ink">
          Answer
          <select className="input-sm w-auto" aria-label="Answer type" value={q.type} onChange={(e) => {
            const type = e.target.value;
            const patch = { type };
            if (type !== 'yes_no') patch.critical = false;
            if (type === 'points' && !q.maxPoints) patch.maxPoints = 10;
            onChange(patch);
          }}>
            <option value="yes_no">Yes / No</option>
            <option value="scale">Scale 1–5</option>
            <option value="points">Points</option>
          </select>
        </label>
        {q.type === 'points' && (
          <label className="inline-flex items-center gap-2 text-xs text-ink">
            from 0 to
            <input type="number" min={1} max={100} step={1} className="input-sm w-16 text-right tabular-nums" aria-label="Most points"
              value={q.maxPoints ?? ''} onChange={(e) => onChange({ maxPoints: e.target.value === '' ? '' : Number(e.target.value) })} />
          </label>
        )}
        <Switch checked={!q.critical && q.allowNa} disabled={q.critical} label="Allow N/A" onChange={(v) => onChange({ allowNa: v })} />
        {q.critical && <span className="text-xs text-ink-faint">Critical questions must always be answered Yes or No.</span>}
      </div>
    </div>
  );
}

function QuestionRow({ q, index, count, open, onOpen, onChange, onMove, onRemove }) {
  const label = q.text?.trim() || `Question ${index + 1}`;
  return (
    <div className={`grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(0,1fr)_9.5rem_6.5rem_auto] gap-x-3 gap-y-2 items-start px-3 py-2 border-b border-border last:border-b-0 ${open ? 'bg-surface-raised' : ''}`}
      data-question-row={q.id}>
      <div className="min-w-0">
        {open ? <QuestionEditor q={q} onChange={onChange} /> : (
          <button type="button" className="text-left w-full text-[0.8125rem] text-ink hover:text-primary" onClick={onOpen}
            aria-label={`Edit question: ${label}`}>
            {q.text?.trim() || <span className="text-ink-faint">Question not written yet</span>}
            {q.help && <span className="block text-xs text-ink-faint">{q.help}</span>}
          </button>
        )}
      </div>
      <span className="hidden sm:block text-xs text-ink-dim pt-1.5">{typeLabel(q)}</span>
      <span className="hidden sm:block pt-0.5" title={q.type !== 'yes_no' ? 'Only Yes / No questions can be critical' : 'If this is answered No, the whole call scores 0'}>
        <Switch checked={q.critical} disabled={q.type !== 'yes_no'} ariaLabel={`Critical: ${label}`}
          onChange={(v) => onChange(v ? { critical: true, allowNa: false } : { critical: false })} />
        <span className={`ml-1.5 text-xs ${q.critical ? 'text-danger font-semibold' : 'text-ink-dim'}`}>Critical</span>
      </span>
      <span className="flex items-center">
        <button type="button" className={iconBtn} disabled={index === 0} onClick={() => onMove(-1)} aria-label={`Move up: ${label}`}><ArrowUp size={14} /></button>
        <button type="button" className={iconBtn} disabled={index === count - 1} onClick={() => onMove(1)} aria-label={`Move down: ${label}`}><ArrowDown size={14} /></button>
        <button type="button" className={iconBtn} onClick={onRemove} aria-label={`Remove question: ${label}`}><Trash2 size={14} /></button>
      </span>
      {/* Narrow screens: type and critical under the text. */}
      {!open && (
        <div className="sm:hidden col-span-2 flex items-center gap-3 text-xs text-ink-dim">
          {typeLabel(q)}{q.critical && <span className="text-danger font-semibold">Critical</span>}
        </div>
      )}
      {open && (
        <div className="sm:hidden col-span-2">
          <Switch checked={q.critical} disabled={q.type !== 'yes_no'} label="Critical"
            onChange={(v) => onChange(v ? { critical: true, allowNa: false } : { critical: false })} />
        </div>
      )}
    </div>
  );
}

export default function QualityFormBuilder() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [form, setForm] = useState(null);
  const [queues, setQueues] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [name, setName] = useState('');
  const [queueIds, setQueueIds] = useState([]);
  const [isDefault, setIsDefault] = useState(false);
  const [def, setDef] = useState({ sections: [] });
  const [defDirty, setDefDirty] = useState(false);
  const [metaDirty, setMetaDirty] = useState(false);
  const [openQ, setOpenQ] = useState(null);
  const [preview, setPreview] = useState(false);
  const [previewAnswers, setPreviewAnswers] = useState({});
  const [busy, setBusy] = useState(null);       // 'save' | 'publish' | 'discard' | 'retire' | 'delete'
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [confirm, setConfirm] = useState(null); // 'retire' | 'delete' | 'discard'

  const take = useCallback((f) => {
    setForm(f);
    setName(f.name || '');
    setQueueIds((f.queues || []).map((q) => q.id));
    setIsDefault(Boolean(f.isDefault));
    setDef(f.draft?.definition || f.published?.definition || { sections: [] });
    setDefDirty(false); setMetaDirty(false);
  }, []);

  const load = useCallback(async () => {
    setLoading(true); setLoadError(null);
    try {
      const [f, qs] = await Promise.all([Quality.form(id), Queues.list().catch(() => [])]);
      take(f);
      setQueues(Array.isArray(qs) ? qs : []);
    } catch (err) {
      setLoadError(apiError(err, 'The form could not be loaded. Try again.'));
    } finally { setLoading(false); }
  }, [id, take]);
  useEffect(() => { load(); }, [load]);

  const retired = form?.status === 'retired';
  const readOnly = retired;
  const nextVersion = form?.draft?.version ?? ((form?.currentVersion?.version || 0) + 1);
  const problems = useMemo(() => publishProblems(cleanDefinition(def)), [def]);
  const saveProblems = useMemo(() => publishProblems(cleanDefinition(def), { forPublish: false }), [def]);
  const sum = weightSum(cleanDefinition(def));
  const hasDraft = Boolean(form?.draft) || defDirty;
  const canPublish = !readOnly && hasDraft && problems.length === 0 && !busy;
  const previewDef = useMemo(() => cleanDefinition(def), [def]);
  const previewScore = useMemo(() => scoreEvaluation(previewDef, answersForScore(previewAnswers)), [previewDef, previewAnswers]);

  const editDef = (fn) => { setDef((d) => fn(d)); setDefDirty(true); setNotice(null); };
  const editSection = (si, patch) => editDef((d) => ({ ...d, sections: d.sections.map((s, i) => (i === si ? { ...s, ...patch } : s)) }));
  const editQuestion = (si, qi, patch) => editDef((d) => ({
    ...d, sections: d.sections.map((s, i) => (i !== si ? s : { ...s, questions: s.questions.map((q, j) => (j === qi ? { ...q, ...patch } : q)) })),
  }));

  async function save() {
    const payload = {};
    if (metaDirty) { payload.name = name.trim(); payload.queueIds = queueIds; payload.isDefault = isDefault; }
    if (defDirty) {
      if (saveProblems.length) throw Object.assign(new Error('draft'), { plain: saveProblems[0] });
      payload.definition = cleanDefinition(def);
    }
    if (!Object.keys(payload).length) return form;
    if (metaDirty && !payload.name) throw Object.assign(new Error('name'), { plain: 'Give the form a name.' });
    const f = await Quality.updateForm(form.id, payload);
    take(f);
    return f;
  }

  async function run(kind, fn, okText) {
    setBusy(kind); setError(null); setNotice(null);
    try {
      await fn();
      if (okText) setNotice(okText);
    } catch (err) {
      setError(err.plain || apiError(err, 'That did not work. Try again.'));
    } finally { setBusy(null); setConfirm(null); }
  }

  const onSave = () => run('save', save, 'Saved.');
  const onPublish = () => run('publish', async () => {
    await save();
    const f = await Quality.publishForm(form.id);
    take(f);
  }, `Published v${nextVersion}. New evaluations use it; calls already scored keep their version.`);
  const onDiscard = () => run('discard', async () => take(await Quality.discardDraft(form.id)), 'Draft discarded.');
  const onRetire = () => run('retire', async () => take(await Quality.retireForm(form.id)), 'Form retired.');
  const onDelete = () => run('delete', async () => { await Quality.deleteForm(form.id); navigate('/quality-forms'); });

  if (loading) return <div className="max-w-5xl card p-4"><LoadingState rows={4} cols={3} label="Loading the form…" /></div>;
  if (loadError) {
    return (
      <div className="max-w-5xl card p-6 text-center">
        <p className="text-sm text-danger mb-2" role="alert">{loadError}</p>
        <Link to="/quality-forms" className="btn-secondary">Back to quality forms</Link>
      </div>
    );
  }

  const assigned = queues.filter((q) => queueIds.includes(q.id));
  const free = queues.filter((q) => !queueIds.includes(q.id));
  const queueName = (q) => q.display_name || q.name;
  const knownIds = new Set(queues.map((q) => q.id));
  const unknownAssigned = (form.queues || []).filter((q) => queueIds.includes(q.id) && !knownIds.has(q.id));

  const versionTag = form.draft || defDirty
    ? <span className={`${tag} border-border bg-surface-2 text-ink-dim`}>v{nextVersion} draft{defDirty ? ' · not saved' : ''}</span>
    : form.currentVersion ? <span className={`${tag} border-primary/25 bg-primary/10 text-primary`}>v{form.currentVersion.version}</span> : null;
  const liveNote = form.currentVersion && (form.draft || defDirty) && !retired
    ? `v${form.currentVersion.version} is live and stays live until you publish`
    : !form.currentVersion ? 'Not published yet: nobody can score with it' : null;

  return (
    <div className={`grid gap-4 items-start ${preview ? 'xl:grid-cols-[7fr_5fr]' : 'max-w-5xl'}`}>
      <div className="space-y-4 min-w-0">
        <Link to="/quality-forms" className="inline-flex items-center gap-1 text-xs text-ink-dim hover:text-ink"><ArrowLeft size={13} aria-hidden="true" /> Quality forms</Link>
        <Panel
          title={<span className="inline-flex flex-wrap items-center gap-2">{form.name}{versionTag}<FormStatus status={form.status} /></span>}
          eyebrow={liveNote}
          action={!readOnly && (
            <>
              <button type="button" className="btn-secondary px-3 py-1.5 text-xs" aria-pressed={preview} onClick={() => setPreview((p) => !p)}>
                <Eye size={13} aria-hidden="true" /> {preview ? 'Close preview' : 'Preview'}
              </button>
              <button type="button" className="btn-secondary px-3 py-1.5 text-xs" disabled={!!busy || (!defDirty && !metaDirty)} onClick={onSave}>
                {busy === 'save' ? 'Saving…' : 'Save draft'}
              </button>
              <button type="button" className="btn-primary px-3 py-1.5 text-xs" disabled={!canPublish} onClick={onPublish}
                title={problems.length ? problems[0] : !hasDraft ? 'Nothing new to publish' : undefined}>
                {busy === 'publish' ? 'Publishing…' : `Publish v${nextVersion}`}
              </button>
            </>
          )}>
          {retired && (
            <p className="mb-3 text-sm text-ink-dim">This form is retired. Calls scored with it keep its questions and scores; it can no longer be used or changed.</p>
          )}
          {error && <p className="mb-3 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger" role="alert">{error}</p>}
          {notice && <p className="mb-3 rounded-md border border-success/30 bg-success/10 px-3 py-2 text-sm text-success" role="status">{notice}</p>}

          <div className="grid gap-3 md:grid-cols-2 mb-4">
            <label className="block">
              <span className="block text-[0.8125rem] font-medium text-ink mb-1.5">Form name</span>
              <input className="field-input" maxLength={128} disabled={readOnly} value={name} aria-label="Form name"
                onChange={(e) => { setName(e.target.value); setMetaDirty(true); }} />
            </label>
            <div>
              <span className="block text-[0.8125rem] font-medium text-ink mb-1.5">Use this form for</span>
              <div className="flex flex-wrap items-center gap-1.5">
                {isDefault && (
                  <span className="chip h-7">Default (all other queues)
                    {!readOnly && <button type="button" aria-label="Remove Default" className="text-ink-faint hover:text-ink"
                      onClick={() => { setIsDefault(false); setMetaDirty(true); }}><X size={12} /></button>}
                  </span>
                )}
                {[...assigned, ...unknownAssigned].map((q) => (
                  <span key={q.id} className="chip h-7">{queueName(q)}
                    {!readOnly && <button type="button" aria-label={`Remove ${queueName(q)}`} className="text-ink-faint hover:text-ink"
                      onClick={() => { setQueueIds((ids) => ids.filter((x) => x !== q.id)); setMetaDirty(true); }}><X size={12} /></button>}
                  </span>
                ))}
                {!readOnly && (free.length > 0 || !isDefault) && (
                  <select className="input-sm w-auto" aria-label="Add a queue" value="" onChange={(e) => {
                    const v = e.target.value;
                    if (v === 'default') setIsDefault(true);
                    else if (v) setQueueIds((ids) => [...ids, Number(v)]);
                    setMetaDirty(true);
                  }}>
                    <option value="">+ Queue</option>
                    {!isDefault && <option value="default">Default (all other queues)</option>}
                    {free.map((q) => <option key={q.id} value={q.id}>{queueName(q)}</option>)}
                  </select>
                )}
                {!isDefault && !queueIds.length && <span className="text-xs text-ink-faint">— not assigned yet</span>}
              </div>
              <p className="text-xs text-ink-dim mt-1">A queue moves here from its old form. The queues count once this form is published.</p>
            </div>
          </div>

          {(def.sections || []).length === 0 && (
            <p className="mb-3 text-sm text-ink-dim">No sections yet. Add a section, give it a weight, then add its questions.</p>
          )}
          {(def.sections || []).map((s, si) => (
            <section key={s.id} className="rounded-md border border-border mb-3" aria-label={`Section ${sectionLetter(si)}`}>
              <div className="flex flex-wrap items-center gap-2 px-3 py-2 bg-surface-2 border-b border-border rounded-t-md">
                <span className="text-[0.8125rem] font-semibold text-ink">{sectionLetter(si)} ·</span>
                <input className="input-sm flex-1 min-w-[10rem] font-semibold" maxLength={128} disabled={readOnly}
                  aria-label={`Section ${sectionLetter(si)} name`} placeholder="Section name, e.g. Greeting and identification"
                  value={s.title} onChange={(e) => editSection(si, { title: e.target.value })} />
                <label className="inline-flex items-center gap-1.5 text-xs text-ink-dim">
                  Weight
                  <input type="number" min={0} max={100} step="0.01" disabled={readOnly} className="input-sm w-[4.5rem] text-right tabular-nums"
                    aria-label={`Section ${sectionLetter(si)} weight`} value={s.weight ?? ''}
                    onChange={(e) => editSection(si, { weight: e.target.value === '' ? '' : Number(e.target.value) })} />
                  %
                </label>
                {!readOnly && (
                  <span className="flex items-center">
                    <button type="button" className={iconBtn} disabled={si === 0} aria-label={`Move section ${sectionLetter(si)} up`}
                      onClick={() => editDef((d) => ({ ...d, sections: move(d.sections, si, -1) }))}><ArrowUp size={14} /></button>
                    <button type="button" className={iconBtn} disabled={si === def.sections.length - 1} aria-label={`Move section ${sectionLetter(si)} down`}
                      onClick={() => editDef((d) => ({ ...d, sections: move(d.sections, si, 1) }))}><ArrowDown size={14} /></button>
                    <button type="button" className={iconBtn} aria-label={`Remove section ${sectionLetter(si)}`}
                      onClick={() => editDef((d) => ({ ...d, sections: d.sections.filter((_, i) => i !== si) }))}><Trash2 size={14} /></button>
                  </span>
                )}
              </div>
              {(s.questions || []).map((q, qi) => (readOnly ? (
                <div key={q.id} className="px-3 py-2 border-b border-border last:border-b-0 text-[0.8125rem] text-ink flex justify-between gap-3">
                  <span>{q.text}</span><span className="text-xs text-ink-dim whitespace-nowrap">{typeLabel(q)}{q.critical ? ' · Critical' : ''}</span>
                </div>
              ) : (
                <QuestionRow key={q.id} q={q} index={qi} count={s.questions.length} open={openQ === q.id}
                  onOpen={() => setOpenQ(q.id)}
                  onChange={(patch) => editQuestion(si, qi, patch)}
                  onMove={(d) => editSection(si, { questions: move(s.questions, qi, d) })}
                  onRemove={() => editSection(si, { questions: s.questions.filter((_, j) => j !== qi) })} />
              )))}
              {!readOnly && (
                <div className="px-3 py-2">
                  <button type="button" className="btn-secondary px-2.5 py-1 text-xs" onClick={() => {
                    const nq = blankQuestion(def);
                    editSection(si, { questions: [...(s.questions || []), nq] });
                    setOpenQ(nq.id);
                  }}><Plus size={12} aria-hidden="true" /> Question</button>
                </div>
              )}
            </section>
          ))}

          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-md border border-dashed border-border-strong text-xs text-ink-dim">
            {!readOnly ? (
              <button type="button" className="btn-secondary px-2.5 py-1 text-xs" onClick={() => {
                const ns = blankSection(def);
                editDef((d) => ({ ...d, sections: [...(d.sections || []), ns] }));
                setOpenQ(ns.questions[0].id);
              }}><Plus size={12} aria-hidden="true" /> Section</button>
            ) : <span />}
            <span data-testid="weight-sum">
              Weights add up to <b className={sum === 100 ? 'text-success' : 'text-warning'}>{pct(sum)}</b>
              {sum === 100 ? ' ✓' : ''}{!readOnly && ' · Publish stays disabled until they do.'}
            </span>
          </div>

          {!readOnly && hasDraft && problems.length > 0 && (
            <div className="mt-3 text-xs text-ink-dim" aria-label="Before you can publish">
              <p className="font-semibold text-ink">Before you can publish</p>
              <ul className="list-disc pl-5 mt-1 space-y-0.5">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
            </div>
          )}

          <div className="mt-3 rounded-md border border-border bg-surface-raised px-3 py-2 text-xs text-ink-dim">
            <b className="text-ink">How the score is worked out.</b> Inside a section every question counts the same. Yes = full marks, No = 0;
            scale 1 = 0 % and 5 = 100 %; points as given (7 of 10 = 70 %). <b className="text-ink">N/A</b> leaves the question out.
            A <b className="text-ink">critical</b> question answered No makes the whole call 0 and shows “Critical fail”.
            <b className="text-ink"> Publish</b> freezes this version; calls already scored keep their version's questions and score.
          </div>
        </Panel>

        {(form.versions || []).length > 0 && (
          <Panel title="Published versions" noPad>
            <table className="data-table is-compact">
              <thead><tr><th className="th">Version</th><th className="th">Published</th><th className="th text-right">Scored calls</th></tr></thead>
              <tbody>
                {form.versions.map((v) => (
                  <tr key={v.id} className="tr-row">
                    <td className="td">v{v.version}{v.version === form.currentVersion?.version && !retired ? <span className="text-ink-faint"> · live</span> : ''}</td>
                    <td className="td-secondary">{shortDate(v.publishedAt)}{v.publishedBy ? ` · ${v.publishedBy}` : ''}</td>
                    <td className="td-num">{v.scoredCount ?? 0}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
        )}

        {!readOnly && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {form.draft && form.currentVersion && (
              confirm === 'discard' ? (
                <span className="inline-flex items-center gap-2">Discard the v{form.draft.version} draft and keep v{form.currentVersion.version}?
                  <button type="button" className="btn-danger px-2.5 py-1 text-xs" disabled={!!busy} onClick={onDiscard}>Discard draft</button>
                  <button type="button" className="btn-secondary px-2.5 py-1 text-xs" onClick={() => setConfirm(null)}>Cancel</button></span>
              ) : <button type="button" className="btn-secondary px-2.5 py-1 text-xs" onClick={() => setConfirm('discard')}>Discard draft</button>
            )}
            {form.currentVersion ? (
              confirm === 'retire' ? (
                <span className="inline-flex items-center gap-2">Retire this form? Its queues will use the default form. Scored calls keep it.
                  <button type="button" className="btn-danger px-2.5 py-1 text-xs" disabled={!!busy} onClick={onRetire}>Retire form</button>
                  <button type="button" className="btn-secondary px-2.5 py-1 text-xs" onClick={() => setConfirm(null)}>Cancel</button></span>
              ) : <button type="button" className="btn-secondary px-2.5 py-1 text-xs" onClick={() => setConfirm('retire')}>Retire form</button>
            ) : (
              confirm === 'delete' ? (
                <span className="inline-flex items-center gap-2">Delete this form? It was never published.
                  <button type="button" className="btn-danger px-2.5 py-1 text-xs" disabled={!!busy} onClick={onDelete}>Delete form</button>
                  <button type="button" className="btn-secondary px-2.5 py-1 text-xs" onClick={() => setConfirm(null)}>Cancel</button></span>
              ) : <button type="button" className="btn-secondary px-2.5 py-1 text-xs" onClick={() => setConfirm('delete')}>Delete form</button>
            )}
          </div>
        )}
      </div>

      {preview && (
        <div className="xl:sticky xl:top-0 min-w-0">
          <section className="card" aria-label="Preview">
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-border min-h-[2.75rem]">
              <h2 className="text-section-title">Preview — {name || form.name}</h2>
              <span className="text-xs text-ink-faint">v{nextVersion}{hasDraft ? ' draft' : ''} · nothing is saved</span>
            </div>
            {previewDef.sections.length ? (
              <>
                <ScoringQuestions definition={previewDef} answers={previewAnswers} breakdown={previewScore} comments={false}
                  onAnswer={(qId, patch) => setPreviewAnswers((a) => ({ ...a, [qId]: { ...a[qId], ...patch } }))} />
                <ScoreTotal breakdown={previewScore} definition={previewDef} note="This is what the evaluator sees. Click answers to watch the total move." />
              </>
            ) : <p className="px-4 py-6 text-sm text-ink-dim">Add a section and a question to see the preview.</p>}
          </section>
        </div>
      )}
    </div>
  );
}
