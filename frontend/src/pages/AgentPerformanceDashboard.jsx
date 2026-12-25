import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Users, PhoneIncoming, PhoneMissed, CheckCircle2, Timer, Phone, Radio, Trophy, Award, Zap,
} from 'lucide-react';
import {
  ResponsiveContainer, BarChart, Bar, LineChart, Line,
  XAxis, YAxis, CartesianGrid, Tooltip,
} from 'recharts';
import { Reports, Agents as AgentsApi, Queues as QueuesApi, Stats } from '../api/client.js';
import KpiCard from '../components/KpiCard.jsx';
import Panel from '../components/Panel.jsx';
import EmptyState from '../components/EmptyState.jsx';
import LoadingState from '../components/LoadingState.jsx';
import AgentSessionsTab from '../components/reports/AgentSessionsTab.jsx';
import { fmtPct1 } from '../lib/format.js';
import { SERIES, performanceChartStyle } from '../ui/chartTheme.js';

const PERF = SERIES.performance;

// ── Formatters (seconds → m:ss / h:mm:ss; percentages) ────────────────────────
function fmtSec(s) {
  if (s == null || s === '') return '—';
  const raw = Number(s);
  if (Number.isNaN(raw) || raw < 0) return '—';
  // Normalize to whole seconds so fractional/float inputs (e.g. 14.4 or
  // 14.999999999999) can never leak decimals into the rendered value.
  const n = Math.round(raw);
  const h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60), r = String(n % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}
const num = v => (v == null || v === '' || Number.isNaN(Number(v)) ? 0 : Number(v));

// The server turns "no ring time recorded" into 0 (COALESCE), so an agent whose ring total for the
// period is 0 s has no usable ring data: shown as "—" and never named "Fastest response".
export const hasRingData = r => r != null && r.avg_ring_seconds != null && num(r.total_ring_seconds) > 0;
// Avg talk is only known when at least one call was answered (the server sends 0 otherwise).
const avgTalkOf = r => (num(r.calls_answered) > 0 ? r.avg_talk_seconds : null);
const avgRingOf = r => (hasRingData(r) ? r.avg_ring_seconds : null);

// Default period = last 7 business days ending today (same rule as the server's dateRange()).
function localIsoDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
export function addDaysStr(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// ── Period quick picks (business dates; "Custom" uses the From/To boxes) ──────
export const PERIODS = [
  { value: 'today',     label: 'Today' },
  { value: 'yesterday', label: 'Yesterday' },
  { value: '7d',        label: 'Last 7 days' },
  { value: '30d',       label: 'Last 30 days' },
  { value: 'month',     label: 'This month' },
  { value: 'custom',    label: 'Custom' },
];
export const DEFAULT_PERIOD = '7d';
// from/to for a quick pick, ending on the business date `today` ('YYYY-MM-DD').
export function periodRange(period, today) {
  if (!today) return { from: '', to: '' };
  switch (period) {
    case 'today':     return { from: today, to: today };
    case 'yesterday': { const y = addDaysStr(today, -1); return { from: y, to: y }; }
    case '30d':       return { from: addDaysStr(today, -29), to: today };
    case 'month':     return { from: `${today.slice(0, 8)}01`, to: today };
    default:          return { from: addDaysStr(today, -6), to: today };   // '7d'
  }
}

// ── Queue / agent lists that narrow each other ─────────────────────────────────
const agentQueues = a => (Array.isArray(a?.queues) ? a.queues.map(t => t?.queue).filter(Boolean) : []);
const possessive = n => (/s$/i.test(n) ? `${n}'` : `${n}'s`);
// queues: Queues.list() rows ({ name, display_name }); agents: Agents.list() rows (with `queues` tiers).
// Returns the options each list should show and the choices that still fit ('' = All).
export function narrowFilters({ queues = [], agents = [], queue = '', agent = '' }) {
  const label = new Map();
  for (const q of queues) if (q?.name) label.set(q.name, q.display_name || q.name);
  for (const a of agents) for (const n of agentQueues(a)) if (!label.has(n)) label.set(n, n);   // queue only seen on a tier
  const allQueues = [...label].map(([name, lbl]) => ({ name, label: lbl }))
    .sort((x, y) => x.label.localeCompare(y.label));
  const agentRow = agents.find(a => a.agent_id === agent) || null;
  // A choice that no longer fits falls back to "All" (only judged once the lists are known).
  const queueKnown = !queue || allQueues.length === 0 || label.has(queue);
  const agentKnown = !agent || agents.length === 0 || agentRow != null;
  let q = queueKnown ? queue : '';
  let ag = agentKnown ? agent : '';
  if (q && ag && agentRow && !agentQueues(agentRow).includes(q)) ag = '';
  const agentOptions = q ? agents.filter(a => agentQueues(a).includes(q)) : agents;
  const chosenAgent = ag ? agents.find(a => a.agent_id === ag) : null;
  const queueOptions = chosenAgent ? allQueues.filter(x => agentQueues(chosenAgent).includes(x.name)) : allQueues;
  const queueLabel = q ? (label.get(q) || q) : '';
  const agentName = chosenAgent ? (chosenAgent.full_name || chosenAgent.agent_id) : (ag || '');
  return {
    queue: q, agent: ag, agentOptions, queueOptions, queueLabel, agentName,
    allAgentsText: q ? `All agents in ${queueLabel}` : 'All agents',
    allQueuesText: chosenAgent ? `All of ${possessive(agentName)} queues` : 'All queues',
  };
}

// ── Range-level KPI derivation (from TOTALS, never averages-of-averages) ───────
// When a single agent is selected, the backend row already carries the exact
// per-agent values (incl. avg_ring_seconds = AVG excluding NULL); use them as-is.
// For "All agents", counts/totals sum exactly; averages are recomputed from
// totals: answer_rate = Σanswered/Σoffered, avg_talk = Σtotal_talk/Σanswered,
// avg_ring = Σtotal_ring/Σoffered (per-offered-leg weighted).
// An agent who is chosen but has no row (no calls in this period / queue) shows
// zeros, never the team totals.
const EMPTY_KPIS = { offered: 0, answered: 0, missed: 0, answer_rate: null, avg_talk: null, total_talk: 0, avg_ring: null };
function deriveKpis(rows, singleAgentRow, agentChosen = false) {
  if (agentChosen && !singleAgentRow) return EMPTY_KPIS;
  if (singleAgentRow) {
    const r = singleAgentRow;
    return {
      offered: num(r.calls_offered), answered: num(r.calls_answered), missed: num(r.calls_missed),
      answer_rate: num(r.calls_offered) > 0 && r.answer_rate != null ? Number(r.answer_rate) : null,
      avg_talk: avgTalkOf(r), total_talk: num(r.total_talk_seconds),
      avg_ring: avgRingOf(r),
    };
  }
  const t = rows.reduce((a, r) => ({
    offered: a.offered + num(r.calls_offered),
    answered: a.answered + num(r.calls_answered),
    missed: a.missed + num(r.calls_missed),
    total_talk: a.total_talk + num(r.total_talk_seconds),
    total_ring: a.total_ring + num(r.total_ring_seconds),
  }), { offered: 0, answered: 0, missed: 0, total_talk: 0, total_ring: 0 });
  return {
    offered: t.offered, answered: t.answered, missed: t.missed,
    answer_rate: t.offered ? Math.round((t.answered / t.offered) * 1000) / 10 : null,
    avg_talk: t.answered ? Math.round(t.total_talk / t.answered) : null,
    total_talk: t.total_talk,
    avg_ring: t.offered && t.total_ring > 0 ? Math.round(t.total_ring / t.offered) : null,
  };
}

// ── Build the daily trend series (aggregate per-day when All agents) ──────────
function buildDaily(dailyRows, singleAgent) {
  if (singleAgent) {
    return [...dailyRows]
      .sort((a, b) => String(a.day).localeCompare(String(b.day)))
      .map(r => ({
        day: String(r.day), offered: num(r.calls_offered), answered: num(r.calls_answered),
        // null = no data that day → a gap in the chart, never a drop to 0.
        missed: num(r.calls_missed), answer_rate: num(r.calls_offered) > 0 && r.answer_rate != null ? Number(r.answer_rate) : null,
        avg_talk: avgTalkOf(r), avg_ring: avgRingOf(r),
      }));
  }
  const g = new Map();
  for (const r of dailyRows) {
    const k = String(r.day);
    if (!g.has(k)) g.set(k, { day: k, offered: 0, answered: 0, missed: 0, total_talk: 0, total_ring: 0 });
    const d = g.get(k);
    d.offered += num(r.calls_offered); d.answered += num(r.calls_answered); d.missed += num(r.calls_missed);
    d.total_talk += num(r.total_talk_seconds); d.total_ring += num(r.total_ring_seconds);
  }
  return [...g.values()].sort((a, b) => a.day.localeCompare(b.day)).map(d => ({
    day: d.day, offered: d.offered, answered: d.answered, missed: d.missed,
    answer_rate: d.offered ? Math.round((d.answered / d.offered) * 1000) / 10 : null,
    avg_talk: d.answered ? Math.round(d.total_talk / d.answered) : null,
    avg_ring: d.offered && d.total_ring > 0 ? Math.round(d.total_ring / d.offered) : null,
  }));
}

// Supervisor-friendly date label. Accepts a clean 'YYYY-MM-DD' (the API now
// returns this) and is defensive against a stray ISO timestamp — it reads only
// the date portion as a STRING, so there is no timezone conversion / day shift.
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
function dayLabel(d) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d));
  if (!m) return String(d);
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1] || m[2]}`; // e.g. "27 Sep"
}

// Readable duration for talk/ring axes & tooltips: "45s" or "2:05".
function fmtDurSecs(s) {
  const n = Math.round(Number(s) || 0);
  if (n < 60) return `${n}s`;
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
}

// ── Sortable comparison table ─────────────────────────────────────────────────
const COLS = [
  { key: 'full_name',          label: 'Agent',       align: 'left',  fmt: (r) => r.full_name || r.agent_id },
  { key: 'calls_offered',      label: 'Offered',     align: 'right', fmt: (r) => num(r.calls_offered) },
  { key: 'calls_answered',     label: 'Answered',    align: 'right', fmt: (r) => num(r.calls_answered) },
  { key: 'calls_missed',       label: 'Missed',      align: 'right', fmt: (r) => num(r.calls_missed) },
  { key: 'answer_rate',        label: 'Answer Rate', align: 'right', fmt: (r) => fmtPct1(r.answer_rate) },
  { key: 'avg_talk_seconds',   label: 'Avg Talk',    align: 'right', fmt: (r) => fmtSec(avgTalkOf(r)) },
  { key: 'total_talk_seconds', label: 'Total Talk',  align: 'right', fmt: (r) => fmtSec(r.total_talk_seconds) },
  { key: 'avg_ring_seconds',   label: 'Avg Ring',    align: 'right', fmt: (r) => fmtSec(avgRingOf(r)) },
];

export default function AgentPerformanceDashboard() {
  const [period, setPeriod] = useState(DEFAULT_PERIOD);
  const [from, setFrom]   = useState('');           // Custom period only
  const [to, setTo]       = useState('');
  // The default range is resolved once (business date from the server) and then passed as explicit
  // dates to the whole page, so the top and the Sessions part below always show the same period.
  const [today, setToday] = useState(null);         // business date, null until resolved
  const rangeReady = today != null;
  // Custom: a cleared box falls back to the same default the server uses (to = today, from = to − 6 days).
  // Quick picks: the range is worked out from the business date.
  const preset  = periodRange(period, today);
  const effTo   = period === 'custom' ? (to || today) : preset.to;
  const effFrom = period === 'custom' ? (from || (effTo ? addDaysStr(effTo, -6) : '')) : preset.from;
  const [agentSel, setAgent] = useState('');        // '' = All agents
  const [queueSel, setQueue] = useState('');        // '' = All queues
  const [agents, setAgents] = useState([]);
  const [queues, setQueues] = useState([]);
  const [rows, setRows]   = useState([]);           // /reports/agent-performance
  const [daily, setDaily] = useState([]);           // /reports/agent-daily
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [sortKey, setSortKey] = useState('calls_answered');
  const [sortDir, setSortDir] = useState('desc');

  useEffect(() => { AgentsApi.list().then(r => setAgents(Array.isArray(r) ? r : [])).catch(() => {}); }, []);
  // Queue names also come from the agents' tiers, so the list still works if this call is refused.
  useEffect(() => { QueuesApi.list().then(r => setQueues(Array.isArray(r) ? r : [])).catch(() => {}); }, []);

  const lists = useMemo(() => narrowFilters({ queues, agents, queue: queueSel, agent: agentSel }),
    [queues, agents, queueSel, agentSel]);
  const { agent, queue } = lists;
  // Keep the stored choice in step when it no longer fits (e.g. the lists changed).
  useEffect(() => { if (agentSel !== agent) setAgent(agent); }, [agentSel, agent]);
  useEffect(() => { if (queueSel !== queue) setQueue(queue); }, [queueSel, queue]);

  function chooseQueue(q) {
    setQueue(q);
    // An agent who is not in the new queue no longer fits → All agents.
    if (q && agent) {
      const row = agents.find(a => a.agent_id === agent);
      if (row && !agentQueues(row).includes(q)) setAgent('');
    }
  }
  function choosePeriod(p) {
    if (p === 'custom') { setFrom(effFrom); setTo(effTo); }   // start from the range on screen
    setPeriod(p);
  }
  const filtersChanged = period !== DEFAULT_PERIOD || queue !== '' || agent !== '';
  function resetFilters() {
    setPeriod(DEFAULT_PERIOD); setQueue(''); setAgent('');
    if (today) { setTo(today); setFrom(addDaysStr(today, -6)); }
  }

  useEffect(() => {
    let off = false;
    const apply = (d) => { if (off) return; setTo(d); setFrom(addDaysStr(d, -6)); setToday(d); };
    Stats.businessDate()
      .then((r) => apply(/^\d{4}-\d{2}-\d{2}$/.test(r?.business_date || '') ? r.business_date : localIsoDate(new Date())))
      .catch(() => apply(localIsoDate(new Date())));   // fallback: this computer's date
    return () => { off = true; };
  }, []);

  const load = useCallback(async () => {
    if (!rangeReady) return;
    setLoading(true); setError(null);
    try {
      const params = { from: effFrom, to: effTo };
      if (queue) params.queue = queue;                 // omitted when All queues (unchanged request)
      const [perf, day] = await Promise.all([
        Reports.agentPerformance(params),
        Reports.agentDaily({ ...params, agent: agent || undefined }),
      ]);
      setRows(Array.isArray(perf) ? perf : []);
      setDaily(Array.isArray(day) ? day : []);
    } catch (e) {
      setError(e.response?.data?.error || e.message || 'Failed to load agent performance');
    } finally { setLoading(false); }
  }, [effFrom, effTo, agent, queue, rangeReady]);

  useEffect(() => { load(); }, [load]);

  const singleAgentRow = agent ? rows.find(r => r.agent_id === agent) || null : null;
  const kpi = useMemo(() => deriveKpis(rows, singleAgentRow, Boolean(agent)), [rows, singleAgentRow, agent]);
  const series = useMemo(() => buildDaily(daily, Boolean(agent)), [daily, agent]);

  const tableRows = useMemo(() => {
    const list = agent ? rows.filter(r => r.agent_id === agent) : rows;
    const dir = sortDir === 'asc' ? 1 : -1;
    return [...list].sort((a, b) => {
      const av = a[sortKey], bv = b[sortKey];
      if (sortKey === 'full_name') return String(av || a.agent_id).localeCompare(String(bv || b.agent_id)) * dir;
      return (num(av) - num(bv)) * dir;
    });
  }, [rows, agent, sortKey, sortDir]);

  // Recognition selection — transparent, metric-specific, NO composite score.
  // Deterministic ties (primary metric → supporting volume → agent_id asc).
  //   All agents  → 3 team award winners.
  //   One agent   → that agent's own summary on the same 3 metrics (never
  //                 "top performer against themselves").
  const recognition = useMemo(() => {
    if (rows.length === 0) return null;
    const nm = r => r.full_name || r.agent_id;

    if (agent) {
      const r = singleAgentRow || rows.find(x => x.agent_id === agent);
      if (!r) return null;
      return {
        mode: 'single',
        title: `Agent Performance — ${nm(r)}`,
        cards: [
          { label: 'Calls Answered',              who: nm(r), value: `${num(r.calls_answered)} calls`, sub: `of ${num(r.calls_offered)} offered` },
          { label: 'Answer Rate',                 who: nm(r), value: fmtPct1(r.answer_rate),            sub: `${num(r.calls_answered)}/${num(r.calls_offered)} answered/offered` },
          { label: 'Fastest Response (Avg Ring)', who: nm(r), value: fmtSec(avgRingOf(r)),              sub: hasRingData(r) ? `${num(r.calls_answered)} answered` : 'no ring time recorded' },
        ],
      };
    }

    const idAsc = (a, b) => String(a.agent_id).localeCompare(String(b.agent_id));
    const mostAnswered = [...rows].sort((a, b) =>
      num(b.calls_answered) - num(a.calls_answered) || Number(b.answer_rate) - Number(a.answer_rate) || idAsc(a, b))[0];
    const bestRate = [...rows].sort((a, b) =>
      Number(b.answer_rate) - Number(a.answer_rate) || num(b.calls_answered) - num(a.calls_answered) || idAsc(a, b))[0];
    // Only agents with ring data can be "fastest" (no other recognition rule changed).
    const fastest = rows.filter(hasRingData).sort((a, b) =>
      num(a.avg_ring_seconds) - num(b.avg_ring_seconds) || num(b.calls_answered) - num(a.calls_answered) || idAsc(a, b))[0] || null;

    return {
      mode: 'team',
      title: 'Recognition',
      cards: [
        { icon: 'trophy', label: 'Most Calls Answered', who: nm(mostAnswered), value: `${num(mostAnswered.calls_answered)} calls`,       sub: `${fmtPct1(mostAnswered.answer_rate)} answer rate` },
        { icon: 'award',  label: 'Highest Answer Rate', who: nm(bestRate),     value: fmtPct1(bestRate.answer_rate),                     sub: `${num(bestRate.calls_answered)}/${num(bestRate.calls_offered)} answered/offered` },
        fastest
          ? { icon: 'zap', label: 'Fastest Response', who: nm(fastest), value: `${fmtSec(fastest.avg_ring_seconds)} avg ring`, sub: `${num(fastest.calls_answered)} answered` }
          : { icon: 'zap', label: 'Fastest Response', who: '—', value: '—', sub: 'no ring time recorded in this period' },
      ],
    };
  }, [rows, agent, singleAgentRow]);

  function toggleSort(key) {
    if (key === sortKey) setSortDir(d => (d === 'asc' ? 'desc' : 'asc'));
    else { setSortKey(key); setSortDir(key === 'full_name' ? 'asc' : 'desc'); }
  }

  const scope = agent ? (lists.agentName || agent) : 'All agents';
  const queueScope = queue ? lists.queueLabel : 'All queues';

  return (
    <div className="space-y-4">
      {/* ── Filters ─────────────────────────────────────────────────────────── */}
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 min-w-0 max-w-full">
          <span className="text-[0.6875rem] font-semibold text-ink-faint">Period</span>
          <select aria-label="Period" value={period} onChange={e => choosePeriod(e.target.value)} className="field-input w-auto max-w-full">
            {PERIODS.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
          </select>
        </label>
        {period === 'custom' && (
          <>
            <label className="flex flex-col gap-1 min-w-0 max-w-full">
              <span className="text-[0.6875rem] font-semibold text-ink-faint">From</span>
              <input type="date" aria-label="From" value={from} onChange={e => setFrom(e.target.value)} className="field-input w-auto max-w-full" />
            </label>
            <label className="flex flex-col gap-1 min-w-0 max-w-full">
              <span className="text-[0.6875rem] font-semibold text-ink-faint">To</span>
              <input type="date" aria-label="To" value={to} onChange={e => setTo(e.target.value)} className="field-input w-auto max-w-full" />
            </label>
          </>
        )}
        <label className="flex flex-col gap-1 min-w-0 max-w-full">
          <span className="text-[0.6875rem] font-semibold text-ink-faint">Queue</span>
          <select aria-label="Queue" value={queue} onChange={e => chooseQueue(e.target.value)} className="field-input w-auto max-w-full">
            <option value="">{lists.allQueuesText}</option>
            {lists.queueOptions.map(q => <option key={q.name} value={q.name}>{q.label}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 min-w-0 max-w-full">
          <span className="text-[0.6875rem] font-semibold text-ink-faint">Agent</span>
          <select aria-label="Agent" value={agent} onChange={e => setAgent(e.target.value)} className="field-input w-auto max-w-full">
            <option value="">{lists.allAgentsText}</option>
            {lists.agentOptions.map(a => <option key={a.agent_id} value={a.agent_id}>{a.full_name} ({a.agent_id})</option>)}
          </select>
        </label>
        {filtersChanged && (
          <button type="button" onClick={resetFilters}
            className="pb-2 text-xs font-medium text-primary hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50 rounded-sm">
            Reset filters
          </button>
        )}
        <span className="text-[0.6875rem] text-ink-faint pb-2 min-w-0" data-testid="ap-scope">
          Scope: <strong className="text-ink-dim">{queueScope}</strong>
          {' · '}<strong className="text-ink-dim">{scope}</strong>
          {rangeReady && ` · ${effFrom} to ${effTo}`}
        </span>
      </div>

      {loading && <LoadingState rows={4} cols={6} label="Loading agent performance…" />}

      {error && !loading && (
        <div className="rounded-lg border border-danger/30 bg-danger/10 px-4 py-3 text-sm text-danger">{error}</div>
      )}

      {!loading && !error && (
        <>
          {/* ① Recognition — the primary focus (transparent, metric-specific) */}
          {rows.length > 0 && <RecognitionHero recognition={recognition} />}

          {/* ② Team KPIs — width-driven reflow: columns are derived from the
              available space (min usable card ≈ 150px) rather than a fixed
              count, so the seven cards spread across one row on wide screens and
              gracefully wrap to multiple rows when narrower or zoomed in. */}
          <div className="kpi-grid">
            <KpiCard label="Calls Offered"  value={kpi.offered}  tone="blue"   icon={Phone} />
            <KpiCard label="Calls Answered" value={kpi.answered} tone="green"  icon={CheckCircle2} />
            <KpiCard label="Calls Missed"   value={kpi.missed}   tone={kpi.missed > 0 ? 'red' : 'default'} icon={PhoneMissed} />
            <KpiCard label="Answer Rate"    value={kpi.answer_rate == null ? '—' : `${kpi.answer_rate}`} suffix={kpi.answer_rate == null ? '' : '%'} tone="green" icon={PhoneIncoming} />
            <KpiCard label="Avg Talk"       value={fmtSec(kpi.avg_talk)}  tone="default" icon={Timer} />
            <KpiCard label="Total Talk"     value={fmtSec(kpi.total_talk)} tone="default" icon={Timer} />
            <KpiCard label="Avg Ring"       value={fmtSec(kpi.avg_ring)}  tone="amber"   icon={Radio} />
          </div>

          {rows.length === 0 ? (
            <Panel><EmptyState icon={Users} title="No agent activity" body="No agent legs were recorded for the selected period." /></Panel>
          ) : agent && !singleAgentRow ? (
            <Panel><EmptyState icon={Users} title={`No calls for ${lists.agentName || agent}`}
              body="No calls were offered to this agent for the queue and dates shown above. Choose another period or queue, or Reset filters." /></Panel>
          ) : (
            <>
              {/* ── Comparison table ──────────────────────────────────────────── */}
              <Panel eyebrow="Historical" title="Agent Comparison" noPad>
                <div className="overflow-x-auto">
                  <table className="data-table">
                    <thead>
                      <tr className="border-b border-border">
                        {COLS.map(c => (
                          <th key={c.key}
                            onClick={() => toggleSort(c.key)}
                            className={`th cursor-pointer select-none ${c.align === 'right' ? 'text-right' : 'text-left'}`}>
                            {c.label}{sortKey === c.key ? (sortDir === 'asc' ? ' ▲' : ' ▼') : ''}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {tableRows.map(r => (
                        <tr key={r.agent_id} className="tr-row">
                          {COLS.map(c => (
                            <td key={c.key} className={`${c.align === 'right' ? 'td-num' : 'td'} ${c.key === 'full_name' ? 'font-semibold' : ''}`}>
                              {c.fmt(r)}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Panel>

              {/* ── Daily trends ──────────────────────────────────────────────── */}
              <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                <Panel eyebrow="Trend" title="Calls: Offered · Answered · Missed">
                  <TrendChart data={series} kind="bars" />
                </Panel>
                <Panel eyebrow="Trend" title="Answer Rate">
                  <TrendChart data={series} kind="rate" />
                </Panel>
                <Panel eyebrow="Trend" title="Average Talk Time">
                  <TrendChart data={series} kind="talk" />
                </Panel>
                <Panel eyebrow="Trend" title="Average Ring Time">
                  <TrendChart data={series} kind="ring" />
                </Panel>
              </div>

              {/* ── Individual drill-down (reuses AgentSessionsTab) ────────────── */}
              <Panel eyebrow="Drill-down" title="Agent Sessions & Activity" noPad>
                <div className="p-2">
                  <AgentSessionsTab from={effFrom} to={effTo} />
                </div>
              </Panel>
            </>
          )}
        </>
      )}
    </div>
  );
}

// ── Recognition hero — the primary, professional recognition band ────────────
// Team mode: 3 metric-specific award cards. Single-agent mode: that agent's own
// summary on the same 3 metrics. Every card states the metric + value + context.
function RecognitionHero({ recognition }) {
  if (!recognition) return null;
  const ICON = { trophy: Trophy, award: Award, zap: Zap };
  const isTeam = recognition.mode === 'team';
  return (
    <Panel eyebrow={isTeam ? 'This period' : 'Selected agent'} title={recognition.title}>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        {recognition.cards.map((c, i) => {
          const Ico = isTeam ? (ICON[c.icon] || Trophy) : Award;
          return (
            <div key={i} className="flex items-start gap-3 rounded-xl border border-border bg-surface-2 px-4 py-4 shadow-card">
              <span className="h-11 w-11 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
                <Ico size={22} />
              </span>
              <div className="min-w-0">
                <p className="text-[0.6875rem] font-semibold text-ink-faint">{c.label}</p>
                <p className="text-lg font-semibold text-ink truncate leading-tight">{c.who}</p>
                <p className="text-base font-mono font-semibold text-primary tabular-nums mt-0.5">{c.value}</p>
                {c.sub && <p className="text-[0.6875rem] text-ink-dim mt-0.5">{c.sub}</p>}
              </div>
            </div>
          );
        })}
      </div>
      {isTeam && (
        <p className="text-[0.6875rem] text-ink-faint mt-3">
          Metric-specific recognition — no composite score. Ties broken by supporting volume, then agent&nbsp;ID.
        </p>
      )}
    </Panel>
  );
}

// ── Recharts trend renderer ───────────────────────────────────────────────────
function TrendChart({ data, kind }) {
  if (!data || data.length === 0) {
    return <p className="text-xs text-ink-faint py-8 text-center">No daily data for the selected period.</p>;
  }
  const axisTick = performanceChartStyle.axisTick;
  // Per-metric Y-axis unit formatter + tooltip value formatter, so every chart
  // shows correct units (calls / % / duration) rather than bare numbers.
  const isDuration = kind === 'talk' || kind === 'ring';
  const yFmt = kind === 'rate' ? (v => `${v}%`) : isDuration ? fmtDurSecs : (v => `${v}`);
  const tipFmt = kind === 'rate'
    ? (v => [`${v}%`, 'Answer Rate'])
    : isDuration
      ? (v => [fmtDurSecs(v), kind === 'talk' ? 'Avg Talk' : 'Avg Ring'])
      : (v, n) => [`${v} calls`, n];
  const common = (
    <>
      <CartesianGrid strokeDasharray="3 3" stroke={performanceChartStyle.grid} vertical={false} />
      <XAxis dataKey="day" tickFormatter={dayLabel} tick={axisTick} axisLine={false} tickLine={false} interval="preserveStartEnd" minTickGap={24} />
      <YAxis tick={axisTick} axisLine={false} tickLine={false} allowDecimals={false} width={40}
        tickFormatter={yFmt} domain={kind === 'rate' ? [0, 100] : undefined} />
      <Tooltip contentStyle={performanceChartStyle.tooltip} labelFormatter={dayLabel} formatter={tipFmt} />
    </>
  );
  return (
    <ResponsiveContainer width="100%" height={200}>
      {kind === 'bars' ? (
        <BarChart data={data} margin={{ top: 4, right: 6, left: -20, bottom: 0 }} barCategoryGap="25%">
          {common}
          <Bar dataKey="offered"  name="Calls Offered"  fill={PERF.offered} radius={[2, 2, 0, 0]} />
          <Bar dataKey="answered" name="Calls Answered" fill={PERF.answered} radius={[2, 2, 0, 0]} />
          <Bar dataKey="missed"   name="Calls Missed"   fill={PERF.missed} radius={[2, 2, 0, 0]} />
        </BarChart>
      ) : (
        <LineChart data={data} margin={{ top: 4, right: 6, left: -20, bottom: 0 }}>
          {common}
          <Line type="monotone"
            dataKey={kind === 'rate' ? 'answer_rate' : kind === 'talk' ? 'avg_talk' : 'avg_ring'}
            name={kind === 'rate' ? 'Answer Rate' : kind === 'talk' ? 'Avg Talk' : 'Avg Ring'}
            stroke={kind === 'rate' ? PERF.rate : kind === 'talk' ? PERF.talk : PERF.ring}
            strokeWidth={2} dot={false} />
        </LineChart>
      )}
    </ResponsiveContainer>
  );
}
