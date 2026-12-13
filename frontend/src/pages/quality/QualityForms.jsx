import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ClipboardList, Plus } from 'lucide-react';
import { Quality } from '../../api/client.js';
import Panel from '../../components/Panel.jsx';
import EmptyState from '../../components/EmptyState.jsx';
import LoadingState from '../../components/LoadingState.jsx';
import { apiError } from '../../lib/quality.js';

// QM1 screen 1 — Management → Quality forms (admins only). One table; "New form" asks only for
// a name, then the builder opens.

const tag = 'inline-flex items-center rounded border px-1.5 py-px text-[0.6875rem] font-semibold whitespace-nowrap';
const TAG = {
  info: `${tag} border-primary/25 bg-primary/10 text-primary`,
  plain: `${tag} border-border bg-surface-2 text-ink-dim`,
  ok: `${tag} border-success/30 bg-success/10 text-success`,
};
const chip = 'inline-flex items-center rounded border border-border bg-surface-2 px-1.5 py-px mr-1 mb-0.5 text-[0.6875rem] text-ink-dim';

export const STATUS_TAG = {
  published: [TAG.ok, 'Published'],
  draft: [TAG.plain, 'Draft'],
  retired: [TAG.plain, 'Retired'],
};

export function FormStatus({ status }) {
  const [cls, word] = STATUS_TAG[status] || STATUS_TAG.draft;
  return <span className={cls}>{word}</span>;
}

export default function QualityForms() {
  const [forms, setForms] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [addError, setAddError] = useState(null);
  const navigate = useNavigate();

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const r = await Quality.forms();
      setForms(r?.data || []);
    } catch (err) {
      setError(apiError(err, 'The quality forms could not be loaded. Try again.'));
    } finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  async function create(e) {
    e.preventDefault();
    const n = name.trim();
    if (!n) { setAddError('Give the form a name.'); return; }
    setBusy(true); setAddError(null);
    try {
      const f = await Quality.createForm({ name: n });
      navigate(`/quality-forms/${f.id}`);
    } catch (err) {
      setAddError(apiError(err, 'The form could not be created. Try again.'));
    } finally { setBusy(false); }
  }

  const anyDefault = forms.some((f) => f.isDefault && f.status === 'published');

  return (
    <div className="max-w-5xl space-y-4">
      <Panel title="Quality forms" count={loading ? null : forms.length} noPad
        action={!adding && (
          <button type="button" className="btn-primary px-3 py-1.5 text-xs" onClick={() => { setAdding(true); setAddError(null); }}>
            <Plus size={14} aria-hidden="true" /> New form
          </button>
        )}>
        {adding && (
          <form onSubmit={create} className="flex flex-wrap items-center gap-2 px-4 py-3 border-b border-border bg-surface-raised">
            <input className="field-input flex-1 min-w-[14rem] max-w-md" autoFocus maxLength={128} placeholder="For example: Service call standard"
              aria-label="Name of the new form" value={name} onChange={(e) => setName(e.target.value)} />
            <button type="submit" className="btn-primary px-3 py-1.5 text-xs" disabled={busy}>{busy ? 'Creating…' : 'Create and edit'}</button>
            <button type="button" className="btn-secondary px-3 py-1.5 text-xs" onClick={() => { setAdding(false); setName(''); setAddError(null); }}>Cancel</button>
            {addError && <p className="w-full text-xs text-danger" role="alert">{addError}</p>}
          </form>
        )}
        {loading ? (
          <div className="p-4"><LoadingState rows={3} cols={5} label="Loading quality forms…" /></div>
        ) : error ? (
          <div className="p-6 text-center">
            <p className="text-sm text-danger mb-2" role="alert">{error}</p>
            <button type="button" className="btn-secondary" onClick={load}>Try again</button>
          </div>
        ) : forms.length === 0 ? (
          <EmptyState icon={ClipboardList} title="No quality forms yet"
            body="Create a form with the questions supervisors answer while they listen to a call. Publish it and set it as the default to start scoring." />
        ) : (
          <div className="overflow-x-auto">
            <table className="data-table">
              <thead>
                <tr>
                  <th className="th">Form</th>
                  <th className="th">Used for</th>
                  <th className="th">Version</th>
                  <th className="th text-right">Scored</th>
                  <th className="th">Status</th>
                </tr>
              </thead>
              <tbody>
                {forms.map((f) => {
                  const retired = f.status === 'retired';
                  const neverPublished = !f.currentVersion;
                  return (
                    <tr key={f.id} className="tr-row align-top">
                      <td className="td">
                        <Link to={`/quality-forms/${f.id}`} className={`font-semibold hover:underline ${retired ? 'text-ink-dim' : 'text-ink'}`}>{f.name}</Link>
                        <p className="text-xs text-ink-faint">
                          {f.questionCount ?? 0} question{f.questionCount === 1 ? '' : 's'} · {f.criticalCount ?? 0} critical
                        </p>
                      </td>
                      <td className="td">
                        {retired ? <span className="text-ink-faint">—</span>
                          : !f.isDefault && !(f.queues || []).length ? <span className="text-xs text-ink-faint">— not assigned yet</span>
                          : (
                            <>
                              {f.isDefault && <span className={chip}>Default</span>}
                              {(f.queues || []).map((q) => <span key={q.id} className={chip}>{q.name}</span>)}
                            </>
                          )}
                      </td>
                      <td className="td whitespace-nowrap">
                        {f.currentVersion && <span className={retired ? TAG.plain : TAG.info}>v{f.currentVersion.version}</span>}
                        {f.draftVersion && <span className={`${TAG.plain} ml-1`}>v{f.draftVersion.version} draft</span>}
                      </td>
                      <td className="td-num">{neverPublished ? <span className="text-ink-faint" title="Not published yet">—</span> : (f.scoredCount ?? 0)}</td>
                      <td className="td"><FormStatus status={f.status} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <p className="px-4 py-2.5 text-xs text-ink-dim border-t border-border">
          Each queue uses one form; queues without their own form use the <b>Default</b>. A form that has scored calls can be retired,
          never deleted, so old scores keep their questions.
          {!loading && !error && forms.length > 0 && !anyDefault && ' No published default form yet: calls in queues without their own form cannot be scored.'}
        </p>
      </Panel>
    </div>
  );
}
