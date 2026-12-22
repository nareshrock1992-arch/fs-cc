// Agent floor (LO-6c): the supervisor's main list. One toolbar row, rows grouped by state or queue,
// attention markers, Listen + ⋯ per row, ↑/↓ to move the selection. Same data and handlers as before
// (LO-4 rows): nothing here fetches or changes anything by itself.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Headphones, MoreHorizontal, Search, SlidersHorizontal, ChevronDown, ChevronRight, X, Rows3, ArrowDownUp } from 'lucide-react';
import StatusBadge from '../../components/StatusBadge.jsx';
import EmptyState from '../../components/EmptyState.jsx';
import { phoneStatusView } from '../../lib/phoneStatus.js';
import Elapsed from './Elapsed.jsx';
import { qn } from './format.js';
import { useVirtualRows } from './useVirtualRows.js';
import { useElementWidth } from './useMedia.js';
import { AGENT_COLUMNS, OPTIONAL_COLUMNS } from './useWorkspacePrefs.js';
import { ATTENTION_TEXT } from './attention.js';

// Time sorts put the longest first (said in the menu's tooltip); short words keep the toolbar on one row.
export const AGENT_SORTS = [
  ['state', 'State'], ['duration', 'Time in state'], ['break', 'Break time'], ['idle', 'Idle time'],
  ['agent', 'Agent'], ['ext', 'Extension'], ['calldur', 'Call time'],
];
export const GROUPS = [['state', 'State'], ['queue', 'Queue'], ['none', 'None']];
// Narrow list (no Group label): the option says it groups, so it is not mistaken for the State filter beside it.
const GROUPS_SHORT = { state: 'By state', queue: 'By queue', none: 'No groups' };
const DENSITIES = [['comfortable', 'Comfortable'], ['standard', 'Standard'], ['compact', 'Compact']];
export const ROW_H = { comfortable: 52, standard: 40, compact: 32 };
const GROUP_H = 30;
export const AGENT_STATE_ORDER = { 'On Call': 0, 'Ringing': 1, 'Idle': 2, 'On Break': 3, 'Offline': 4 };
export const AGENT_CHIPS = [['Idle', 'Available'], ['On Call', 'On call'], ['Ringing', 'Ringing'], ['On Break', 'On break'], ['Offline', 'Offline']];
const STATE_LABEL = Object.fromEntries(AGENT_CHIPS);
// Toolbar and cells follow the LIST width (the panel takes space on wide windows), so the toolbar stays one row:
//   full ≥ 1240 px · mid 1000–1239 (labels become icons) · narrow < 1000 (e.g. 1366 px with the panel open:
//   shorter cells, and the state chips become one menu).
const NARROW_PX = 1000;
const MID_PX = 1240;
const DASH = <span className="text-ink-disabled" aria-label="none">—</span>;

// Column widths (table-layout: fixed, so 100 agents never push the page sideways).
const COL_W = {
  wide:   { agent: '22%', state: '21%', phone: '11%', queues: '17%', calltime: '8%', actions: '80px' },
  narrow: { agent: '27%', state: '25%', phone: '7%',  queues: '15%', calltime: '9%', actions: '68px' },
};

const PHONE_SHORT = { online: 'Registered', grace: 'Reconnecting', offline: 'Offline', none: 'Not signed in' };
const PHONE_TONE = { ok: 'text-ink-dim', warn: 'text-status-ringing', bad: 'text-status-error font-semibold', muted: 'text-ink-faint' };
const PHONE_DOT = { ok: 'bg-status-available', warn: 'bg-status-ringing', bad: 'bg-status-error', muted: 'bg-ink-faint/50' };

function PhoneCell({ status, narrow }) {
  const v = phoneStatusView(status);
  if (!v) return <span className="text-ink-disabled" title="Does not use the browser phone">—</span>;
  const label = PHONE_SHORT[status] || PHONE_SHORT.none;
  return (
    <span className={`inline-flex items-center gap-1.5 text-xs ${PHONE_TONE[v.tone]}`} title={`${v.label}. ${v.title}`}>
      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${PHONE_DOT[v.tone]}`} aria-hidden="true" />
      {narrow ? <span className={v.tone === 'bad' ? '' : 'sr-only'}>{v.tone === 'bad' ? 'Off' : label}</span> : label}
    </span>
  );
}

// ── Row menu (⋯): open details, set state. Keyboard: ↑/↓, Esc, Tab. ─────────────────────────
const STATE_ACTIONS = [['Available', 'Set to Available'], ['On Break', 'Set to On Break'], ['Logged Out', 'Log out']];
// The status behind each live state: the menu does not offer the one the agent already has.
const STATUS_OF = { Idle: 'Available', 'On Call': 'Available', Ringing: 'Available', 'On Break': 'On Break', Offline: 'Logged Out' };
const MENU_H = 150;

function RowMenu({ name, current, onOpen, canChangeState, onSetStatus }) {
  const [pos, setPos] = useState(null);
  const btnRef = useRef(null);
  const menuRef = useRef(null);
  const close = useCallback((focus = true) => { setPos(null); if (focus) btnRef.current?.focus(); }, []);
  useLayoutEffect(() => { if (pos) menuRef.current?.querySelector('[role="menuitem"]')?.focus(); }, [pos]);
  useEffect(() => {
    if (!pos) return undefined;
    const away = (e) => { if (!menuRef.current?.contains(e.target) && !btnRef.current?.contains(e.target)) close(false); };
    const gone = () => close(false);
    document.addEventListener('pointerdown', away, true);
    window.addEventListener('resize', gone);
    document.addEventListener('scroll', gone, true);
    return () => {
      document.removeEventListener('pointerdown', away, true);
      window.removeEventListener('resize', gone);
      document.removeEventListener('scroll', gone, true);
    };
  }, [pos, close]);
  const toggle = () => {
    if (pos) { close(); return; }
    const r = btnRef.current.getBoundingClientRect();
    const right = Math.max(8, window.innerWidth - r.right);
    // Opens upward on the last rows, so the menu never goes below the window.
    setPos(r.bottom + 4 + MENU_H > window.innerHeight && r.top > MENU_H ? { bottom: window.innerHeight - r.top + 4, right } : { top: r.bottom + 4, right });
  };
  const pick = (fn) => { close(); fn(); };
  const onKey = (e) => {
    const items = [...menuRef.current.querySelectorAll('[role="menuitem"]')];
    const i = items.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === 'Tab') close(false);
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); e.stopPropagation();
      items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    }
  };
  const item = 'block w-full px-3 py-1.5 text-left text-sm text-ink hover:bg-surface-2 focus:bg-surface-2 focus:outline-none';
  return (
    <>
      <button ref={btnRef} type="button" onClick={toggle} aria-haspopup="menu" aria-expanded={!!pos}
        aria-label={`More actions for ${name}`} title="More: details, set state"
        className="h-7 w-7 inline-flex items-center justify-center rounded-md border border-border text-ink-dim hover:bg-surface-2 hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50">
        <MoreHorizontal size={14} aria-hidden="true" />
      </button>
      {pos && (
        <div ref={menuRef} role="menu" aria-label={`Actions for ${name}`} onKeyDown={onKey}
          className="card fixed z-50 w-48 py-1 shadow-lg" style={pos}>
          <button type="button" role="menuitem" tabIndex={-1} className={item} onClick={() => pick(onOpen)}>Open details</button>
          {canChangeState && <div role="separator" className="my-1 border-t border-border" />}
          {canChangeState && STATE_ACTIONS.filter(([st]) => st !== current).map(([st, label]) => (
            <button key={st} type="button" role="menuitem" tabIndex={-1} className={item} onClick={() => pick(() => onSetStatus(st))}>{label}</button>
          ))}
        </div>
      )}
    </>
  );
}

// ── One agent row. Memoized: a clock tick repaints only its <Elapsed> cells. ─────────────────────
const AgentRow = memo(function AgentRow({ r, rowKey, index, density, cols, narrow, attn, selected, queueLabels,
  canChangeState, onSetStatus, canMonitor, onListen, monitorCallUuid, monitorBusy, onOpen }) {
  const cc = r.current_call;
  const queues = (r.queues || []).map(q => q.display_name || qn(q.queue));
  const name = r.full_name || r.agent_id;
  const ext = r.avaya_extension ? `Ext ${r.avaya_extension}` : 'No ext';
  const callQueue = cc?.queue_name ? (queueLabels[qn(cc.queue_name)] || qn(cc.queue_name)) : null;
  const caller = cc ? (cc.caller_name || cc.ani || 'Unknown caller') : null;
  const two = density === 'comfortable';
  const at = attn ? ATTENTION_TEXT[attn] : null;
  const timeWarn = attn && attn !== 'phone';
  const td = `td py-0 truncate ${narrow ? '!px-1.5' : '!px-2.5'}`;
  const mark = selected ? 'shadow-[inset_3px_0_0_rgb(var(--primary))]' : attn ? 'shadow-[inset_3px_0_0_rgb(var(--status-ringing))]' : '';
  const qShown = narrow ? 1 : 2;
  const cell = {
    agent: (
      <td key="agent" className={`${td} ${mark}`}>
        <button type="button" onClick={() => onOpen(r.agent_id)} aria-label={`Details of ${name}`} aria-current={selected ? 'true' : undefined}
          className="block max-w-full truncate text-left rounded-sm hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50" title={`${name} · ${ext}`}>
          <span className="font-semibold text-ink" data-agent-name="">{name}</span>
          {!two && <span className="text-xs text-ink-faint tabular-nums"> · {r.avaya_extension || 'no ext'}</span>}
        </button>
        {two && (
          <div className="text-xs text-ink-faint tabular-nums truncate">
            {ext}{r._loginAt != null && r.operational_state !== 'Offline' && <> · logged in <Elapsed since={r._loginAt} /></>}
          </div>
        )}
      </td>
    ),
    state: (
      <td key="state" className={td} title={r.operational_state === 'On Break' && r.break_name ? `On break · ${r.break_name}` : undefined}>
        <StatusBadge status={r.operational_state}
          label={r.operational_state === 'On Break' && r.break_name && !narrow && two ? `On Break · ${r.break_name}` : undefined} />
        {r.operational_state !== 'Offline' && r._stateAt != null && (
          <span className={`ml-2 tabular-nums ${timeWarn ? 'font-semibold text-status-ringing' : 'text-ink-dim'}`}><Elapsed since={r._stateAt} /></span>
        )}
        {at && <span className="ml-1.5 text-[0.6875rem] font-semibold text-status-ringing" title={at.title}>{narrow ? at.short : at.wide}</span>}
      </td>
    ),
    phone: <td key="phone" className={td}><PhoneCell status={r.phone_status} narrow={narrow} /></td>,
    queues: (
      <td key="queues" className={td} title={queues.length > qShown ? queues.join(', ') : undefined}>
        {queues.length ? (
          <>
            {queues.slice(0, qShown).map(n => <span key={n} className="mr-1 rounded bg-surface-2 px-1.5 py-0.5 text-xs text-ink-dim">{n}</span>)}
            {queues.length > qShown && <span className="text-xs text-ink-faint">+{queues.length - qShown}</span>}
          </>
        ) : DASH}
      </td>
    ),
    call: (
      <td key="call" className={td} title={cc ? `${cc.caller_name ? `${cc.caller_name} · ${cc.ani || '—'}` : caller}${callQueue ? ` · ${callQueue}` : ''}` : undefined}>
        {cc ? (
          <>
            <span className="tabular-nums text-ink">{caller}</span>
            {!narrow && callQueue && <span className="text-ink-faint"> · {callQueue}</span>}
          </>
        ) : DASH}
      </td>
    ),
    calltime: <td key="calltime" className={`${td} tabular-nums`}>{r._callAt != null ? <Elapsed since={r._callAt} /> : DASH}</td>,
    actions: (
      <td key="actions" className={`${td} !overflow-visible`}>
        <div className="flex items-center justify-end gap-1">
          {canMonitor && cc?.call_uuid && (monitorCallUuid === cc.call_uuid ? (
            <span className="h-7 w-7 inline-flex items-center justify-center rounded-md bg-brand text-white" title="You are monitoring this call" role="img" aria-label="Monitoring this call">
              <Headphones size={14} aria-hidden="true" />
            </span>
          ) : (
            <button type="button" onClick={() => onListen(r, cc)} disabled={!!monitorCallUuid || monitorBusy}
              title={monitorCallUuid ? 'Stop the call you are monitoring first' : 'Listen: rings your phone'}
              aria-label={`Listen to the call of ${name}`}
              className="h-7 w-7 inline-flex items-center justify-center rounded-md border border-border text-brand hover:bg-surface-2 disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50">
              <Headphones size={14} aria-hidden="true" />
            </button>
          ))}
          <RowMenu name={name} current={STATUS_OF[r.operational_state]} onOpen={() => onOpen(r.agent_id)} canChangeState={canChangeState} onSetStatus={(st) => onSetStatus(r.agent_id, st)} />
        </div>
      </td>
    ),
  };
  return (
    <tr className={`tr-row cursor-pointer ${selected ? '!bg-primary/[0.07]' : ''}`} style={{ height: ROW_H[density] }}
      aria-rowindex={index + 2} data-agent-row="" data-key={rowKey} data-selected={selected ? '' : undefined}
      onClick={(e) => { if (!e.target.closest('button,select,input,a,label,summary,[role="menu"]')) onOpen(r.agent_id); }}>
      {cols.map(([id]) => cell[id])}
    </tr>
  );
});

// ── Display menu: density, columns, attention thresholds (this user's display settings). ─────────
// Minutes box: typing is kept here and saved on leaving the box or Enter; an empty or bad value changes nothing.
function MinutesInput({ value, onCommit, label }) {
  const [text, setText] = useState(String(value));
  useEffect(() => { setText(String(value)); }, [value]);
  const commit = () => {
    const n = Number.parseInt(text, 10);
    if (Number.isInteger(n) && text.trim() !== '') onCommit(Math.min(240, Math.max(0, n)));
    else setText(String(value));
  };
  return (
    <input type="number" min="0" max="240" value={text} onChange={(e) => setText(e.target.value)} onBlur={commit}
      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); } }}
      aria-label={label} className="input-sm w-16 text-xs tabular-nums" />
  );
}

function DisplayMenu({ density, onDensity, hidden, onHidden, extra, onExtra, thresholds, onThresholds, iconOnly }) {
  const shown = AGENT_COLUMNS.length - hidden.length + extra.length;
  const all = AGENT_COLUMNS.length + OPTIONAL_COLUMNS.length;
  const minutes = (key) => (n) => onThresholds({ ...thresholds, [key]: n });
  const boxRef = useRef(null);
  const [open, setOpen] = useState(false);
  // Esc or a click elsewhere closes it (focus back on the button after Esc).
  useEffect(() => {
    if (!open) return undefined;
    const away = (e) => { if (!boxRef.current?.contains(e.target)) boxRef.current.open = false; };
    document.addEventListener('pointerdown', away, true);
    return () => document.removeEventListener('pointerdown', away, true);
  }, [open]);
  const onKey = (e) => {
    if (e.key !== 'Escape' || !boxRef.current?.open) return;
    e.preventDefault(); e.stopPropagation();
    boxRef.current.open = false; setOpen(false);
    boxRef.current.querySelector('summary')?.focus();
  };
  return (
    <details ref={boxRef} className="relative" onToggle={(e) => setOpen(e.currentTarget.open)} onKeyDown={onKey}>
      <summary className="input-sm h-8 inline-flex items-center gap-1.5 cursor-pointer list-none text-xs select-none" title="Rows, columns, attention" aria-label="Display options">
        <SlidersHorizontal size={14} aria-hidden="true" />{!iconOnly && <span>Display</span>}
      </summary>
      <div className="card absolute right-0 top-full mt-1 z-30 w-64 p-3 space-y-3 shadow-lg text-sm">
        <label className="flex items-center justify-between gap-2">
          <span className="text-ink-dim">Rows</span>
          <select value={density} onChange={e => onDensity(e.target.value)} aria-label="Row density" className="input-sm pr-7 text-xs">
            {DENSITIES.map(([d, l]) => <option key={d} value={d}>{l}</option>)}
          </select>
        </label>
        <div role="group" aria-label="Agent floor columns">
          <div className="mb-1 text-xs font-semibold text-ink-dim">Columns <span className="font-normal text-ink-faint">({shown}/{all})</span></div>
          {AGENT_COLUMNS.map(([id, label]) => (
            <label key={id} className="flex items-center gap-2 px-1 py-0.5 rounded hover:bg-surface-2 cursor-pointer">
              <input type="checkbox" checked={!hidden.includes(id)}
                onChange={() => onHidden(hidden.includes(id) ? hidden.filter(c => c !== id) : [...hidden, id])} />
              {label}
            </label>
          ))}
          {OPTIONAL_COLUMNS.map(([id, label]) => (
            <label key={id} className="flex items-center gap-2 px-1 py-0.5 rounded hover:bg-surface-2 cursor-pointer">
              <input type="checkbox" checked={extra.includes(id)}
                onChange={() => onExtra(extra.includes(id) ? extra.filter(c => c !== id) : [...extra, id])} />
              {label}
            </label>
          ))}
        </div>
        <div role="group" aria-label="Needs attention">
          <div className="mb-1 text-xs font-semibold text-ink-dim">Needs attention <span className="font-normal text-ink-faint">(0 = off)</span></div>
          <label className="flex items-center justify-between gap-2 py-0.5">
            <span>Long call after</span>
            <span className="inline-flex items-center gap-1"><MinutesInput value={thresholds.call} onCommit={minutes('call')}
              label="Long call after (minutes)" /><span className="text-xs text-ink-faint">min</span></span>
          </label>
          <label className="flex items-center justify-between gap-2 py-0.5">
            <span>Long break after</span>
            <span className="inline-flex items-center gap-1"><MinutesInput value={thresholds.brk} onCommit={minutes('brk')}
              label="Long break after (minutes)" /><span className="text-xs text-ink-faint">min</span></span>
          </label>
          <p className="mt-1 text-xs text-ink-faint">Also marked: ringing 30 s without answer, and phone offline while logged in.</p>
        </div>
      </div>
    </details>
  );
}

/** Group the sorted rows. Returns [{ type: 'group'|'agent', key, … }]. An agent in 3 queues is in 3 queue groups. */
function buildItems(rows, group, collapsed) {
  if (group === 'none') return rows.map(r => ({ type: 'agent', key: r.agent_id, r }));
  const groups = new Map();
  const add = (id, label, rank, r) => {
    if (!groups.has(id)) groups.set(id, { id, label, rank, rows: [] });
    groups.get(id).rows.push(r);
  };
  for (const r of rows) {
    if (group === 'state') {
      const st = r.operational_state;
      add(`state:${st}`, STATE_LABEL[st] || st || 'Other', AGENT_STATE_ORDER[st] ?? 9, r);
    } else {
      const qs = (r.queues || []);
      if (!qs.length) add('queue:', 'No queue', '￿', r);
      for (const q of qs) add(`queue:${qn(q.queue)}`, q.display_name || qn(q.queue), q.display_name || qn(q.queue), r);
    }
  }
  const list = [...groups.values()].sort((a, b) => (typeof a.rank === 'number' ? a.rank - b.rank : String(a.rank).localeCompare(String(b.rank))));
  const out = [];
  for (const g of list) {
    const shut = list.length > 1 && collapsed.has(g.id);
    out.push({ type: 'group', key: `g:${g.id}`, id: g.id, label: g.label, count: g.rows.length, shut });
    if (!shut) for (const r of g.rows) out.push({ type: 'agent', key: `${g.id}|${r.agent_id}`, r });
  }
  return out;
}

export default function AgentFloor({
  rows, scopedTotal, stateCounts, search, onSearch, state, onState, attnOnly, onAttnOnly, attnCount,
  queueFilterLabel, queueFilterId, onClearQueue, filtered, onReset,
  group, onGroup, sort, onSort, density, onDensity, hidden, onHidden, extra, onExtra, thresholds, onThresholds,
  attn, selectedId, queueLabels, canChangeState, onSetStatus, canMonitor, onListen, monitorCallUuid, monitorBusy, onOpen, onSelect,
}) {
  const sectionRef = useRef(null);
  const boxRef = useRef(null);
  const width = useElementWidth(sectionRef);
  const narrow = width > 0 && width < NARROW_PX;
  const compact = width > 0 && width < MID_PX;   // mid or narrow: no text labels in the toolbar
  const [collapsed, setCollapsed] = useState(() => new Set(['state:Offline']));
  const toggleGroup = (id) => setCollapsed(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const items = useMemo(() => buildItems(rows, group, collapsed), [rows, group, collapsed]);
  const sizes = useMemo(() => items.map(it => (it.type === 'group' ? GROUP_H : ROW_H[density])), [items, density]);
  const v = useVirtualRows({ count: items.length, rowHeight: ROW_H[density], sizes, boxRef });
  // Memoized: a new array every second would re-render every (memoized) row on each clock tick.
  // Actions is always there: ⋯ opens details for everyone; Listen and Set state follow the role.
  const cols = useMemo(() => [['agent', 'Agent'], ...AGENT_COLUMNS.filter(([id]) => !hidden.includes(id)),
    ...OPTIONAL_COLUMNS.filter(([id]) => extra.includes(id)), ['actions', 'Actions']], [hidden, extra]);
  const W = COL_W[narrow ? 'narrow' : 'wide'];
  // An agent in 3 queues has 3 rows when grouped by queue: count agents, not rows.
  const shownAgents = useMemo(() => new Set(items.filter(it => it.type === 'agent').map(it => it.r.agent_id)).size, [items]);
  const shutGroups = items.filter(it => it.type === 'group' && it.shut).map(it => it.label);

  // ↑/↓ move the selection; the panel follows and keyboard focus stays in the list.
  const [focusKey, setFocusKey] = useState(null);
  useEffect(() => {
    if (!focusKey) return;
    const el = boxRef.current?.querySelector(`tr[data-key="${focusKey.replace(/["\\]/g, '\\$&')}"] button[aria-label^="Details of"]`);
    if (el) { el.focus({ preventScroll: true }); el.closest('tr')?.scrollIntoView?.({ block: 'nearest' }); setFocusKey(null); }
  }, [focusKey, v.start, v.end]);
  const onKeyDown = (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const tr = e.target.closest?.('tr[data-agent-row]');
    if (!tr || e.target.closest('[role="menu"]')) return;
    const agentItems = items.filter(it => it.type === 'agent');
    const i = agentItems.findIndex(it => it.key === tr.dataset.key);
    const next = agentItems[i + (e.key === 'ArrowDown' ? 1 : -1)];
    e.preventDefault();
    if (!next) return;
    onSelect(next.r.agent_id);
    // Bring a row that is outside the rendered window into it first (virtual rows).
    const box = boxRef.current;
    if (box && v.on) {
      let top = 0; for (const it of items) { if (it.key === next.key) break; top += it.type === 'group' ? GROUP_H : ROW_H[density]; }
      if (top < box.scrollTop + 30) box.scrollTop = Math.max(0, top - 30);
      else if (top + ROW_H[density] > box.scrollTop + box.clientHeight) box.scrollTop = top + ROW_H[density] - box.clientHeight;
    }
    setFocusKey(next.key);
  };

  const chips = [['all', 'All', scopedTotal], ...AGENT_CHIPS.map(([st, l]) => [st, l, stateCounts[st] || 0])];
  return (
    <section ref={sectionRef} aria-label="Agent floor" data-narrow={narrow ? '' : undefined}
      className="card flex flex-col min-w-0 overflow-hidden tall:flex-1 tall:min-h-0">
      <h2 className="sr-only">Agent floor</h2>
      {/* One toolbar row (wraps only on very small windows) */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 px-2.5 py-1.5 min-h-[2.75rem] border-b border-border" data-testid="floor-toolbar">
        <div className="relative">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint pointer-events-none" aria-hidden="true" />
          <input value={search} onChange={(e) => onSearch(e.target.value)} type="search" aria-label="Search name, extension or agent ID"
            placeholder="Search agents" className={`input-sm h-8 pl-8 ${narrow ? 'w-36' : compact ? 'w-40' : 'w-52'}`} />
        </div>
        {narrow ? (
          <select value={state} onChange={(e) => onState(e.target.value)} aria-label="Agent state" className="input-sm h-8 !pl-2 !pr-6 text-xs w-[8.25rem]">
            {chips.map(([v_, l, n]) => <option key={v_} value={v_}>{`State: ${l} (${n})`}</option>)}
          </select>
        ) : (
          <div role="group" aria-label="Agent state" className="flex items-center gap-0.5">
            {chips.map(([v_, l, n]) => (
              <button key={v_} type="button" className="chip" aria-pressed={state === v_} onClick={() => onState(v_)}>
                {l}<span className="tabular-nums text-ink-faint">{n}</span>
              </button>
            ))}
          </div>
        )}
        <button type="button" className={`chip ${attnCount && !attnOnly ? '!text-status-ringing' : ''}`} aria-pressed={attnOnly}
          onClick={() => onAttnOnly(!attnOnly)} title="Ringing without answer, long call, long break, phone offline">
          {compact ? 'Attention' : 'Needs attention'} <span className="tabular-nums text-ink-faint">{attnCount}</span>
        </button>
        {queueFilterLabel && (
          <button type="button" className="chip" aria-pressed="true" onClick={onClearQueue} aria-label={`Remove queue filter ${queueFilterId || queueFilterLabel}`}>
            Queue: {queueFilterLabel} <X size={12} aria-hidden="true" />
          </button>
        )}
        {filtered && (
          <span className="text-xs text-ink-dim tabular-nums whitespace-nowrap" aria-live="polite">
            {rows.length} of {scopedTotal}
            <button type="button" onClick={onReset} className="ml-2 font-medium text-primary hover:underline">Reset</button>
          </span>
        )}
        <div className="ml-auto flex items-center gap-1.5">
          <label className="inline-flex items-center gap-1 text-xs text-ink-dim" title="Group by">
            {narrow ? null : compact ? <Rows3 size={14} aria-hidden="true" /> : <span>Group</span>}
            <select value={group} onChange={e => onGroup(e.target.value)} aria-label="Group agents" className={`input-sm h-8 !pl-2 !pr-6 text-xs ${narrow ? 'w-[6.5rem]' : 'w-[5.75rem]'}`}>
              {GROUPS.map(([g, l]) => <option key={g} value={g}>{narrow ? GROUPS_SHORT[g] : l}</option>)}
            </select>
          </label>
          <label className="inline-flex items-center gap-1 text-xs text-ink-dim" title="Sort by (time sorts: longest first)">
            {narrow ? null : compact ? <ArrowDownUp size={14} aria-hidden="true" /> : <span>Sort</span>}
            <select value={sort} onChange={e => onSort(e.target.value)} aria-label="Sort agents" className="input-sm h-8 !pl-2 !pr-6 text-xs w-[8rem]">
              {AGENT_SORTS.map(([s, l]) => <option key={s} value={s}>{l}</option>)}
            </select>
          </label>
          <DisplayMenu density={density} onDensity={onDensity} hidden={hidden} onHidden={onHidden} extra={extra} onExtra={onExtra}
            thresholds={thresholds} onThresholds={onThresholds} iconOnly={compact} />
        </div>
      </div>

      {rows.length === 0 ? (
        <EmptyState icon={Headphones}
          title={scopedTotal === 0 ? 'No agents configured' : 'No agents match the current filters'}
          body={scopedTotal === 0 ? 'Agent states will appear here in real time.' : 'Adjust the filters or search to see agents.'} />
      ) : (
        <div ref={boxRef} onKeyDown={onKeyDown} className={`overflow-auto ${v.on ? 'max-h-[64vh]' : ''} tall:max-h-none tall:flex-1 tall:min-h-0`}>
          <table className="data-table table-fixed" style={{ minWidth: 620 }} aria-rowcount={items.length + 1}>
            <colgroup>{cols.map(([id]) => <col key={id} style={W[id] ? { width: W[id] } : undefined} />)}</colgroup>
            <thead className="sticky top-0 z-10">
              <tr aria-rowindex={1}>
                {cols.map(([id, h]) => (
                  <th key={id} scope="col" className={`th ${narrow ? '!px-1.5' : '!px-2.5'} ${id === 'actions' ? 'text-right' : ''}`}>
                    {id === 'actions' ? <span className="sr-only">Actions</span> : h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {v.padTop > 0 && <tr aria-hidden="true" style={{ height: v.padTop }}><td colSpan={cols.length} /></tr>}
              {items.slice(v.start, v.end).map((it, i) => (it.type === 'group' ? (
                <tr key={it.key} data-group-row="" style={{ height: GROUP_H }} aria-rowindex={v.start + i + 2} className="border-b border-border bg-surface">
                  <td colSpan={cols.length} className="py-0 px-1.5">
                    <button type="button" onClick={() => toggleGroup(it.id)} aria-expanded={!it.shut}
                      className="inline-flex h-7 items-center gap-1.5 rounded px-1 text-xs font-semibold text-ink-dim hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50">
                      {it.shut ? <ChevronRight size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
                      {it.label}<span className="font-normal text-ink-faint tabular-nums">{it.count}</span>
                    </button>
                  </td>
                </tr>
              ) : (
                <AgentRow key={it.key} rowKey={it.key} r={it.r} index={v.start + i} density={density} cols={cols} narrow={narrow}
                  attn={attn.get(it.r.agent_id) || null} selected={selectedId === it.r.agent_id} queueLabels={queueLabels}
                  canChangeState={canChangeState} onSetStatus={onSetStatus} canMonitor={canMonitor} onListen={onListen}
                  monitorCallUuid={monitorCallUuid} monitorBusy={monitorBusy} onOpen={onOpen} />
              )))}
              {v.padBottom > 0 && <tr aria-hidden="true" style={{ height: v.padBottom }}><td colSpan={cols.length} /></tr>}
            </tbody>
          </table>
        </div>
      )}
      <div className="flex shrink-0 items-center gap-3 px-2.5 h-[30px] border-t border-border text-xs text-ink-faint tabular-nums" data-testid="floor-foot">
        <span className="truncate">
          {scopedTotal} agent{scopedTotal === 1 ? '' : 's'} · {shownAgents} shown
          {shutGroups.length > 0 && ` (${shutGroups.join(', ')} collapsed)`}
        </span>
        <span className="ml-auto hidden md:inline whitespace-nowrap">↑ ↓ move · Enter open · Esc close</span>
      </div>
    </section>
  );
}
