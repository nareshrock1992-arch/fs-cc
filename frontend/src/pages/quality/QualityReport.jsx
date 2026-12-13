import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, Star } from 'lucide-react';
import { Agents, Quality, Queues } from '../../api/client.js';
import Panel from '../../components/Panel.jsx';
import KpiCard from '../../components/KpiCard.jsx';
import EmptyState from '../../components/EmptyState.jsx';
import LoadingState from '../../components/LoadingState.jsx';
import { apiError, pct, saveFile } from '../../lib/quality.js';

// QM1 screen 6 — Reports → Quality: KPIs, by agent (lowest first), by queue, average by week
// (grey bars = fewer than 5 scored calls), weakest questions, CSV export. Supervisors see their
// own queues (the server scopes the figures). Missing data shows "—", never a fake 0.

const PERIODS = [
  { key: '42', label: 'Last 6 weeks', days: 42 },
  { key: '91', label: 'Last 13 weeks', days: 91 },
  { key: 'custom', label: 'Choose dates' },
];
export const EXPORTS = [
  { view: 'agents', label: 'By agent' },
  { view: 'queues', label: 'By queue' },
  { view: 'weeks', label: 'By week' },
  { view: 'questions', label: 'Weakest questions' },
];

const n = (v) => (v == null ? '—' : Number(v).toLocaleString());
const pct1 = (v) => (v == null ? '—' : `${Number(v).toFixed(1)} %`);
const weekLabel = (d) => {
  const x = new Date(`${d}T12:00:00`);
  return Number.isNaN(x.getTime()) ? d : x.toLocaleDateString([], { day: 'numeric', month: 'short' });
};
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Query parameters for the report / export. */
export function reportParams({ period, from, to, queue, agent, formId }) {
  const p = {};
  if (period === 'custom') {
    if (from) p.start_date = from;
    if (to) p.end_date = to;
  } else if (period !== '42') {
    const days = PERIODS.find((x) => x.key === period)?.days;
    if (days) {
      const end = new Date();
      const start = new Date(); start.setDate(start.getDate() - (days - 1));
      p.start_date = ymd(start); p.end_date = ymd(end);
    }
  }
  if (queue) p.queue = queue;
  if (agent) p.agent = agent;
  if (formId) p.formId = formId;
  return p;
}

function Meter({ value }) {
  if (value == null) return null;
  const low = Number(value) < 70;
  return (
    <span className="inline-block align-middle w-20 h-1.5 mr-2 rounded-full bg-surface-2 overflow-hidden" aria-hidden="true">
      <span className={`block h-full ${low ? 'bg-warning' : 'bg-primary'}`} style={{ width: `${Math.max(0, Math.min(100, Number(value)))}%` }} />
    </span>
  );
}

export function WeekBars({ weeks }) {
  if (!weeks?.length) return <p className="text-sm text-ink-dim">— no weeks in this period</p>;
  return (
    <div>
      <div className="flex items-end gap-2 sm:gap-3 h-32 px-1 border-b border-border-strong" role="list" aria-label="Average score by week">
        {weeks.map((w) => {
          const h = w.average == null ? 0 : Math.max(2, Math.min(100, Number(w.average)));
          return (
            <div key={w.weekStart} role="listitem" className="flex-1 h-full flex flex-col items-center justify-end min-w-0"
              aria-label={`Week of ${weekLabel(w.weekStart)}: ${w.average == null ? 'no calls scored' : `${pct1(w.average)}, ${w.scored} scored`}${w.low && w.average != null ? ' (fewer than 5)' : ''}`}>
              <span className="text-[0.6875rem] text-ink-dim tabular-nums mb-0.5">{w.average == null ? '—' : Number(w.average).toFixed(1)}</span>
              <span className={`block w-3/5 rounded-t-sm ${w.low ? 'bg-border-strong' : 'bg-primary'}`} style={{ height: `${h}%` }} data-low={w.low ? 'true' : 'false'} />
            </div>
          );
        })}
      </div>
      <div className="flex gap-2 sm:gap-3 px-1 pt-1">
        {weeks.map((w) => <span key={w.weekStart} className="flex-1 min-w-0 text-center text-[0.6875rem] text-ink-faint truncate">{weekLabel(w.weekStart)}</span>)}
      </div>
    </div>
  );
}

export default function QualityReport() {
  const [period, setPeriod] = useState('42');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [queue, setQueue] = useState('');
  const [agent, setAgent] = useState('');
  const [formId, setFormId] = useState('');
  const [queues, setQueues] = useState([]);
  const [agents, setAgents] = useState([]);
  const [forms, setForms] = useState([]);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [menu, setMenu] = useState(false);
  const [exporting, setExporting] = useState(null);
  const [exportError, setExportError] = useState(null);
  const menuRef = useRef(null);

  useEffect(() => {
    Queues.list().then((q) => setQueues(Array.isArray(q) ? q : [])).catch(() => {});
    Agents.list().then((a) => setAgents(Array.isArray(a) ? a : [])).catch(() => {});
    Quality.forms().then((f) => setForms(f?.data || [])).catch(() => {});
  }, []);

  const params = reportParams({ period, from, to, queue, agent, formId });
  const key = JSON.stringify(params);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      setData(await Quality.report(JSON.parse(key)));
    } catch (err) {
      setError(apiError(err, 'The quality report could not be loaded. Try again.'));
    } finally { setLoading(false); }
  }, [key]);
  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (!menu) return undefined;
    const close = (e) => { if (!menuRef.current?.contains(e.target)) setMenu(false); };
    const esc = (e) => { if (e.key === 'Escape') setMenu(false); };
    document.addEventListener('mousedown', close); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [menu]);

  async function exportCsv(view) {
    setMenu(false); setExporting(view); setExportError(null);
    try {
      const blob = await Quality.exportReport({ ...params, view });
      const r = data?.range;
      saveFile.save(blob instanceof Blob ? blob : new Blob([blob], { type: 'text/csv' }),
        `quality-${view}${r ? `-${r.from}-${r.to}` : ''}.csv`);
    } catch (err) {
      setExportError(apiError(err, 'The CSV could not be made. Try again.'));
    } finally { setExporting(null); }
  }

  const k = data?.kpis || {};
  const scoredAny = (k.scored ?? 0) > 0;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <select className="field-input w-auto" aria-label="Period" value={period} onChange={(e) => setPeriod(e.target.value)}>
          {PERIODS.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
        </select>
        {period === 'custom' && (
          <>
            <input type="date" className="field-input w-auto" aria-label="From date" value={from} onChange={(e) => setFrom(e.target.value)} />
            <input type="date" className="field-input w-auto" aria-label="To date" value={to} onChange={(e) => setTo(e.target.value)} />
          </>
        )}
        <select className="field-input w-auto" aria-label="Queue" value={queue} onChange={(e) => setQueue(e.target.value)}>
          <option value="">Queue: all</option>
          {queues.map((q) => <option key={q.id ?? q.name} value={q.name}>{q.display_name || q.name}</option>)}
        </select>
        <select className="field-input w-auto" aria-label="Agent" value={agent} onChange={(e) => setAgent(e.target.value)}>
          <option value="">Agent: all</option>
          {agents.map((a) => <option key={a.agent_id} value={a.agent_id}>{a.full_name ? `${a.full_name} (${a.agent_id})` : a.agent_id}</option>)}
        </select>
        <select className="field-input w-auto" aria-label="Form" value={formId} onChange={(e) => setFormId(e.target.value)}>
          <option value="">Form: all</option>
          {forms.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
        </select>
        <div className="relative ml-auto" ref={menuRef}>
          <button type="button" className="btn-secondary" aria-expanded={menu} aria-controls="qm-export-choices" disabled={!!exporting || !data}
            onClick={() => setMenu((m) => !m)}>
            <Download size={14} aria-hidden="true" /> {exporting ? 'Exporting…' : 'Export CSV'}
          </button>
          {menu && (
            <div id="qm-export-choices" className="absolute right-0 mt-1 z-20 w-48 rounded-md border border-border bg-surface py-1 shadow-card">
              {EXPORTS.map((x) => (
                <button key={x.view} type="button" className="block w-full text-left px-3 py-1.5 text-[0.8125rem] text-ink hover:bg-surface-2"
                  onClick={() => exportCsv(x.view)}>{x.label}</button>
              ))}
            </div>
          )}
        </div>
      </div>
      {exportError && <p className="text-sm text-danger" role="alert">{exportError}</p>}
      {data?.range && <p className="text-xs text-ink-dim">{data.range.from} to {data.range.to} · calls counted by the day they started · supervisors see their own queues</p>}

      {loading && !data ? (
        <div className="card p-4"><LoadingState rows={4} cols={4} label="Loading the quality report…" /></div>
      ) : error ? (
        <div className="card p-6 text-center">
          <p className="text-sm text-danger mb-2" role="alert">{error}</p>
          <button type="button" className="btn-secondary" onClick={load}>Try again</button>
        </div>
      ) : (
        <>
          <div className="grid gap-3 grid-cols-2 lg:grid-cols-4" aria-busy={loading}>
            <KpiCard label="Calls scored" value={n(k.scored)}
              sub={k.answeredCalls != null ? `of ${n(k.answeredCalls)} answered calls${k.scoredPct != null ? ` (${pct1(k.scoredPct)})` : ''}` : undefined} />
            <KpiCard label="Average score" value={k.averageScore == null ? '—' : pct1(k.averageScore)}
              sub={k.averageScore == null ? 'no calls scored in this period' : 'critical fails count as 0'} />
            <KpiCard label="Critical fails" value={scoredAny ? n(k.criticalFails) : '—'} alert={k.criticalFails > 0 ? 'critical' : null}
              sub={scoredAny ? (k.criticalFailPct != null ? `${pct1(k.criticalFailPct)} of scored calls` : undefined) : 'no calls scored in this period'} />
            <KpiCard label="Disputes" value={scoredAny ? n(k.disputes) : '—'}
              sub={scoredAny ? `${n(k.disputesOpen ?? 0)} waiting for a reply` : 'no calls scored in this period'} />
          </div>

          <div className="grid gap-4 items-start xl:grid-cols-2">
            <div className="space-y-4 min-w-0">
              <Panel title="By agent" eyebrow="lowest first" noPad>
                {(data?.byAgent || []).length === 0 ? <EmptyState compact title="No agents" body="no answered calls in this period" /> : (
                  <div className="overflow-x-auto">
                    <table className="data-table">
                      <thead><tr><th className="th">Agent</th><th className="th text-right">Scored</th><th className="th">Average</th><th className="th text-right">Critical fails</th><th className="th text-right">Disputes</th></tr></thead>
                      <tbody>
                        {data.byAgent.map((a) => (
                          <tr key={a.agentId} className="tr-row">
                            <td className={`td ${a.scored ? '' : 'text-ink-dim'}`}>{a.agentName || a.agentId}</td>
                            <td className="td-num">{a.scored ? a.scored : <span className="text-ink-faint">0</span>}</td>
                            <td className="td whitespace-nowrap">
                              {a.average == null ? <span className="text-xs text-ink-faint">— not scored in this period</span>
                                : <><Meter value={a.average} /><span className="tabular-nums">{pct1(a.average)}</span></>}
                            </td>
                            <td className="td-num">{a.scored ? a.criticalFails : <span className="text-ink-faint">—</span>}</td>
                            <td className="td-num">{a.scored ? a.disputes : <span className="text-ink-faint">—</span>}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Panel>
              <Panel title="By queue" noPad>
                {(data?.byQueue || []).length === 0 ? <EmptyState compact title="No queues" body="no answered calls in this period" /> : (
                  <div className="overflow-x-auto">
                    <table className="data-table">
                      <thead><tr><th className="th">Queue</th><th className="th text-right">Scored</th><th className="th text-right">Average</th><th className="th text-right">Critical fails</th></tr></thead>
                      <tbody>
                        {data.byQueue.map((q) => (
                          <tr key={q.queue} className="tr-row">
                            <td className="td">{q.queue}</td>
                            <td className="td-num">{q.scored}</td>
                            <td className="td-num">{q.average == null ? <span className="text-ink-faint" title="not scored in this period">—</span> : pct1(q.average)}</td>
                            <td className="td-num">{q.scored ? q.criticalFails : <span className="text-ink-faint">—</span>}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Panel>
            </div>
            <div className="space-y-4 min-w-0">
              <Panel title="Average score by week" eyebrow="bars with fewer than 5 scored calls are grey">
                <WeekBars weeks={data?.weeks} />
                <p className="text-xs text-ink-dim mt-2">“—” = no calls scored that week. Height 0–100 %.</p>
              </Panel>
              <Panel title="Weakest questions" eyebrow="% of possible marks" noPad>
                {(data?.weakestQuestions || []).length === 0 ? <EmptyState compact icon={Star} title="No answers yet" body="no scored questions in this period" /> : (
                  <div className="overflow-x-auto">
                    <table className="data-table">
                      <thead><tr><th className="th">Question</th><th className="th">Form</th><th className="th text-right">Answered</th><th className="th text-right">Marks</th></tr></thead>
                      <tbody>
                        {data.weakestQuestions.map((w) => (
                          <tr key={`${w.formId}-${w.questionText}`} className="tr-row">
                            <td className="td">{w.questionText}</td>
                            <td className="td-secondary">{w.formName}</td>
                            <td className="td-num">{w.answered}</td>
                            <td className={`td-num ${w.marksPct != null && w.marksPct < 70 ? 'text-warning' : ''}`}>{w.marksPct == null ? '—' : pct(Math.round(w.marksPct))}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <p className="px-4 py-2 text-xs text-ink-dim border-t border-border">N/A answers are not counted. Questions from different form versions are grouped by their text.</p>
              </Panel>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
