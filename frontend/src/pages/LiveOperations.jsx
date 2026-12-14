import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Headphones, Search, AlertTriangle, RefreshCw,
  ChevronDown, ChevronRight, ListTree, CheckCircle2,
} from 'lucide-react';
import { Calls, Stats, Schedules, Agents as AgentsApi } from '../api/client.js';
import { useSocketEvent } from '../api/socket.js';
import { useAuth } from '../hooks/useAuth.js';
import Panel, { LiveIndicator } from '../components/Panel.jsx';
import EmptyState from '../components/EmptyState.jsx';
import StatusBadge from '../components/StatusBadge.jsx';
import PhoneStatus from '../components/PhoneStatus.jsx';
import MonitorBar from './liveops/MonitorBar.jsx';
import { applyPhoneEvent } from '../lib/phoneStatus.js';
import { QueuePerformance, AlertsPanel, CallsByHour, AgentOverview } from './liveops/Panels.jsx';
import { buildQueueRows, buildAlerts, agentStateCounts, overallServiceLevel, overallAvgWait, sumToday, inScope, agentInScope } from './liveops/model.js';
import KpiHeader from './liveops/KpiHeader.jsx';
import StatusLine from './liveops/StatusLine.jsx';
import ScopeBar from './liveops/ScopeBar.jsx';
import { useWorkspacePrefs } from './liveops/useWorkspacePrefs.js';
import { fmtDur, qn, secsSince, timeOf } from './liveops/format.js';
import { useNow, setClockSkew } from './liveops/clock.js';
import Elapsed from './liveops/Elapsed.jsx';

// ─────────────────────────────────────────────────────────────────────────────
// Live Operations — the primary real-time supervisor workspace. It does NOT own
// any business logic: it merges three EXISTING canonical sources into one view
// model, on ONE shared clock, over the ONE existing Socket.IO connection.
//   • GET /calls/live       → waiting + connected calls (callsController)
//   • GET /stats/live-agents → agent operational_state + current_call + anchors
//   • GET /stats/queues      → per-queue sla_seconds (service level target)
// No new backend, no second state model, no per-row timers, no per-second fetch.
// ─────────────────────────────────────────────────────────────────────────────

const STALE_MS = 15_000; // real-time feed considered STALE if no refresh in this window

// Agent / call state visuals come from the shared StatusBadge (one status
// language app-wide). Backend states map 1:1: Idle → "Available",
// Connected → "On Call". Labels are unchanged from the previous UI.
const AGENT_STATE_ORDER = { 'On Call': 0, 'Ringing': 1, 'Idle': 2, 'On Break': 3, 'Offline': 4 };

const QUICK = ['All', 'Attention', 'Waiting', 'Ringing', 'On Call', 'Available', 'Break', 'Offline'];

// Which call/agent states each quick filter reveals (single page-wide lens).
const CALL_STATES_FOR = {
  All: ['Waiting', 'Ringing'], Attention: ['Waiting', 'Ringing'],
  Waiting: ['Waiting'], Ringing: ['Ringing'], 'On Call': ['Connected'],
  Available: [], Break: [], Offline: [],
};
const AGENT_STATES_FOR = {
  All: ['Idle', 'Ringing', 'On Call', 'On Break', 'Offline'], Attention: ['Ringing'],
  Waiting: [], Ringing: ['Ringing'], 'On Call': ['On Call'],
  Available: ['Idle'], Break: ['On Break'], Offline: ['Offline'],
};

// ── Ordering by timestamp (LO-1) ─────────────────────────────────────────────
// Rows keep timestamps, not durations, so they do not change every second. "Longest first" = oldest
// timestamp first; a missing timestamp sorts last (as a missing duration did before).
const LAST = Number.MAX_SAFE_INTEGER;
const oldestFirst = (ta, tb) => (ta ?? LAST) - (tb ?? LAST);

// ── Shared presentational helpers ────────────────────────────────────────────
const DASH = <span className="text-ink-disabled" aria-label="none">—</span>;

// Caller identity: name on top (when present), number underneath. The values
// passed in are exactly what the backend authorized for this viewer — masking
// and caller-ID permissions are decided upstream and never altered here.
function Caller({ name, number }) {
  if (!name) return <span className="tabular-nums text-ink">{number}</span>;
  return (
    <div className="min-w-0 leading-tight">
      <div className="font-medium text-ink break-words max-w-[18rem]">{name}</div>
      <div className="text-xs tabular-nums text-ink-dim">{number}</div>
    </div>
  );
}

function SortControl({ value, onChange, options, label }) {
  return (
    <label className="flex items-center gap-1.5 text-xs text-ink-dim">
      <span className="hidden sm:inline">Sort</span>
      <select value={value} onChange={e => onChange(e.target.value)} aria-label={label}
        className="input-sm pr-7 text-xs max-w-[12rem]">
        {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
    </label>
  );
}

// ── Calls Requiring Attention ────────────────────────────────────────────────
const CALL_SORTS = [
  ['attention', 'Attention'], ['wait', 'Longest waiting'], ['newest', 'Newest'],
  ['sla', 'SLA breached'], ['queue', 'Queue'], ['agent', 'Agent'],
];

// One call row. Memoized: it re-renders only when its data or its breached flag changes; the running
// duration is an <Elapsed> cell that ticks on its own.
const CallRow = memo(function CallRow({ r, breached }) {
  return (
    <tr className={`tr-row ${breached ? 'bg-status-error/[0.05] shadow-[inset_3px_0_0_rgb(var(--status-error))]' : ''}`}>
      <td className="td w-[120px]"><StatusBadge status={r.state} /></td>
      <td className="td">
        <Caller name={r.caller_name} number={r.caller_name ? (r.ani || '—') : (r.ani || 'Unknown')} />
      </td>
      <td className="td-secondary break-words max-w-[14rem]">{r.queue || DASH}</td>
      <td className="td">
        {r.agent_name || r.agent_ext ? (
          <div className="leading-tight min-w-0">
            <div className="break-words max-w-[14rem]">{r.agent_name || DASH}</div>
            {r.agent_ext && <div className="text-xs tabular-nums text-ink-faint">Ext {r.agent_ext}</div>}
          </div>
        ) : DASH}
      </td>
      <td className="td whitespace-nowrap">
        <span className={`tabular-nums font-semibold ${breached ? 'text-status-error' : 'text-ink'}`}><Elapsed since={r._durAt} /></span>
        <span className="ml-1.5 text-[0.6875rem] text-ink-faint">{r.durLabel}</span>
      </td>
      <td className="td whitespace-nowrap">
        {r.state === 'Waiting'
          ? (breached
              ? <span className="inline-flex items-center gap-1 text-xs font-semibold text-status-error"><AlertTriangle size={13} aria-hidden="true" /> Breached</span>
              : <span className="inline-flex items-center gap-1 text-xs text-ink-dim"><CheckCircle2 size={13} className="text-status-available" aria-hidden="true" /> Within</span>)
          : DASH}
      </td>
    </tr>
  );
});

function CallsTable({ rows, breached, allEmpty, sort, onSort }) {
  return (
    <Panel title="Calls waiting & ringing" count={rows.length} noPad
      action={<SortControl value={sort} onChange={onSort} options={CALL_SORTS} label="Sort calls" />}>
      {rows.length === 0 ? (
        /* Compact empty state — collapses to one row so the agent floor rises
           immediately when the floor is quiet. */
        <EmptyState compact tone={allEmpty ? 'ok' : 'neutral'}
          title={allEmpty ? 'No callers waiting' : 'No calls match the current filters'}
          body={allEmpty ? 'callers waiting in a queue or ringing an agent appear here; calls in progress are in the agent floor' : 'adjust the filters or search'} />
      ) : (
        <div className="overflow-auto tall:max-h-[46vh]">
          <table className="data-table" style={{ minWidth: 720 }}>
            <thead className="sticky top-0 z-10">
              <tr>
                {['State', 'Caller', 'Queue', 'Agent', 'Duration', 'SLA'].map(h => (
                  <th key={h} scope="col" className="th">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(r => <CallRow key={r.uuid} r={r} breached={breached.has(r.uuid)} />)}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

// ── Agent Floor Status ───────────────────────────────────────────────────────
const AGENT_SORTS = [
  ['state', 'State'], ['duration', 'Longest state duration'], ['agent', 'Agent'],
  ['ext', 'Extension'], ['calldur', 'Current call duration'],
];

// One agent row. Memoized: a clock tick re-renders only its <Elapsed> cells, never the row.
const AgentRow = memo(function AgentRow({ r, canChangeState, onSetStatus, canHangup, onHangup,
  canMonitor, onListen, monitorCallUuid, monitorBusy }) {
  const cc = r.current_call;
  const queues = (r.queues || []).map(q => q.display_name || qn(q.queue));
  return (
    <tr className="tr-row">
      <td className="td">
        <div className="leading-tight min-w-0">
          <div className="font-medium break-words max-w-[16rem]">{r.full_name || r.agent_id}</div>
          <div className="text-xs text-ink-faint tabular-nums">
            {r.avaya_extension ? `Ext ${r.avaya_extension}` : 'No ext'}
            {r._loginAt != null && r.operational_state !== 'Offline' && <> · logged in <Elapsed since={r._loginAt} /></>}
          </div>
        </div>
      </td>
      <td className="td">
        <StatusBadge status={r.operational_state}
          label={r.operational_state === 'On Break' && r.break_name ? `On Break · ${r.break_name}` : undefined} />
        <PhoneStatus status={r.phone_status} className="mt-1 flex" />
      </td>
      <td className="td tabular-nums whitespace-nowrap"><Elapsed since={r._stateAt} /></td>
      <td className="td">{queues.length ? (
        <div className="flex flex-wrap gap-1 max-w-[20rem]">{queues.map(n => (
          <span key={n} className="rounded bg-surface-2 px-1.5 py-0.5 text-[0.6875rem] text-ink-dim whitespace-nowrap">{n}</span>))}</div>
      ) : DASH}</td>
      <td className="td">
        {cc ? (
          <div className="leading-tight min-w-0">
            <div className="tabular-nums break-words max-w-[16rem]">
              {cc.caller_name ? `${cc.caller_name} (${cc.ani || '—'})` : (cc.ani || 'unknown')}
            </div>
            {cc.queue_name && <div className="text-xs text-ink-faint break-words">→ {qn(cc.queue_name)}</div>}
            {canMonitor && cc.call_uuid && (monitorCallUuid === cc.call_uuid ? (
              <span className="mt-1 mr-3 inline-block text-[0.6875rem] font-medium text-brand">Monitoring…</span>
            ) : (
              <button type="button" onClick={() => onListen(r, cc)} disabled={!!monitorCallUuid || monitorBusy}
                className="mt-1 mr-3 rounded-sm text-[0.6875rem] font-medium text-brand hover:underline disabled:opacity-40 disabled:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/50"
                title={monitorCallUuid ? 'Stop the call you are monitoring first' : 'Ring your phone and listen to this call'}
                aria-label={`Listen to the call of ${r.full_name || r.agent_id}`}>Listen</button>
            ))}
            {canHangup && cc.call_uuid && (
              <button type="button" onClick={() => onHangup(r, cc)}
                className="mt-1 text-[0.6875rem] font-medium text-status-error hover:underline"
                title="End this call in FreeSWITCH (use when a call is stuck)">Force hang-up</button>
            )}
          </div>
        ) : DASH}
      </td>
      <td className="td tabular-nums whitespace-nowrap">
        {r._callAt != null ? <Elapsed since={r._callAt} /> : DASH}
      </td>
      {canChangeState && (
        <td className="td">
          <select value="" onChange={e => { if (e.target.value) onSetStatus(r.agent_id, e.target.value); }}
            aria-label={`Set state for ${r.full_name || r.agent_id}`}
            className="input-sm text-xs">
            <option value="">Set…</option>
            <option value="Available">Available</option>
            <option value="On Break">On Break</option>
            <option value="Logged Out">Logged Out</option>
          </select>
        </td>
      )}
    </tr>
  );
});

function AgentsTable({ rows, allEmpty, canChangeState, onSetStatus, sort, onSort, canHangup, onHangup,
  canMonitor, onListen, monitorCallUuid, monitorBusy }) {
  const cols = ['Agent', 'State', 'In State', 'Queue(s)', 'Current Call', 'Call Dur', canChangeState ? 'Action' : ''].filter(Boolean);
  return (
    <Panel title="Agent Floor Status" count={rows.length} noPad
      action={<SortControl value={sort} onChange={onSort} options={AGENT_SORTS} label="Sort agents" />}>
      {rows.length === 0 ? (
        <EmptyState icon={Headphones}
          title={allEmpty ? 'No agents configured' : 'No agents match the current filters'}
          body={allEmpty ? 'Agent states will appear here in real time.' : 'Adjust the filters or search to see agents.'} />
      ) : (
        <div className="overflow-auto tall:max-h-[46vh]">
          <table className="data-table" style={{ minWidth: 760 }}>
            <thead className="sticky top-0 z-10">
              <tr>
                {cols.map(h => (
                  <th key={h} scope="col" className="th">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <AgentRow key={r.agent_id} r={r} canChangeState={canChangeState} onSetStatus={onSetStatus}
                  canHangup={canHangup} onHangup={onHangup} canMonitor={canMonitor} onListen={onListen}
                  monitorCallUuid={monitorCallUuid} monitorBusy={monitorBusy} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

// ── IVR & Pre-Queue Monitor ──────────────────────────────────────────────────
// Live view of callers observed in the IVR BEFORE they enter a real queue.
// Everything shown is directly observed. Eligibility and target queue are shown
// when the backend reports them; today it deliberately reports null (not yet
// reliably observable — see the Phase-1A report), so they read "Not reported".
const NOT_REPORTED = <span className="text-ink-faint" title="Not reported by the pre-queue feed yet">Not reported</span>;

// One IVR caller row (memoized; the two times tick in <Elapsed> cells).
const PreQueueRow = memo(function PreQueueRow({ r, showExtra }) {
  return (
    <tr className="tr-row">
      {/* Caller name (r.callerName) and full number (r.caller) are present
          only for users the backend authorized via view_caller_id / admin;
          everyone else sees the masked number. */}
      <td className="td">
        {(r.caller || r.callerMasked || r.callerName)
          ? <Caller name={r.callerName} number={r.caller || r.callerMasked} />
          : <span className="text-ink-faint" title="Not reliably observable yet">Unknown</span>}
      </td>
      <td className="td">
        <span className="inline-flex items-center px-2 py-0.5 rounded-md text-xs font-medium
          bg-status-oncall/10 text-status-oncall break-words">
          {r.stage || 'in IVR'}
        </span>
      </td>
      <td className="td tabular-nums font-semibold whitespace-nowrap"><Elapsed since={r.stageSince} /></td>
      {showExtra && <td className="td">{r.eligibilityReason || NOT_REPORTED}</td>}
      {showExtra && <td className="td">{r.targetQueue ? qn(r.targetQueue) : NOT_REPORTED}</td>}
      <td className="td-secondary tabular-nums whitespace-nowrap"><Elapsed since={r.lastUpdate} suffix=" ago" /></td>
      <td className="td-secondary tabular-nums text-xs" title={r.chanUuid}>{r.id}</td>
    </tr>
  );
});

function PreQueuePanel({ rows, open, onToggle, loadFailed, health, scoped = false }) {
  const Chevron = open ? ChevronDown : ChevronRight;
  const hasCallers = rows.length > 0;
  // Eligibility / target queue are not reported by the feed yet: hide empty columns.
  const showExtra = rows.some(r => r.eligibilityReason || r.targetQueue);

  // Feed state, most severe first: feed error > event stream down > stale > live.
  const feed = loadFailed ? { state: 'stale', label: 'Feed unavailable' }
    : health === 'disconnected' ? { state: 'offline', label: 'Disconnected' }
    : health === 'stale' ? { state: 'stale', label: 'Stale' }
    : { state: 'live', label: 'Live' };

  return (
    <section className={`card ${hasCallers ? 'border-primary/40' : ''}`} aria-label="IVR and pre-queue monitor">
      <div className="flex items-center gap-2 min-h-[44px] px-2 pr-4">
        <button onClick={onToggle} aria-expanded={open} aria-controls="prequeue-body"
          className="flex items-center gap-2 min-w-0 rounded-md px-2 py-1.5 hover:bg-surface-2 transition-colors">
          <Chevron size={16} className="text-ink-faint shrink-0" aria-hidden="true" />
          <ListTree size={16} className="text-primary shrink-0" aria-hidden="true" />
          <h2 className="text-section-title">IVR &amp; Pre-Queue Monitor</h2>
          {scoped && <span className="text-xs text-ink-faint" title="Callers in the IVR have no queue yet">· all queues</span>}
          <span className={`count-pill ${hasCallers ? '!bg-primary/10 !text-primary' : ''}`}
            aria-label={`${rows.length} caller${rows.length === 1 ? '' : 's'} in the IVR`}>{rows.length}</span>
        </button>
        <LiveIndicator state={feed.state} label={feed.label} />
        <span className="flex-1" />
        <span className="text-xs text-ink-faint hidden md:inline">Callers before queue entry</span>
      </div>

      {open && (
        <div id="prequeue-body" className="border-t border-border">
          {loadFailed ? (
            <EmptyState compact tone="warn" title="Pre-queue feed unavailable"
              body="retrying automatically with the next refresh" />
          ) : !hasCallers && health === 'disconnected' ? (
            <EmptyState compact tone="warn" title="Event stream disconnected"
              body="callers in the IVR may not be shown until the connection returns" />
          ) : !hasCallers ? (
            <EmptyState compact tone="ok" title="No callers in the IVR"
              body="callers appear here while in the IVR, then move to the queue on transfer" />
          ) : (
            <div className="overflow-auto tall:max-h-[40vh]">
              <table className="data-table" style={{ minWidth: 820 }}>
                <thead className="sticky top-0 z-10">
                  <tr>
                    {['Caller', 'Current Stage', 'In Stage', ...(showExtra ? ['Eligibility', 'Target Queue'] : []), 'Last Update', 'Channel'].map(h => (
                      <th key={h} scope="col" className="th">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map(r => <PreQueueRow key={r.chanUuid} r={r} showExtra={showExtra} />)}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

// ─────────────────────────────────────────────────────────────────────────────

export default function LiveOperations() {
  const { user } = useAuth();
  const canChangeState = user?.role === 'admin'
    || (Array.isArray(user?.permissions) && user.permissions.includes('change_agent_state'));

  const [calls,  setCalls]  = useState([]);
  const [agents, setAgents] = useState([]);
  const [queueMax, setQueueMax] = useState({}); // { normalizedQueueName: max_wait_time }
  const [queueStats, setQueueStats] = useState([]);
  const [hoursByQueue, setHoursByQueue] = useState({}); // { normalizedQueueName: queue-status row } (M4a)
  const [trend, setTrend] = useState([]);
  const [trendFailed, setTrendFailed] = useState(false);
  const [prequeue, setPrequeue] = useState({}); // chanUuid → masked pre-queue record
  const [pqFailed, setPqFailed] = useState(false);
  const [pqOpen, setPqOpen] = useState(true);
  const [esl, setEsl]       = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError]   = useState(null);
  // ONE shared 1 s clock (liveops/clock.js), already corrected by the server skew. Table rows do not
  // depend on it: they hold timestamps and tick through <Elapsed> cells.
  const nowMs = useNow();
  const [lastOk, setLastOk] = useState(0);
  const trendAtRef = useRef(0);

  // Controls (state preserved across refetches — data is swapped underneath).
  const [search, setSearch] = useState('');
  const [queue,  setQueue]  = useState('All');
  const [quick,  setQuick]  = useState('All');
  const [callSort,  setCallSort]  = useState('attention');
  const [agentSort, setAgentSort] = useState('state');

  // Queue scope + saved queue sets (LO-2), kept in this browser per user.
  const [prefs, updatePrefs] = useWorkspacePrefs(user?.id);
  const alertsRef = useRef(null);
  const showAlerts = useCallback(() => {
    const el = alertsRef.current;
    if (!el) return;
    el.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    el.focus({ preventScroll: true });
  }, []);

  // ── Single load: three canonical sources, resilient to partial failure ──────
  const load = useCallback(async () => {
    const [cRes, aRes, qRes, pqRes, tRes, hRes] = await Promise.allSettled([
      Calls.live(), Stats.liveAgents(), Stats.queues(), Calls.prequeue(),
      // Hourly figures change slowly: refresh at most once a minute (less DB load).
      Date.now() - trendAtRef.current > 60_000 ? Stats.callsTrend() : Promise.resolve(null),
      // M4a: Open / Closed per queue that has business hours. Extra and non-fatal.
      Schedules.queueStatus(),
    ]);
    if (hRes.status === 'fulfilled') {
      const map = {};
      for (const h of (Array.isArray(hRes.value) ? hRes.value : [])) map[qn(h.queue)] = h;
      setHoursByQueue(map);
    } // on failure keep the last badges; a missing badge never hides a queue
    if (tRes.status === 'fulfilled') {
      if (tRes.value) { setTrend(Array.isArray(tRes.value) ? tRes.value : []); trendAtRef.current = Date.now(); setTrendFailed(false); }
    } else if (!trendAtRef.current) setTrendFailed(true); // keep the last good chart on a transient error
    // Pre-queue is an INDEPENDENT, additive source: its success/failure never
    // affects the existing call/agent/queue KPIs or the `ok` health signal.
    if (pqRes.status === 'fulfilled') {
      const map = {};
      for (const p of (Array.isArray(pqRes.value) ? pqRes.value : [])) map[p.chanUuid] = p;
      setPrequeue(map);
      setPqFailed(false);
    } else {
      setPqFailed(true);
    }
    let ok = false;
    if (cRes.status === 'fulfilled') { setCalls(Array.isArray(cRes.value) ? cRes.value : []); ok = true; }
    if (aRes.status === 'fulfilled') {
      const d = aRes.value;
      setAgents(Array.isArray(d.agents) ? d.agents : []);
      setEsl(!!d.eslConnected);
      if (d.server_time) setClockSkew(new Date(d.server_time).getTime() - Date.now());
      ok = true;
    }
    if (qRes.status === 'fulfilled') {
      const map = {};
      for (const q of (qRes.value || [])) map[qn(q.queue_name)] = q.sla_seconds ?? null; // service level target (migration 012)
      setQueueMax(map);
      setQueueStats(Array.isArray(qRes.value) ? qRes.value : []);
    }
    if (ok) { setLastOk(Date.now()); setError(null); }
    else setError(cRes.reason?.message || aRes.reason?.message || 'Failed to load live operations');
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  // Fallback polling (resilience if a socket event is missed).
  useEffect(() => { const p = setInterval(load, 6000); return () => clearInterval(p); }, [load]);


  // Debounced socket-driven refetch (union of the two legacy pages' events).
  const debounceRef = useRef(null);
  const scheduleRefresh = useCallback(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(load, 400);
  }, [load]);
  useEffect(() => () => { if (debounceRef.current) clearTimeout(debounceRef.current); }, []);

  useSocketEvent('call:enqueued',   scheduleRefresh);
  useSocketEvent('call:bridged',    scheduleRefresh);
  useSocketEvent('call:bridge-end', scheduleRefresh);
  useSocketEvent('call:abandoned',  scheduleRefresh);
  useSocketEvent('channel:hangup',  scheduleRefresh);
  useSocketEvent('agent:status',    scheduleRefresh);
  const onPhoneEvent = useCallback((evt) => setAgents((prev) => applyPhoneEvent(prev, evt)), []);
  useSocketEvent('agent:phone',     onPhoneEvent);
  useSocketEvent('agent:state',     scheduleRefresh);
  useSocketEvent('agent:offering',  scheduleRefresh);
  useSocketEvent('agent:no-answer', scheduleRefresh);
  useSocketEvent('agent:update',    scheduleRefresh);
  useSocketEvent('esl:status', useCallback((p) => { setEsl(!!p?.connected); scheduleRefresh(); }, [scheduleRefresh]));

  // Pre-queue live updates (supervisor room only) — upsert / remove in place.
  useSocketEvent('prequeue:update', useCallback((p) => {
    if (!p?.chanUuid) return;
    // Socket payloads are ALWAYS masked (full ANI never travels over Socket.IO).
    // The full number comes only from the authorized REST poll; preserve it across
    // masked socket updates so an authorized viewer doesn't flicker to masked.
    setPrequeue(prev => ({ ...prev, [p.chanUuid]: { ...p,
      caller:     p.caller     ?? prev[p.chanUuid]?.caller,
      callerName: p.callerName ?? prev[p.chanUuid]?.callerName } }));
    setPqFailed(false);
  }, []));
  useSocketEvent('prequeue:remove', useCallback((p) => {
    if (!p?.chanUuid) return;
    setPrequeue(prev => { if (!(p.chanUuid in prev)) return prev; const n = { ...prev }; delete n[p.chanUuid]; return n; });
  }, []));

  // Connection health: disconnected (ESL down) > stale (no refresh in window) > connected.
  const health = !esl ? 'disconnected'
    : (lastOk && (Date.now() - lastOk) > STALE_MS) ? 'stale'
    : 'connected';

  // ── Agent rows: timestamps only, rebuilt when the DATA changes (not every second) ──
  const agentRows = useMemo(() => agents.map(a => ({
    ...a,
    _stateAt: timeOf(a.state_since || a.status_since),
    _loginAt: timeOf(a.login_at),
    _callAt:  a.current_call ? timeOf(a.current_call.agent_answer_time) : null,
  })), [agents]);

  const agentsById = useMemo(() => {
    const m = {};
    for (const a of agentRows) m[a.agent_id] = a;
    return m;
  }, [agentRows]);

  // ── Queue scope (LO-2): configured queues, and which of them this screen is about ──
  const queueList = useMemo(() => queueStats
    .map(q => ({ name: qn(q.queue_name), display: q.display_name || qn(q.queue_name) }))
    .sort((a, b) => a.display.localeCompare(b.display)), [queueStats]);
  // A saved queue that no longer exists is dropped; nothing left → all queues.
  const scope = useMemo(() => {
    if (!queueList.length) return [];
    const known = new Set(queueList.map(q => q.name));
    return prefs.scope.filter(n => known.has(n));
  }, [prefs.scope, queueList]);
  const scopeSet = useMemo(() => (scope.length ? new Set(scope) : null), [scope]);
  const setScope = useCallback((next) => { updatePrefs({ scope: next }); setQueue('All'); }, [updatePrefs]);
  const saveSet = useCallback((name, queues) => updatePrefs(p => ({ sets: [...p.sets.filter(s => s.name !== name), { name, queues }] })), [updatePrefs]);
  const deleteSet = useCallback((name) => updatePrefs(p => ({ sets: p.sets.filter(s => s.name !== name) })), [updatePrefs]);
  const scopedAgents = useMemo(() => agentRows.filter(a => agentInScope(scopeSet, a)), [agentRows, scopeSet]);
  const scopedStats = useMemo(() => queueStats.filter(q => inScope(scopeSet, qn(q.queue_name))), [queueStats, scopeSet]);

  // ── Correlated call rows (Waiting + Connected from /calls/live; Ringing
  //    synthesized from agents in Ringing that hold a current_call). Timestamps only. ──
  const callBase = useMemo(() => {
    const out = [];
    const seen = new Set();
    for (const c of calls) {
      const isConnected = c.agent_id && c.disposition === 'answered';
      const state = isConnected ? 'Connected' : 'Waiting';
      const queueName = qn(c.queue_name);
      const enterAt = timeOf(c.queue_enter_time);
      const max = queueMax[queueName];
      const ag = c.agent_id ? agentsById[c.agent_id] : null;
      seen.add(c.call_uuid);
      out.push({
        uuid: c.call_uuid, state, ani: c.ani, caller_name: c.caller_name || null, queue: queueName,
        agent_name: c.agent_name || ag?.full_name || null,
        agent_ext:  c.agent_extension || ag?.avaya_extension || null,
        _durAt: isConnected ? timeOf(c.agent_answer_time) : enterAt,
        durLabel: isConnected ? 'talk' : 'wait',
        _waitAt: enterAt,
        _enter: enterAt ?? 0,
        // Service level target (answered within N s) — only a waiting call can breach it.
        _slaMax: (!isConnected && max != null && max > 0) ? max : null,
      });
    }
    // Ringing calls live on the agent side (calls.disposition has no 'ringing').
    for (const a of agentRows) {
      const cc = a.current_call;
      if (a.operational_state === 'Ringing' && cc && !seen.has(cc.call_uuid)) {
        seen.add(cc.call_uuid);
        out.push({
          uuid: cc.call_uuid, state: 'Ringing', ani: cc.ani, caller_name: cc.caller_name || null, queue: qn(cc.queue_name),
          agent_name: a.full_name, agent_ext: a.avaya_extension,
          _durAt: a._stateAt, durLabel: 'ring', _waitAt: a._stateAt,
          // "Newest" uses when the caller entered the queue (was Date.now(): the row jumped every second).
          _enter: timeOf(cc.queue_enter_time) ?? a._stateAt ?? 0,
          _slaMax: null,
        });
      }
    }
    return out;
  }, [calls, agentRows, agentsById, queueMax]);
  const scopedCallBase = useMemo(() => callBase.filter(r => inScope(scopeSet, r.queue)), [callBase, scopeSet]);

  // Time-dependent figures (wait seconds, breached) for the summaries — cheap arithmetic each second.
  const callRows = useMemo(() => scopedCallBase.map(r => {
    const wait = secsSince(r._waitAt, nowMs);
    return { ...r, _wait: wait ?? 0, sla: (r._slaMax != null && wait != null && wait > r._slaMax) ? 'breached' : null };
  }), [scopedCallBase, nowMs]);

  // Which calls are over target right now. The key only changes when a call crosses its target, so the
  // sorted call list (and its memoized rows) is not rebuilt every second.
  const breachedKey = callRows.filter(r => r.sla === 'breached').map(r => r.uuid).join('|');
  const breached = useMemo(() => new Set(breachedKey ? breachedKey.split('|') : []), [breachedKey]);

  // ── KPI counts (canonical: calls for waiting/SLA/longest; agents for states) ─
  const kpi = useMemo(() => {
    const k = { waiting: 0, ringing: 0, onCall: 0, available: 0, onBreak: 0, offline: 0, slaBreached: 0, longestWait: 0 };
    for (const a of scopedAgents) {
      if (a.operational_state === 'Ringing')  k.ringing++;
      else if (a.operational_state === 'On Call') k.onCall++;
      else if (a.operational_state === 'Idle')  k.available++;
      else if (a.operational_state === 'On Break') k.onBreak++;
      else if (a.operational_state === 'Offline') k.offline++;
    }
    for (const r of callRows) {
      if (r.state === 'Waiting') {
        k.waiting++;
        if (r._wait > k.longestWait) k.longestWait = r._wait;
        if (r.sla === 'breached') k.slaBreached++;
      }
    }
    return k;
  }, [scopedAgents, callRows]);

  const waitingExists = kpi.waiting > 0;

  // Ringing agents with their ring time (the only agents whose duration feeds an alert).
  const ringingTimed = useMemo(() => scopedAgents
    .filter(a => a.operational_state === 'Ringing')
    .map(a => ({ ...a, _stateDur: secsSince(a._stateAt, nowMs) })), [scopedAgents, nowMs]);

  const queueRows = useMemo(() => buildQueueRows(scopedStats, callRows, scopedAgents), [scopedStats, callRows, scopedAgents]);
  const alerts = useMemo(() => buildAlerts({ health, pqFailed, queueRows, agentRows: ringingTimed }), [health, pqFailed, queueRows, ringingTimed]);
  const stateCounts = useMemo(() => agentStateCounts(scopedAgents), [scopedAgents]);
  const activeCalls = useMemo(() => calls.filter(c => c.agent_id && c.disposition === 'answered' && inScope(scopeSet, qn(c.queue_name))).length, [calls, scopeSet]);
  const PICK = { Idle: 'Available', 'On Call': 'On Call', Ringing: 'Ringing', 'On Break': 'Break', Offline: 'Offline', Other: 'All' };

  // Pre-queue rows (oldest first — longest in the IVR at the top).
  const prequeueRows = useMemo(
    () => Object.values(prequeue).sort((a, b) => new Date(a.firstSeen) - new Date(b.firstSeen)),
    [prequeue],
  );

  // ── Filtered / sorted CALL view (rebuilt on data, filter or breach changes — not every second) ──
  const callView = useMemo(() => {
    const term = search.trim().toLowerCase();
    const allowed = CALL_STATES_FOR[quick] || CALL_STATES_FOR.All;
    let list = scopedCallBase.filter(r => {
      if (!allowed.includes(r.state)) return false;
      if (quick === 'Attention' && !(r.state === 'Waiting' || r.state === 'Ringing')) return false;
      if (queue !== 'All' && r.queue !== queue) return false;
      if (term) {
        const hay = `${r.caller_name || ''} ${r.ani || ''} ${r.agent_name || ''} ${r.agent_ext || ''} ${r.queue || ''}`.toLowerCase();
        if (!hay.includes(term)) return false;
      }
      return true;
    });
    const stateRank = { Waiting: 0, Ringing: 1, Connected: 2 };
    const br = (r) => (breached.has(r.uuid) ? 1 : 0);
    list = [...list].sort((a, b) => {
      switch (callSort) {
        case 'newest':  return b._enter - a._enter;
        case 'sla':     return br(b) - br(a) || oldestFirst(a._waitAt, b._waitAt);
        case 'queue':   return (a.queue || '').localeCompare(b.queue || '');
        case 'agent':   return (a.agent_name || '').localeCompare(b.agent_name || '');
        case 'wait':    return oldestFirst(a._waitAt, b._waitAt);
        case 'attention':
        default:        // breached → waiting(longest) → ringing → connected
          return br(b) - br(a)
              || (stateRank[a.state] - stateRank[b.state])
              || oldestFirst(a._waitAt, b._waitAt);
      }
    });
    return list;
  }, [scopedCallBase, search, queue, quick, callSort, breached]);

  // ── Filtered / sorted AGENT view (not rebuilt every second) ───────────────────
  const agentView = useMemo(() => {
    const term = search.trim().toLowerCase();
    const inQueue = (r) => queue === 'All' || (r.queues || []).some(q => (q.display_name || q.queue) === queue || qn(q.queue) === queue);
    const matches = (r) => !term || `${r.full_name || ''} ${r.avaya_extension || ''} ${r.agent_id || ''}`.toLowerCase().includes(term);
    // Attention = agents ringing, plus idle agents while callers are waiting (staffing).
    const inState = quick === 'Attention'
      ? (r) => r.operational_state === 'Ringing' || (r.operational_state === 'Idle' && waitingExists)
      : (r) => (AGENT_STATES_FOR[quick] || AGENT_STATES_FOR.All).includes(r.operational_state);
    const list = scopedAgents.filter(r => inState(r) && inQueue(r) && matches(r));
    return list.sort((a, b) => {
      switch (agentSort) {
        case 'agent':    return (a.full_name || '').localeCompare(b.full_name || '');
        case 'ext':      return String(a.avaya_extension || '').localeCompare(String(b.avaya_extension || ''), undefined, { numeric: true });
        case 'duration': return oldestFirst(a._stateAt, b._stateAt);   // longest in state first
        case 'calldur':  return oldestFirst(a._callAt, b._callAt);     // longest call first
        case 'state':
        default:         return (AGENT_STATE_ORDER[a.operational_state] ?? 9) - (AGENT_STATE_ORDER[b.operational_state] ?? 9)
                             || (a.full_name || '').localeCompare(b.full_name || '');
      }
    });
  }, [scopedAgents, search, queue, quick, agentSort, waitingExists]);

  // Queue options from both sources.
  const queueOptions = useMemo(() => {
    const set = new Set();
    for (const a of scopedAgents) for (const q of (a.queues || [])) if (inScope(scopeSet, qn(q.queue))) set.add(q.display_name || q.queue);
    for (const r of scopedCallBase) if (r.queue) set.add(r.queue);
    return ['All', ...Array.from(set).sort()];
  }, [scopedAgents, scopedCallBase, scopeSet]);

  // BUG-007: supervisors can end a call stuck in FreeSWITCH (audited server-side).
  const canHangup = user?.role === 'admin' || user?.role === 'supervisor';
  const forceHangup = useCallback(async (agent, cc) => {
    const who = cc.caller_name ? `${cc.caller_name} (${cc.ani || '—'})` : (cc.ani || 'this call');
    if (!window.confirm(`End ${who} for ${agent.full_name || agent.agent_id} now?

Use this only when the call is stuck. Everyone on the call is disconnected.`)) return;
    try { await Calls.forceHangup(cc.call_uuid); }
    catch (err) { setError(`Force hang-up failed: ${err.response?.data?.error || err.message}`); }
    finally { scheduleRefresh(); }
  }, [scheduleRefresh]);

  // M3: supervisor monitoring (listen / whisper / barge). Same roles as force hang-up.
  const canMonitor = canHangup;
  const [monitor, setMonitor] = useState(null);       // { callUuid, agentId, extension, mode }
  const [monitorBusy, setMonitorBusy] = useState(false);
  const refreshMonitor = useCallback(() => Calls.monitorCurrent()
    .then(d => setMonitor(d?.session ?? null))
    .catch(err => console.warn('[monitor] could not read the current monitoring session:', err.message)), []);
  useEffect(() => { if (canMonitor) refreshMonitor(); }, [canMonitor, refreshMonitor]);
  // While the monitored call is not on any agent (ended, or the floor list has not loaded yet),
  // re-ask the server on every floor refresh: the supervisor's phone leg may be gone.
  const monitoredCallGone = !!monitor && !agents.some(a => a.current_call?.call_uuid === monitor.callUuid);
  useEffect(() => {
    if (monitoredCallGone) refreshMonitor();
  }, [monitoredCallGone, agents, refreshMonitor]);
  const monitorAction = useCallback(async (label, fn) => {
    setMonitorBusy(true);
    try { return await fn(); }
    catch (err) { setError(`${label}: ${err.response?.data?.error || err.message}`); return undefined; }
    finally { setMonitorBusy(false); }
  }, []);
  const startListen = useCallback((agent, cc) => monitorAction('Could not start listening', async () => {
    const d = await Calls.monitorStart(cc.call_uuid);
    setMonitor(d.session);
  }), [monitorAction]);
  const changeMonitorMode = useCallback((mode) => monitorAction('Could not switch mode', async () => {
    const d = await Calls.monitorMode(monitor.callUuid, mode);
    setMonitor(d.session);
  }), [monitorAction, monitor]);
  const stopListen = useCallback(() => monitorAction('Could not stop listening', async () => {
    try { await Calls.monitorStop(monitor.callUuid); }
    catch (err) { if (err.response?.status !== 404) throw err; }
    setMonitor(null);
  }), [monitorAction, monitor]);
  const monitorAgentName = monitor
    ? (agents.find(a => a.agent_id === monitor.agentId)?.full_name || monitor.agentId) : '';

  const setStatus = useCallback(async (agentId, status) => {
    try { await AgentsApi.setStatus(agentId, status); }
    catch (err) { setError(`Status change failed: ${err.message}`); }
    finally { scheduleRefresh(); }
  }, [scheduleRefresh]);

  // ── Loading (never show misleading zeros before first load) ──────────────────
  // Skeleton mirrors the real layout so nothing jumps when data arrives.
  if (loading) {
    return (
      <div className="space-y-4" aria-busy="true">
        <div className="skeleton h-9 rounded-md" />
        <div className="skeleton h-8 rounded-md" />
        <div className="skeleton h-16 rounded-md" />
        <div className="skeleton h-40 rounded-md" />
        <div className="skeleton h-11 rounded-md" />
        <div className="skeleton h-11 rounded-md" />
        <div className="skeleton h-56 rounded-md" />
        <div className="skeleton h-56 rounded-md" />
      </div>
    );
  }

  return (
    <div className="space-y-4">

      {/* Status line — is the data live, is anything critical (LO-2) */}
      <StatusLine health={health} lastOk={lastOk} alerts={alerts} onShowAlerts={showAlerts} />

      {/* Queue scope — every figure and list below follows it (LO-2) */}
      <ScopeBar queues={queueList} scope={scope} onScope={setScope}
        sets={prefs.sets} onSaveSet={saveSet} onDeleteSet={deleteSet}
        agentsInScope={scopedAgents.length} callsInScope={scopedCallBase.length} />

      {/* KPI header — the numbers a supervisor reads first, for the queues in scope */}
      <KpiHeader k={kpi} sl={overallServiceLevel(scopedStats)} avgWait={overallAvgWait(scopedStats)}
        abandoned={sumToday(scopedStats, 'abandoned_today')} offered={sumToday(scopedStats, 'offered_today')}
        activeCalls={activeCalls} scoped={!!scopeSet}
        asOf={health !== 'connected' && lastOk ? fmtDur(Math.max(0, Math.floor((Date.now() - lastOk) / 1000))) : null} />

      {/* Queues + alerts */}
      <div className="grid gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(18rem,1fr)]">
        <QueuePerformance rows={queueRows} selected={queue} onSelect={setQueue} hours={hoursByQueue} />
        <div ref={alertsRef} tabIndex={-1} className="focus:outline-none"><AlertsPanel alerts={alerts} /></div>
      </div>

      {/* Trend + agent overview */}
      <div className="grid gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(18rem,1fr)]">
        <CallsByHour data={trend} failed={trendFailed} scoped={!!scopeSet} />
        <AgentOverview counts={stateCounts} onPick={(st) => setQuick(PICK[st] || 'All')} />
      </div>

      {/* IVR & Pre-Queue Monitor — callers observed before queue entry */}
      <PreQueuePanel rows={prequeueRows} open={pqOpen} scoped={!!scopeSet}
        onToggle={() => setPqOpen(o => !o)} loadFailed={pqFailed} health={health} />

      {/* Toolbar: feed health · quick filters · search · queue (one compact row) */}
      <div className="card px-3 py-2 flex flex-wrap items-center gap-x-3 gap-y-2">
        <div role="group" aria-label="Quick filter" className="flex flex-wrap items-center gap-0.5">
          {QUICK.map(f => (
            <button key={f} type="button" onClick={() => setQuick(f)} aria-pressed={quick === f} className="chip">
              {f}
            </button>
          ))}
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint pointer-events-none" aria-hidden="true" />
            <input value={search} onChange={e => setSearch(e.target.value)}
              type="search" aria-label="Search calls and agents"
              placeholder="Search caller, agent or ext"
              className="input-sm pl-8 w-60 max-w-full" />
          </div>
          <select value={queue} onChange={e => setQueue(e.target.value)} aria-label="Filter by queue"
            className="input-sm pr-7 max-w-[200px]">
            {queueOptions.map(q => <option key={q} value={q}>{q === 'All' ? 'All queues' : q}</option>)}
          </select>
        </div>
        {error && (
          <p role="alert" className="basis-full inline-flex items-center gap-1.5 text-xs text-status-error">
            <RefreshCw size={13} aria-hidden="true" /> {error}
          </p>
        )}
      </div>

      {/* Calls */}
      <CallsTable rows={callView} breached={breached} allEmpty={scopedCallBase.length === 0}
        sort={callSort} onSort={setCallSort} />

      {/* Monitoring bar (M3) */}
      {canMonitor && (
        <MonitorBar session={monitor} agentName={monitorAgentName} busy={monitorBusy}
          onMode={changeMonitorMode} onStop={stopListen} />
      )}

      {/* Agents */}
      <AgentsTable rows={agentView} allEmpty={scopedAgents.length === 0}
        canChangeState={canChangeState} onSetStatus={setStatus}
        canHangup={canHangup} onHangup={forceHangup}
        canMonitor={canMonitor} onListen={startListen}
        monitorCallUuid={monitor?.callUuid} monitorBusy={monitorBusy}
        sort={agentSort} onSort={setAgentSort} />

    </div>
  );
}
