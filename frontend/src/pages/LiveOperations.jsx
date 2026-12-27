import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Headphones, AlertTriangle, RefreshCw, X,
  ChevronDown, ChevronRight, ListTree, CheckCircle2,
} from 'lucide-react';
import { Calls, Stats, Schedules, Agents as AgentsApi } from '../api/client.js';
import { useSocketEvent } from '../api/socket.js';
import { useAuth } from '../hooks/useAuth.js';
import Panel, { LiveIndicator } from '../components/Panel.jsx';
import EmptyState from '../components/EmptyState.jsx';
import ConfirmDialog, { agentStateConfirm } from '../components/ConfirmDialog.jsx';
import StatusBadge from '../components/StatusBadge.jsx';
import PhoneStatus from '../components/PhoneStatus.jsx';
import MonitorBar from './liveops/MonitorBar.jsx';
import { applyPhoneEvent } from '../lib/phoneStatus.js';
import { QueuePerformance, AlertsPanel, CallsByHour, AgentOverview } from './liveops/Panels.jsx';
import { buildQueueRows, buildAlerts, agentStateCounts, overallServiceLevel, overallAvgWait, sumToday, inScope, agentInScope,
  withClosedHealth, sortQueues, QUEUE_SORTS, agentInQueue } from './liveops/model.js';
import { WorkspaceTabs, TabPanel, TabToolbar, Chips, ToggleChip } from './liveops/Workspace.jsx';
import KpiHeader, { KpiSummary, ChooseFigures } from './liveops/KpiHeader.jsx';
import StatusLine from './liveops/StatusLine.jsx';
import ScopeBar from './liveops/ScopeBar.jsx';
import { useWorkspacePrefs, VIEW_DEFAULTS, AGENT_COLUMNS, sameScreen } from './liveops/useWorkspacePrefs.js';
import ViewsMenu from './liveops/ViewsMenu.jsx';
import { useVirtualRows } from './liveops/useVirtualRows.js';
import { useFillHeight } from './liveops/useFillHeight.js';
import { Drawer, QueueDetail, AgentDetail, CallDetail } from './liveops/Drawer.jsx';
import { fmtDur, qn, secsSince, timeOf } from './liveops/format.js';
import { useNow, setClockSkew } from './liveops/clock.js';
import Elapsed from './liveops/Elapsed.jsx';
import { pollGate } from '../lib/authHealth.js'; // FS-CC 0d: slow down while the server cannot check sign-ins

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

// Agent floor state chips (the 5 states the backend derives; LO-3).
const AGENT_CHIPS = [['Idle', 'Available'], ['On Call', 'On call'], ['Ringing', 'Ringing'], ['On Break', 'On break'], ['Offline', 'Offline']];
const LIVE_SORTS = [['talk', 'Longest talking'], ['newest', 'Newest'], ['queue', 'Queue'], ['agent', 'Agent']];
const callText = (r) => `${r.caller_name || ''} ${r.ani || ''} ${r.agent_name || ''} ${r.agent_ext || ''} ${r.queue || ''}`.toLowerCase();

// ── Ordering by timestamp (LO-1) ─────────────────────────────────────────────
// Rows keep timestamps, not durations, so they do not change every second. "Longest first" = oldest
// timestamp first; a missing timestamp sorts last (as a missing duration did before).
const LAST = Number.MAX_SAFE_INTEGER;
const oldestFirst = (ta, tb) => (ta ?? LAST) - (tb ?? LAST);

// ── Shared presentational helpers ────────────────────────────────────────────
// A click on a row opens its details (LO-4), unless it landed on a control inside the row.
const rowOpen = (open, id) => (e) => { if (!e.target.closest('button,select,input,a,label,summary')) open(id); };
const nameBtn = 'text-left hover:underline rounded-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50';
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
const CallRow = memo(function CallRow({ r, breached, onOpen }) {
  return (
    <tr onClick={onOpen ? rowOpen(onOpen, r.uuid) : undefined} className={`tr-row ${onOpen ? 'cursor-pointer' : ''} ${breached ? 'bg-status-error/[0.05] shadow-[inset_3px_0_0_rgb(var(--status-error))]' : ''}`}>
      <td className="td w-[120px]"><StatusBadge status={r.state} /></td>
      <td className="td">
        {onOpen ? (
          <button type="button" onClick={() => onOpen(r.uuid)} className={nameBtn} aria-label={`Details of the call from ${r.caller_name || r.ani || 'unknown caller'}`}>
            <Caller name={r.caller_name} number={r.caller_name ? (r.ani || '—') : (r.ani || 'Unknown')} />
          </button>
        ) : <Caller name={r.caller_name} number={r.caller_name ? (r.ani || '—') : (r.ani || 'Unknown')} />}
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

function CallsTable({ rows, breached, allEmpty, sort, onSort, onOpen, title = 'Calls waiting & ringing', sorts = CALL_SORTS,
  emptyTitle = 'No callers waiting',
  emptyBody = 'callers waiting in a queue or ringing an agent appear here; calls in progress are in Live calls' }) {
  return (
    <Panel title={title} count={rows.length} noPad fill
      action={<SortControl value={sort} onChange={onSort} options={sorts} label="Sort calls" />}>
      {rows.length === 0 ? (
        /* Compact empty state — collapses to one row so the agent floor rises
           immediately when the floor is quiet. */
        <EmptyState compact tone={allEmpty ? 'ok' : 'neutral'}
          title={allEmpty ? emptyTitle : 'No calls match the current filters'}
          body={allEmpty ? emptyBody : 'adjust the filters or search'} />
      ) : (
        <div className="overflow-auto tall:flex-1 tall:min-h-0">
          <table className="data-table" style={{ minWidth: 720 }}>
            <thead className="sticky top-0 z-10">
              <tr>
                {['State', 'Caller', 'Queue', 'Agent', 'Duration', 'SLA'].map(h => (
                  <th key={h} scope="col" className="th">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(r => <CallRow key={r.uuid} r={r} breached={breached.has(r.uuid)} onOpen={onOpen} />)}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

// ── Agent Floor Status (LO-4: one row per agent, density, columns, virtual rows) ──
const AGENT_SORTS = [
  ['state', 'State'], ['duration', 'Longest state duration'], ['break', 'Longest on break'], ['idle', 'Longest idle'],
  ['agent', 'Agent'], ['ext', 'Extension'], ['calldur', 'Current call duration'],
];
const DENSITIES = [['comfortable', 'Comfortable'], ['standard', 'Standard'], ['compact', 'Compact']];
const ROW_H = { comfortable: 56, standard: 44, compact: 34 };

// One agent row. Memoized: a clock tick re-renders only its <Elapsed> cells, never the row.
// Fixed height per density (needed for virtual rows): nothing wraps; long text is cut with a tooltip.
const AgentRow = memo(function AgentRow({ r, index, density, hidden, canChangeState, onSetStatus,
  canMonitor, onListen, monitorCallUuid, monitorBusy, onOpen }) {
  const cc = r.current_call;
  const queues = (r.queues || []).map(q => q.display_name || qn(q.queue));
  const two = density !== 'compact';
  const show = (c) => !hidden.includes(c);
  const name = r.full_name || r.agent_id;
  const ext = r.avaya_extension ? `Ext ${r.avaya_extension}` : 'No ext';
  const caller = cc ? (cc.caller_name ? `${cc.caller_name} (${cc.ani || '—'})` : (cc.ani || 'unknown')) : null;
  const listen = canMonitor && cc?.call_uuid;
  return (
    <tr className="tr-row cursor-pointer" style={{ height: ROW_H[density] }} aria-rowindex={index + 2}
      onClick={rowOpen(onOpen, r.agent_id)} data-agent-row="">
      <td className="td py-0"><div className="max-w-[16rem]">
        <button type="button" onClick={() => onOpen(r.agent_id)} className={`${nameBtn} block max-w-full truncate font-medium`}
          title={name} aria-label={`Details of ${name}`}>
          {name}{!two && <span className="font-normal text-xs text-ink-faint tabular-nums"> · {ext}</span>}
        </button>
        {two && (
          <div className="text-xs text-ink-faint tabular-nums truncate">
            {ext}
            {r._loginAt != null && r.operational_state !== 'Offline' && <> · logged in <Elapsed since={r._loginAt} /></>}
          </div>
        )}
      </div></td>
      {show('state') && (
        <td className="td py-0 whitespace-nowrap">
          <span className={two ? 'flex flex-col items-start gap-0.5' : 'inline-flex items-center gap-2'}>
            <StatusBadge status={r.operational_state}
              label={r.operational_state === 'On Break' && r.break_name ? `On Break · ${r.break_name}` : undefined} />
            <PhoneStatus status={r.phone_status} />
          </span>
        </td>
      )}
      {show('instate') && <td className="td py-0 tabular-nums whitespace-nowrap"><Elapsed since={r._stateAt} /></td>}
      {show('queues') && (
        <td className="td py-0 whitespace-nowrap" title={queues.length > 2 ? queues.join(', ') : undefined}>
          {queues.length ? (
            <span className="inline-flex items-center gap-1">
              {queues.slice(0, 2).map(n => (
                <span key={n} className="rounded bg-surface-2 px-1.5 py-0.5 text-xs text-ink-dim truncate max-w-[7rem]">{n}</span>))}
              {queues.length > 2 && <span className="text-xs text-ink-faint">+{queues.length - 2}</span>}
            </span>
          ) : DASH}
        </td>
      )}
      {show('call') && (
        <td className="td py-0">
          {cc ? (
            <div className="leading-tight min-w-0 max-w-[16rem]">
              <div className="tabular-nums truncate" title={caller}>{caller}</div>
              {two && cc.queue_name && <div className="text-xs text-ink-faint truncate">→ {qn(cc.queue_name)}</div>}
            </div>
          ) : DASH}
        </td>
      )}
      {show('calltime') && (
        <td className="td py-0 tabular-nums whitespace-nowrap">{r._callAt != null ? <Elapsed since={r._callAt} /> : DASH}</td>
      )}
      {(canChangeState || canMonitor) && (
        <td className="td py-0 whitespace-nowrap">
          <span className="inline-flex items-center gap-3">
            {listen && (monitorCallUuid === cc.call_uuid ? (
              <span className="text-xs font-medium text-brand">Monitoring…</span>
            ) : (
              <button type="button" onClick={() => onListen(r, cc)} disabled={!!monitorCallUuid || monitorBusy}
                className="rounded-sm text-xs font-medium text-brand hover:underline disabled:opacity-40 disabled:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/50"
                title={monitorCallUuid ? 'Stop the call you are monitoring first' : 'Ring your phone and listen to this call'}
                aria-label={`Listen to the call of ${name}`}>Listen</button>
            ))}
            {canChangeState && (
              <select value="" onChange={e => { if (e.target.value) onSetStatus(r.agent_id, e.target.value); }}
                aria-label={`Set state for ${name}`} className="input-sm h-7 text-xs">
                <option value="">Set…</option>
                <option value="Available">Available</option>
                <option value="On Break">On Break</option>
                <option value="Logged Out">Logged Out</option>
              </select>
            )}
          </span>
        </td>
      )}
    </tr>
  );
});

// Column picker: a small menu of checkboxes (Agent and Actions always shown).
function ColumnPicker({ hidden, onChange }) {
  return (
    <details className="relative">
      <summary className="input-sm inline-flex items-center gap-1 cursor-pointer list-none text-xs select-none">
        Columns{hidden.length > 0 && <span className="text-ink-faint">({AGENT_COLUMNS.length - hidden.length}/{AGENT_COLUMNS.length})</span>}
      </summary>
      <div className="card absolute right-0 top-full mt-1 z-30 w-48 p-2 space-y-1 shadow-lg" role="group" aria-label="Agent floor columns">
        {AGENT_COLUMNS.map(([id, label]) => (
          <label key={id} className="flex items-center gap-2 px-1 py-0.5 rounded text-sm hover:bg-surface-2 cursor-pointer">
            <input type="checkbox" checked={!hidden.includes(id)}
              onChange={() => onChange(hidden.includes(id) ? hidden.filter(c => c !== id) : [...hidden, id])} />
            {label}
          </label>
        ))}
      </div>
    </details>
  );
}

function AgentsTable({ rows, allEmpty, canChangeState, onSetStatus, sort, onSort, canMonitor, onListen,
  monitorCallUuid, monitorBusy, density, onDensity, hidden, onHidden, onOpen }) {
  const boxRef = useRef(null);
  const v = useVirtualRows({ count: rows.length, rowHeight: ROW_H[density], boxRef });
  const cols = [['agent', 'Agent'], ...AGENT_COLUMNS.filter(([id]) => !hidden.includes(id)),
    ...(canChangeState || canMonitor ? [['actions', 'Action']] : [])];
  return (
    <Panel title="Agent Floor Status" count={rows.length} noPad fill
      action={<>
        <label className="flex items-center gap-1.5 text-xs text-ink-dim">
          <span className="hidden sm:inline">Rows</span>
          <select value={density} onChange={e => onDensity(e.target.value)} aria-label="Row density" className="input-sm pr-7 text-xs">
            {DENSITIES.map(([d, l]) => <option key={d} value={d}>{l}</option>)}
          </select>
        </label>
        <ColumnPicker hidden={hidden} onChange={onHidden} />
        <SortControl value={sort} onChange={onSort} options={AGENT_SORTS} label="Sort agents" />
      </>}>
      {rows.length === 0 ? (
        <EmptyState icon={Headphones}
          title={allEmpty ? 'No agents configured' : 'No agents match the current filters'}
          body={allEmpty ? 'Agent states will appear here in real time.' : 'Adjust the filters or search to see agents.'} />
      ) : (
        <div ref={boxRef} className={`overflow-auto ${v.on ? 'max-h-[64vh]' : ''} tall:max-h-none tall:flex-1 tall:min-h-0`}>
          <table className="data-table" style={{ minWidth: 760 }} aria-rowcount={rows.length + 1}>
            <thead className="sticky top-0 z-10">
              <tr aria-rowindex={1}>
                {cols.map(([id, h]) => <th key={id} scope="col" className="th">{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {v.padTop > 0 && <tr aria-hidden="true" style={{ height: v.padTop }}><td colSpan={cols.length} /></tr>}
              {rows.slice(v.start, v.end).map((r, i) => (
                <AgentRow key={r.agent_id} r={r} index={v.start + i} density={density} hidden={hidden}
                  canChangeState={canChangeState} onSetStatus={onSetStatus} canMonitor={canMonitor} onListen={onListen}
                  monitorCallUuid={monitorCallUuid} monitorBusy={monitorBusy} onOpen={onOpen} />
              ))}
              {v.padBottom > 0 && <tr aria-hidden="true" style={{ height: v.padBottom }}><td colSpan={cols.length} /></tr>}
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
  // An error from a supervisor action (hang-up, set state, listen…). Unlike a load error it is not
  // cleared by the next refresh: it stays until dismissed or the next action starts.
  const [actionError, setActionError] = useState(null);
  // ONE shared 1 s clock (liveops/clock.js), already corrected by the server skew. Table rows do not
  // depend on it: they hold timestamps and tick through <Elapsed> cells.
  const nowMs = useNow();
  const [lastOk, setLastOk] = useState(0);
  const trendAtRef = useRef(0);

  // Workspace view (LO-3): open tab + each tab's chips and sort (saved), search text per tab (not saved).
  // State lives here, so data refreshes and tab switches never reset it.
  const [searches, setSearches] = useState({ queues: '', waiting: '', live: '', agents: '' });
  const setSearch = useCallback((tab, v) => setSearches(p => ({ ...p, [tab]: v })), []);
  const [queueTicks, setQueueTicks] = useState(() => new Set());
  // Agent floor narrowed to one queue from a queue drawer ("See its agents"); not saved.
  const [agentQueue, setAgentQueue] = useState(null);

  // Detail drawer (LO-4): { kind: 'queue' | 'agent' | 'call', id }. Focus returns to what opened it.
  const [drawer, setDrawer] = useState(null);
  const openerRef = useRef(null);
  const openDrawer = useCallback((kind, id) => {
    if (!openerRef.current || !document.querySelector('[data-testid="detail-drawer"]')?.contains(document.activeElement)) {
      openerRef.current = document.activeElement;
    }
    setDrawer({ kind, id });
  }, []);
  const openQueue = useCallback((name) => openDrawer('queue', name), [openDrawer]);
  const openAgent = useCallback((id) => openDrawer('agent', id), [openDrawer]);
  const openCall = useCallback((uuid) => openDrawer('call', uuid), [openDrawer]);
  const closeDrawer = useCallback(() => {
    setDrawer(null);
    const el = openerRef.current; openerRef.current = null;
    if (el && document.contains(el)) el.focus();
  }, []);

  // Queue scope + saved queue sets (LO-2), kept in this browser per user.
  const [prefs, updatePrefs] = useWorkspacePrefs(user?.id);
  const view = prefs.view;
  const setTab = useCallback((tab) => updatePrefs(p => ({ view: { ...p.view, tab } })), [updatePrefs]);
  const setFilter = useCallback((tab, patch) => updatePrefs(p => ({ view: { ...p.view, [tab]: { ...p.view[tab], ...patch } } })), [updatePrefs]);
  // Switching tab from a button inside the old tab: move keyboard focus to the new tab (the button disappears).
  const [focusTab, setFocusTab] = useState(null);
  const goTab = useCallback((tab) => { setTab(tab); setFocusTab({ tab }); }, [setTab]);
  useEffect(() => { if (focusTab) document.getElementById(`lo-tab-${focusTab.tab}`)?.focus(); }, [focusTab]);
  // Reset clears filters and sort only; row density and chosen columns are display settings and stay.
  const resetTab = useCallback((tab) => {
    const { density, hidden, ...filters } = VIEW_DEFAULTS[tab]; // eslint-disable-line no-unused-vars
    setFilter(tab, filters); setSearch(tab, '');
  }, [setFilter, setSearch]);
  // "+N more critical" → Overview, then focus the Alerts panel once it is on screen.
  const alertsRef = useRef(null);
  const [focusAlerts, setFocusAlerts] = useState(0);
  const showAlerts = useCallback(() => { setTab('overview'); setFocusAlerts(n => n + 1); }, [setTab]);
  useEffect(() => {
    const el = alertsRef.current;
    if (!focusAlerts || !el) return;
    el.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    el.focus({ preventScroll: true });
  }, [focusAlerts]);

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
  useEffect(() => { const p = setInterval(pollGate(load), 6000); return () => clearInterval(p); }, [load]);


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
  const setScope = useCallback((next) => { updatePrefs({ scope: next }); setQueueTicks(new Set()); }, [updatePrefs]);

  // Saved views (LO-5): the whole screen under a name. Queues that no longer exist stay in the view but are
  // not shown (the scope memo above drops them), so the label keeps the view name.
  const currentView = useMemo(() => prefs.views.find(v => sameScreen(v, prefs))?.name || null, [prefs]);
  const applyView = useCallback((name) => {
    const v = prefs.views.find(x => x.name === name);
    if (!v) return;
    updatePrefs({ scope: v.scope, view: v.view });
    setQueueTicks(new Set()); setAgentQueue(null);
  }, [prefs.views, updatePrefs]);
  const saveView = useCallback((name) => updatePrefs(p => ({
    views: [...p.views.filter(v => v.name !== name), { name, scope: p.scope, view: p.view }],
  })), [updatePrefs]);
  const deleteView = useCallback((name) => updatePrefs(p => ({
    views: p.views.filter(v => v.name !== name), landing: p.landing === name ? null : p.landing,
  })), [updatePrefs]);
  const setLanding = useCallback((name) => updatePrefs({ landing: name }), [updatePrefs]);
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
        uuid: c.call_uuid, state, ani: c.ani, caller_name: c.caller_name || null, queue: queueName, agent_id: c.agent_id || null,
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
          uuid: cc.call_uuid, state: 'Ringing', ani: cc.ani, caller_name: cc.caller_name || null, queue: qn(cc.queue_name), agent_id: a.agent_id,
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

  // Ringing agents with their ring time (the only agents whose duration feeds an alert).
  const ringingTimed = useMemo(() => scopedAgents
    .filter(a => a.operational_state === 'Ringing')
    .map(a => ({ ...a, _stateDur: secsSince(a._stateAt, nowMs) })), [scopedAgents, nowMs]);

  const queueRows = useMemo(() => withClosedHealth(buildQueueRows(scopedStats, callRows, scopedAgents), hoursByQueue), [scopedStats, callRows, scopedAgents, hoursByQueue]);
  const alerts = useMemo(() => buildAlerts({ health, pqFailed, queueRows, agentRows: ringingTimed }), [health, pqFailed, queueRows, ringingTimed]);
  const stateCounts = useMemo(() => agentStateCounts(scopedAgents), [scopedAgents]);
  const activeCalls = useMemo(() => calls.filter(c => c.agent_id && c.disposition === 'answered' && inScope(scopeSet, qn(c.queue_name))).length, [calls, scopeSet]);

  // Pre-queue rows (oldest first — longest in the IVR at the top).
  const prequeueRows = useMemo(
    () => Object.values(prequeue).sort((a, b) => new Date(a.firstSeen) - new Date(b.firstSeen)),
    [prequeue],
  );

  // ── Waiting & ringing tab (rebuilt on data, filter or breach changes — not every second) ──
  const waitBase = useMemo(() => scopedCallBase.filter(r => r.state === 'Waiting' || r.state === 'Ringing'), [scopedCallBase]);
  const waitView = useMemo(() => {
    const f = view.waiting;
    const term = searches.waiting.trim().toLowerCase();
    const br = (r) => (breached.has(r.uuid) ? 1 : 0);
    const list = waitBase.filter(r => (f.state === 'all' || r.state === f.state)
      && (!f.over || br(r)) && (!term || callText(r).includes(term)));
    const stateRank = { Waiting: 0, Ringing: 1, Connected: 2 };
    return list.sort((a, b) => {
      switch (f.sort) {
        case 'newest':  return b._enter - a._enter;
        case 'sla':     return br(b) - br(a) || oldestFirst(a._waitAt, b._waitAt);
        case 'queue':   return (a.queue || '').localeCompare(b.queue || '');
        case 'agent':   return (a.agent_name || '').localeCompare(b.agent_name || '');
        case 'wait':    return oldestFirst(a._waitAt, b._waitAt);
        case 'attention':
        default:        // breached → waiting(longest) → ringing
          return br(b) - br(a)
              || (stateRank[a.state] - stateRank[b.state])
              || oldestFirst(a._waitAt, b._waitAt);
      }
    });
  }, [waitBase, view.waiting, searches.waiting, breached]);

  // ── Live calls tab: calls in progress ──
  const liveBase = useMemo(() => scopedCallBase.filter(r => r.state === 'Connected'), [scopedCallBase]);
  const liveView = useMemo(() => {
    const term = searches.live.trim().toLowerCase();
    const list = liveBase.filter(r => !term || callText(r).includes(term));
    return list.sort((a, b) => {
      switch (view.live.sort) {
        case 'newest': return oldestFirst(b._durAt, a._durAt);
        case 'queue':  return (a.queue || '').localeCompare(b.queue || '');
        case 'agent':  return (a.agent_name || '').localeCompare(b.agent_name || '');
        case 'talk':
        default:       return oldestFirst(a._durAt, b._durAt);   // longest talking first
      }
    });
  }, [liveBase, view.live.sort, searches.live]);

  // ── Agent floor tab (not rebuilt every second) ──
  const agentView = useMemo(() => {
    const f = view.agents;
    const inQ = (r) => !agentQueue || agentInQueue(r, agentQueue);
    const term = searches.agents.trim().toLowerCase();
    const matches = (r) => !term || `${r.full_name || ''} ${r.avaya_extension || ''} ${r.agent_id || ''}`.toLowerCase().includes(term);
    const list = scopedAgents.filter(r => (f.state === 'all' || r.operational_state === f.state) && inQ(r) && matches(r));
    const first = (st) => (a, b) => (b.operational_state === st) - (a.operational_state === st) || oldestFirst(a._stateAt, b._stateAt);
    return list.sort((a, b) => {
      switch (f.sort) {
        case 'agent':    return (a.full_name || '').localeCompare(b.full_name || '');
        case 'ext':      return String(a.avaya_extension || '').localeCompare(String(b.avaya_extension || ''), undefined, { numeric: true });
        case 'duration': return oldestFirst(a._stateAt, b._stateAt);   // longest in state first
        case 'calldur':  return oldestFirst(a._callAt, b._callAt);     // longest call first
        case 'break':    return first('On Break')(a, b);                // on break, longest first
        case 'idle':     return first('Idle')(a, b);                    // available, longest idle first
        case 'state':
        default:         return (AGENT_STATE_ORDER[a.operational_state] ?? 9) - (AGENT_STATE_ORDER[b.operational_state] ?? 9)
                             || (a.full_name || '').localeCompare(b.full_name || '');
      }
    });
  }, [scopedAgents, view.agents, searches.agents, agentQueue]);

  // ── Queues tab and the Overview's "needing attention" list ──
  const queueView = useMemo(() => {
    const term = searches.queues.trim().toLowerCase();
    const list = queueRows.filter(q => (view.queues.health === 'all' || q.health === view.queues.health)
      && (!term || `${q.display} ${q.name}`.toLowerCase().includes(term)));
    return sortQueues(list, view.queues.sort);
  }, [queueRows, view.queues, searches.queues]);
  const attentionQueues = useMemo(() => sortQueues(queueRows, 'attention').slice(0, 8), [queueRows]);
  const healthCounts = useMemo(() => { const c = {}; for (const q of queueRows) c[q.health] = (c[q.health] || 0) + 1; return c; }, [queueRows]);
  const healthCount = (h) => healthCounts[h] || 0;
  const criticalQueues = healthCount('critical');
  const toggleTick = useCallback((name) => setQueueTicks(prev => {
    const n = new Set(prev); if (n.has(name)) n.delete(name); else n.add(name); return n;
  }), []);
  const stateCounts2 = useMemo(() => { const c = {}; for (const a of scopedAgents) c[a.operational_state] = (c[a.operational_state] || 0) + 1; return c; }, [scopedAgents]);
  const stateCount = (st) => stateCounts2[st] || 0;

  const drawerLive = useMemo(() => {
    if (!drawer) return null;
    if (drawer.kind === 'queue') return queueRows.find(q => q.name === drawer.id) || null;
    if (drawer.kind === 'agent') return agentsById[drawer.id] || null;
    return callBase.find(c => c.uuid === drawer.id) || null;
  }, [drawer, queueRows, agentsById, callBase]);
  // Last live copy of the open item, kept per drawer key so a vanished item shows "ended", never another item.
  const drawerKey = drawer ? `${drawer.kind}:${drawer.id}` : null;
  const drawerLast = useRef(null);
  const [drawerGoneAt, setDrawerGoneAt] = useState(null);
  if (drawerLive) drawerLast.current = { key: drawerKey, item: drawerLive };
  const drawerItem = drawerLive || (drawerLast.current?.key === drawerKey ? drawerLast.current.item : null);
  useEffect(() => { setDrawerGoneAt(null); }, [drawerKey]);
  useEffect(() => {
    if (!drawer) return;
    if (drawerLive) { if (drawerGoneAt) setDrawerGoneAt(null); return; }
    if (drawer.kind === 'queue' || !drawerItem) { closeDrawer(); return; } // queue left the scope: nothing to show
    if (!drawerGoneAt) setDrawerGoneAt(Date.now());
  }, [drawer, drawerLive, drawerItem, drawerGoneAt, closeDrawer]);

  // BUG-007: supervisors can end a call stuck in FreeSWITCH (audited server-side).
  const canHangup = user?.role === 'admin' || user?.role === 'supervisor';
  const forceHangup = useCallback(async (agent, cc) => {
    const who = cc.caller_name ? `${cc.caller_name} (${cc.ani || '—'})` : (cc.ani || 'this call');
    if (!window.confirm(`End ${who} for ${agent.full_name || agent.agent_id} now?

Use this only when the call is stuck. Everyone on the call is disconnected.`)) return;
    setActionError(null);
    try { await Calls.forceHangup(cc.call_uuid); }
    catch (err) { setActionError(`Force hang-up failed: ${err.response?.data?.error || err.message}`); }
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
    setMonitorBusy(true); setActionError(null);
    try { return await fn(); }
    catch (err) { setActionError(`${label}: ${err.response?.data?.error || err.message}`); return undefined; }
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
    setActionError(null);
    try { await AgentsApi.setStatus(agentId, status); }
    catch (err) { setActionError(`Status change failed: ${err.response?.data?.error || err.message}`); }
    finally { scheduleRefresh(); }
  }, [scheduleRefresh]);
  // Choosing a state in a row or the drawer only asks; the change is sent after Confirm.
  const [pendingState, setPendingState] = useState(null); // { agentId, status, name }
  // Read through a ref so the callback (and the memoized rows) do not change on every refresh.
  const agentsByIdRef = useRef(agentsById);
  agentsByIdRef.current = agentsById;
  const askStatus = useCallback((agentId, status) => {
    const a = agentsByIdRef.current[agentId];
    setPendingState({ agentId, status, name: a?.full_name || agentId });
  }, []);

  // ── Key figures (LO-6a): one object for the KPI strip and the collapsed summary ──
  const figures = {
    k: kpi, sl: overallServiceLevel(scopedStats), avgWait: overallAvgWait(scopedStats),
    abandoned: sumToday(scopedStats, 'abandoned_today'), offered: sumToday(scopedStats, 'offered_today'),
    answered: sumToday(scopedStats, 'answered_today'), activeCalls,
  };
  const asOf = health !== 'connected' && lastOk ? fmtDur(Math.max(0, Math.floor((Date.now() - lastOk) / 1000))) : null;
  const setKpi = useCallback((patch) => updatePrefs(p => ({ kpi: { ...p.kpi, ...patch } })), [updatePrefs]);
  const openAlert = useCallback((t) => { if (t?.kind === 'queue') openQueue(t.id); else if (t?.kind === 'agent') openAgent(t.id); }, [openQueue, openAgent]);
  // One scroll area (LO-6a): on desktop-size windows the page is sized to the window.
  const pageRef = useRef(null);
  const fillHeight = useFillHeight(pageRef, !loading);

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

  const collapsed = prefs.kpi.collapsed;
  return (
    <div ref={pageRef} className="flex flex-col gap-3 min-h-0" style={fillHeight ? { height: fillHeight } : undefined}>

      {/* Command bar (LO-6a): feed status + alerts, queue scope (LO-2), saved views (LO-5), key figures on/off */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 shrink-0" data-testid="command-bar">
        <StatusLine health={health} lastOk={lastOk} alerts={alerts} onShowAlerts={showAlerts} onOpenAlert={openAlert} />
        <div className="min-w-0">
          <ScopeBar queues={queueList} scope={scope} onScope={setScope}
            sets={prefs.sets} onSaveSet={saveSet} onDeleteSet={deleteSet}
            agentsInScope={scopedAgents.length} callsInScope={scopedCallBase.length} showCount={!collapsed} />
        </div>
        {collapsed ? <KpiSummary f={figures} asOf={asOf} /> : <div className="flex-1" aria-hidden="true" />}
        {/* View + KPIs stay together on the right; they never split over two lines. */}
        <div className="flex items-center gap-3 shrink-0 ml-auto">
        <ViewsMenu views={prefs.views} current={currentView} landing={prefs.landing}
          onApply={applyView} onSave={saveView} onDelete={deleteView} onLanding={setLanding} />
        <div className="inline-flex shrink-0">
          <button type="button" onClick={() => setKpi({ collapsed: !collapsed })}
            aria-expanded={!collapsed} aria-controls={collapsed ? undefined : 'lo-kpis'} data-testid="kpi-toggle"
            title={collapsed ? 'Show KPIs' : 'Hide KPIs'}
            className={`input-sm relative focus:z-10 inline-flex items-center gap-1.5 font-medium hover:bg-surface-2 ${collapsed ? '' : 'rounded-r-none'}`}>
            KPIs <ChevronDown size={14} className={collapsed ? '' : 'rotate-180'} aria-hidden="true" />
          </button>
          {!collapsed && <ChooseFigures tiles={prefs.kpi.tiles} onChange={(tiles) => setKpi({ tiles })} />}
        </div>
        </div>
      </div>

      {/* KPI strip — Now (live) and Today, the figures this supervisor chose, for the queues in scope.
          Collapsed: the four figures that matter most move into the command bar. */}
      {!collapsed && <KpiHeader tiles={prefs.kpi.tiles} figures={figures} asOf={asOf} scoped={!!scopeSet} />}

      {error && (
        <p role="alert" className="inline-flex items-center gap-1.5 text-xs text-status-error">
          <RefreshCw size={13} aria-hidden="true" /> {error}
        </p>
      )}
      {actionError && (
        <div role="alert" data-testid="action-error" className="flex items-center gap-2 rounded-md border border-status-error/30 px-3 py-1.5 text-xs text-status-error">
          <AlertTriangle size={13} className="shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">{actionError}</span>
          <button type="button" onClick={() => setActionError(null)} aria-label="Dismiss this message"
            className="ml-auto h-6 w-6 shrink-0 inline-flex items-center justify-center rounded text-ink-dim hover:bg-surface-2 hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50">
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Monitoring bar (M3) — stays visible whichever tab is open */}
      {canMonitor && (
        <MonitorBar session={monitor} agentName={monitorAgentName} busy={monitorBusy}
          onMode={changeMonitorMode} onStop={stopListen} />
      )}

      {/* Workspace tabs (LO-3): each tab owns its search, chips and sort */}
      <WorkspaceTabs active={view.tab} onChange={setTab} tabs={[
        { id: 'overview', label: 'Overview' },
        { id: 'queues', label: 'Queues', count: queueView.length, alert: criticalQueues, alertLabel: 'critical', alertTitle: 'Queues in critical state' },
        { id: 'waiting', label: 'Waiting & ringing', count: waitView.length, alert: kpi.slaBreached, alertLabel: 'over', alertTitle: 'Callers waiting over target' },
        { id: 'live', label: 'Live calls', count: liveView.length },
        { id: 'ivr', label: 'IVR', count: prequeueRows.length },
        { id: 'agents', label: 'Agent floor', count: agentView.length },
      ]} />

      {view.tab === 'overview' && (
        <TabPanel id="overview" fill="scroll">
          <div className="grid gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(18rem,1fr)]">
            <QueuePerformance rows={attentionQueues} hours={hoursByQueue} onSelect={openQueue} title="Queues needing attention" count={criticalQueues ? `${criticalQueues} critical` : null}
              footer={queueRows.length > 0 && (
                <div className="flex items-center gap-3 px-4 py-2 border-t border-border text-xs text-ink-dim">
                  Showing {attentionQueues.length} of {queueRows.length} queues, most urgent first.
                  <button type="button" onClick={() => goTab('queues')} className="ml-auto font-medium text-primary hover:underline">
                    View all {queueRows.length} queues →
                  </button>
                </div>
              )} />
            <div ref={alertsRef} tabIndex={-1} className="focus:outline-none"><AlertsPanel alerts={alerts} /></div>
          </div>
          <div className="grid gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(18rem,1fr)]">
            <CallsByHour data={trend} failed={trendFailed} scoped={!!scopeSet} />
            <AgentOverview counts={stateCounts} onPick={(st) => {
              setFilter('agents', { state: st === 'Other' ? 'all' : st }); goTab('agents');
            }} />
          </div>
        </TabPanel>
      )}

      {view.tab === 'queues' && (
        <TabPanel id="queues" fill="list">
          <TabToolbar search={searches.queues} onSearch={(v) => setSearch('queues', v)} placeholder="Search queue name"
            shown={queueView.length} total={queueRows.length} onReset={() => resetTab('queues')}
            right={queueTicks.size > 0 ? (
              <>
                <button type="button" className="btn-primary h-8 px-3 text-xs"
                  onClick={() => { setScope([...queueTicks]); setQueueTicks(new Set()); }}>
                  Show only these {queueTicks.size} queue{queueTicks.size === 1 ? '' : 's'}
                </button>
                <button type="button" className="text-xs font-medium text-primary hover:underline" onClick={() => setQueueTicks(new Set())}>Clear ticks</button>
              </>
            ) : <span className="text-xs text-ink-faint">Tick queues to focus the whole screen on them</span>}>
            <Chips label="Queue health" value={view.queues.health} onChange={(v) => setFilter('queues', { health: v })} options={[
              ['all', 'All', queueRows.length], ['critical', 'Critical', healthCount('critical')], ['warning', 'Attention', healthCount('warning')],
              ['ok', 'Healthy', healthCount('ok')], ['idle', 'No agents', healthCount('idle')], ['closed', 'Closed', healthCount('closed')],
            ]} />
          </TabToolbar>
          <QueuePerformance fill rows={queueView} hours={hoursByQueue} onSelect={openQueue} checked={queueTicks} onCheck={toggleTick}
            title="Queues" emptyTitle={queueRows.length ? 'No queues match the current filters' : undefined}
            emptyBody={queueRows.length ? 'adjust the filters or search' : undefined}
            action={<SortControl value={view.queues.sort} onChange={(v) => setFilter('queues', { sort: v })} options={QUEUE_SORTS} label="Sort queues" />} />
        </TabPanel>
      )}

      {view.tab === 'waiting' && (
        <TabPanel id="waiting" fill="list">
          <TabToolbar search={searches.waiting} onSearch={(v) => setSearch('waiting', v)} placeholder="Search caller, queue or agent"
            shown={waitView.length} total={waitBase.length} onReset={() => resetTab('waiting')}>
            <Chips label="Call state" value={view.waiting.state} onChange={(v) => setFilter('waiting', { state: v })} options={[
              ['all', 'All', waitBase.length], ['Waiting', 'Waiting', waitBase.filter(r => r.state === 'Waiting').length],
              ['Ringing', 'Ringing', waitBase.filter(r => r.state === 'Ringing').length],
            ]} />
            <ToggleChip on={view.waiting.over} onChange={(v) => setFilter('waiting', { over: v })}>
              Over target only <span className="tabular-nums text-ink-faint">{kpi.slaBreached}</span>
            </ToggleChip>
          </TabToolbar>
          <CallsTable rows={waitView} breached={breached} allEmpty={waitBase.length === 0} onOpen={openCall}
            sort={view.waiting.sort} onSort={(v) => setFilter('waiting', { sort: v })} />
        </TabPanel>
      )}

      {view.tab === 'live' && (
        <TabPanel id="live" fill="list">
          <TabToolbar search={searches.live} onSearch={(v) => setSearch('live', v)} placeholder="Search caller, queue, agent or ext"
            shown={liveView.length} total={liveBase.length} onReset={() => resetTab('live')} />
          <CallsTable rows={liveView} breached={breached} allEmpty={liveBase.length === 0} onOpen={openCall} title="Live calls" sorts={LIVE_SORTS}
            emptyTitle="No calls in progress" emptyBody="answered calls appear here while the agent is talking"
            sort={view.live.sort} onSort={(v) => setFilter('live', { sort: v })} />
        </TabPanel>
      )}

      {view.tab === 'ivr' && (
        <TabPanel id="ivr" fill="scroll">
          <PreQueuePanel rows={prequeueRows} open={pqOpen} scoped={!!scopeSet}
            onToggle={() => setPqOpen(o => !o)} loadFailed={pqFailed} health={health} />
        </TabPanel>
      )}

      {view.tab === 'agents' && (
        <TabPanel id="agents" fill="list">
          <TabToolbar search={searches.agents} onSearch={(v) => setSearch('agents', v)} placeholder="Search name, extension or agent ID"
            shown={agentView.length} total={scopedAgents.length} onReset={() => { resetTab('agents'); setAgentQueue(null); }}>
            <Chips label="Agent state" value={view.agents.state} onChange={(v) => setFilter('agents', { state: v })}
              options={[['all', 'All', scopedAgents.length], ...AGENT_CHIPS.map(([st, l]) => [st, l, stateCount(st)])]} />
            {agentQueue && (
              <button type="button" className="chip" aria-pressed="true" onClick={() => setAgentQueue(null)}
                aria-label={`Remove queue filter ${agentQueue}`}>
                Queue: {queueList.find(q => q.name === agentQueue)?.display || agentQueue} <X size={12} aria-hidden="true" />
              </button>
            )}
          </TabToolbar>
          <AgentsTable rows={agentView} allEmpty={scopedAgents.length === 0}
            canChangeState={canChangeState} onSetStatus={askStatus}
            canMonitor={canMonitor} onListen={startListen}
            monitorCallUuid={monitor?.callUuid} monitorBusy={monitorBusy}
            sort={view.agents.sort} onSort={(v) => setFilter('agents', { sort: v })}
            density={view.agents.density} onDensity={(v) => setFilter('agents', { density: v })}
            hidden={view.agents.hidden} onHidden={(v) => setFilter('agents', { hidden: v })}
            onOpen={openAgent} />
        </TabPanel>
      )}


      {drawer && drawerItem && (() => {
        const item = drawerItem;
        const gone = !drawerLive;
        const acts = { canMonitor, canHangup, monitorCallUuid: monitor?.callUuid, monitorBusy, onListen: startListen, onHangup: forceHangup };
        if (drawer.kind === 'queue') {
          return (
            <Drawer focusKey={drawerKey} kicker="Queue" title={item.display} onClose={closeDrawer}>
              <QueueDetail q={item} hours={hoursByQueue[item.name]} breached={breached}
                stats={queueStats.find(s => qn(s.queue_name) === item.name)}
                waiting={callBase.filter(c => c.state === 'Waiting' && c.queue === item.name).sort((a, b) => oldestFirst(a._waitAt, b._waitAt))}
                members={agentRows.filter(a => agentInQueue(a, item.name))}
                onScope={() => { setScope([item.name]); closeDrawer(); }}
                onAgents={() => { setAgentQueue(item.name); setFilter('agents', { state: 'all' }); setDrawer(null); openerRef.current = null; goTab('agents'); }}
                onOpenCall={openCall} onOpenAgent={openAgent} />
            </Drawer>
          );
        }
        if (drawer.kind === 'agent') {
          return (
            <Drawer focusKey={drawerKey} kicker={`Agent · ${item.avaya_extension ? `Ext ${item.avaya_extension}` : item.agent_id}`} title={item.full_name || item.agent_id}
              onClose={closeDrawer} gone={gone ? 'This agent is no longer listed since' : null} goneAt={drawerGoneAt}>
              <AgentDetail a={item} gone={gone} canChangeState={canChangeState} onSetStatus={askStatus} {...acts} />
            </Drawer>
          );
        }
        return (
          <Drawer focusKey={drawerKey} kicker={`Call · ${item.state === 'Connected' ? 'In progress' : item.state}`} title={item.caller_name || item.ani || 'Unknown caller'}
            sub={item.caller_name ? item.ani : null} onClose={closeDrawer}
            gone={gone ? 'This call ended' : null} goneAt={drawerGoneAt}>
            <CallDetail c={item} agent={item.agent_id ? agentsById[item.agent_id] : null} slaSeconds={queueMax[item.queue] ?? null}
              breached={breached.has(item.uuid)} gone={gone} onOpenAgent={openAgent} {...acts} />
          </Drawer>
        );
      })()}

      {/* Agent state change: asked once, sent only after Confirm (same call, same body). */}
      <ConfirmDialog open={!!pendingState} {...(pendingState ? agentStateConfirm(pendingState.name, pendingState.status) : {})}
        onCancel={() => setPendingState(null)}
        onConfirm={() => { const p = pendingState; setPendingState(null); setStatus(p.agentId, p.status); }} />
    </div>
  );
}
