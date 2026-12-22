import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import StatusBadge from '../../components/StatusBadge.jsx';
import HoursBadge from '../../components/HoursBadge.jsx';
import { phoneStatusView } from '../../lib/phoneStatus.js';
import Elapsed from './Elapsed.jsx';
import { fmtDur, qn } from './format.js';
import { PANEL_W } from './useWorkspacePrefs.js';
import { ATTENTION_TEXT } from './attention.js';
import SupervisorCallCard from './CallCard.jsx';
import { Section, AgentToday, RecentActivity, AgentQueues } from './AgentInsights.jsx';

// Details (LO-4, LO-6b): queue, agent or call details while the list stays visible and live.
// Wide windows (≥ 1280 px): a panel BESIDE the list, resizable. Smaller windows: an overlay drawer on the right.
// It reads data the page already has (by id) and uses the page's own action handlers; the agent's Today and
// Recent activity come from existing endpoints (AgentInsights). When the item goes away it says so.

const HEALTH = { critical: 'Critical', warning: 'Attention', ok: 'Healthy', idle: 'No agents', closed: 'Closed' };
const HEALTH_DOT = { critical: 'bg-status-error', warning: 'bg-status-ringing', ok: 'bg-status-available', idle: 'bg-status-loggedout', closed: 'bg-ink-faint' };

/** Drag or ←/→ to resize the panel (360–560 px). Home/End: smallest/largest. Saved when the drag or key ends. */
export function PanelDivider({ width, max = PANEL_W.max, onWidth, onDone }) {
  const drag = useRef(null);
  const clamp = (w) => Math.round(Math.min(max, Math.max(PANEL_W.min, w)));
  const onPointerDown = (e) => {
    e.preventDefault();
    drag.current = { x: e.clientX, w: width, last: width };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e) => {
    if (!drag.current) return;
    const w = clamp(drag.current.w + (drag.current.x - e.clientX));
    drag.current.last = w; onWidth(w);
  };
  const onPointerUp = () => { if (drag.current) { const w = drag.current.last; drag.current = null; onDone(w); } };
  const onKeyDown = (e) => {
    const w = { ArrowLeft: width + 16, ArrowRight: width - 16, Home: PANEL_W.min, End: max }[e.key];
    if (w === undefined) return;
    e.preventDefault();
    const next = clamp(w); onWidth(next); onDone(next);
  };
  return (
    <div role="separator" aria-orientation="vertical" aria-label="Resize details panel" tabIndex={0}
      aria-valuenow={width} aria-valuemin={PANEL_W.min} aria-valuemax={max}
      title="Drag to resize · ← → when focused" data-testid="panel-divider"
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp} onKeyDown={onKeyDown}
      className="group flex w-2.5 shrink-0 cursor-col-resize items-center justify-center rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50">
      <i className="block h-9 w-[3px] rounded bg-border-strong group-hover:bg-primary/60 group-focus-visible:bg-primary" aria-hidden="true" />
    </div>
  );
}

export function Drawer({ focusKey, autoFocus = true, inline = false, width, kicker, title, sub, meta, onClose, gone, goneAt, children }) {
  const titleRef = useRef(null);
  const boxRef = useRef(null);
  // Focus moves only when a different item opens by click/Enter, never on a live update or an ↑/↓ move in the list.
  useEffect(() => { if (autoFocus) titleRef.current?.focus(); }, [focusKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    // Esc closes the details when focus is in them, nowhere, or on an agent row (↑/↓ browsing) — not in another menu.
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const a = document.activeElement;
      if (!a || a === document.body || boxRef.current?.contains(a) || a.closest?.('tr[data-agent-row]')) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  const frame = inline
    ? 'relative flex flex-col shrink-0 min-w-0 rounded-lg border border-border bg-surface overflow-hidden self-start max-h-[80vh] tall:self-stretch tall:max-h-none tall:min-h-0'
    : 'fixed inset-y-0 right-0 z-40 w-full sm:w-[400px] flex flex-col bg-surface border-l border-border shadow-[-4px_0_16px_rgb(0_0_0/0.06)]';
  return (
    <aside ref={boxRef} role="complementary" aria-label={`${kicker} details`} data-testid="detail-drawer" data-inline={inline ? '' : undefined}
      className={frame} style={inline ? { width } : undefined}>
      <header className="px-3.5 pt-3 pb-2.5 border-b border-border">
        <div className="flex items-start gap-3">
          <div className="min-w-0">
            <div className="truncate text-xs text-ink-faint">{kicker}</div>
            <h2 ref={titleRef} tabIndex={-1} className="text-base font-semibold text-ink break-words focus:outline-none">{title}</h2>
            {sub && <div className="text-sm text-ink-dim">{sub}</div>}
          </div>
          <button type="button" onClick={onClose} aria-label="Close details" title="Close (Esc)"
            className="ml-auto h-8 w-8 shrink-0 inline-flex items-center justify-center rounded-md text-ink-dim hover:bg-surface-2 hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50">
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        {meta && <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-dim">{meta}</div>}
      </header>
      <div className="flex-1 min-h-0 overflow-auto px-3.5 py-3 space-y-4 text-sm">
        {gone && (
          <p role="status" className="rounded-md border border-border bg-surface-2 px-3 py-2 text-ink-dim">
            {gone} <Elapsed since={goneAt} /> ago. Figures below are no longer live.
          </p>
        )}
        {children}
      </div>
    </aside>
  );
}

function Figures({ items }) {
  return (
    <div className="grid grid-cols-3 gap-px rounded-md overflow-hidden border border-border bg-border">
      {items.map(([label, value, tone]) => (
        <div key={label} className="bg-surface px-3 py-2 min-w-0">
          <div className="text-xs text-ink-dim whitespace-nowrap">{label}</div>
          <div className={`text-base font-semibold tabular-nums ${tone || 'text-ink'}`}>{value}</div>
        </div>
      ))}
    </div>
  );
}

function Rows({ items }) {
  return (
    <dl className="grid grid-cols-[8rem_1fr] gap-x-3 gap-y-1.5">
      {items.filter(Boolean).map(([k, v]) => (
        <div key={k} className="contents"><dt className="text-ink-dim">{k}</dt><dd className="min-w-0 break-words text-ink">{v}</dd></div>
      ))}
    </dl>
  );
}

const linkBtn = 'text-left text-primary hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50 rounded-sm';

// ── Queue ────────────────────────────────────────────────────────────────────
export function QueueDetail({ q, stats, hours, waiting, breached, members, onScope, onAgents, onOpenCall, onOpenAgent }) {
  const by = (st) => members.filter((a) => a.operational_state === st);
  const answered = Number(stats?.answered_today || 0);
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs"><span className={`h-2 w-2 rounded-full ${HEALTH_DOT[q.health]}`} aria-hidden="true" />{HEALTH[q.health]}</span>
        {hours && <HoursBadge now={hours} />}
        {q.slaSeconds != null && <span className="text-xs text-ink-faint">target {q.slaSeconds} s</span>}
      </div>
      <Figures items={[
        ['Waiting', q.waiting, q.waiting ? 'text-status-ringing' : null],
        ['Longest', q.longest == null ? '—' : fmtDur(q.longest), q.breached ? 'text-status-error' : null],
        ['SL today', q.sl == null ? '—' : `${Math.round(q.sl)}%`],
        ['Answered', answered],
        ['Abandoned', q.abandoned, q.abandoned ? 'text-status-ringing' : null],
        ['Avg wait', stats?.avg_wait_today == null || !answered ? '—' : fmtDur(Math.round(Number(stats.avg_wait_today)))],
      ]} />
      <Section title={`Waiting callers (${waiting.length})`}>
        {waiting.length === 0 ? <p className="text-ink-faint">No one waiting.</p> : (
          <ul className="divide-y divide-border">
            {waiting.slice(0, 10).map((c) => (
              <li key={c.uuid} className="flex items-center gap-2 py-1.5">
                <button type="button" className={`${linkBtn} tabular-nums truncate`} onClick={() => onOpenCall(c.uuid)}>
                  {c.caller_name ? `${c.caller_name} · ${c.ani || '—'}` : (c.ani || 'Unknown')}
                </button>
                <span className={`ml-auto tabular-nums ${breached.has(c.uuid) ? 'font-semibold text-status-error' : 'text-ink'}`}><Elapsed since={c._waitAt} /></span>
              </li>
            ))}
            {waiting.length > 10 && <li className="py-1.5 text-xs text-ink-faint">+{waiting.length - 10} more in Waiting & ringing</li>}
          </ul>
        )}
      </Section>
      <Section title={`Agents (${members.length} assigned)`}>
        <Rows items={[['Available', 'Idle'], ['On call', 'On Call'], ['Ringing', 'Ringing'], ['On break', 'On Break'], ['Offline', 'Offline']].map(([label, st]) => {
          const list = by(st);
          return [label, list.length === 0 ? <span className="text-ink-faint">0</span> : (
            <span>{list.length} — {list.slice(0, 4).map((a, i) => (
              <span key={a.agent_id}>{i > 0 && ', '}<button type="button" className={linkBtn} onClick={() => onOpenAgent(a.agent_id)}>{a.full_name || a.agent_id}</button></span>
            ))}{list.length > 4 && ` +${list.length - 4}`}</span>
          )];
        })} />
      </Section>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-primary h-8 px-3 text-xs" onClick={onScope}>Show only this queue</button>
        <button type="button" className="btn-secondary h-8 px-3 text-xs" onClick={onAgents}>See its agents</button>
      </div>
    </>
  );
}


// ── Agent ────────────────────────────────────────────────────────────────────
const PHONE_WORD = { online: 'Browser phone registered', grace: 'Browser phone reconnecting', offline: 'Browser phone offline', none: 'Browser phone not signed in' };
const PHONE_TONE = { ok: 'text-status-available', warn: 'text-status-ringing', bad: 'text-status-error font-semibold', muted: 'text-ink-faint' };

/** Header line of the agent panel: state + time in state (+ attention), phone, logged in. */
export function AgentMeta({ a, attn }) {
  const v = phoneStatusView(a.phone_status);
  const at = attn ? ATTENTION_TEXT[attn] : null;
  return (
    <>
      <StatusBadge status={a.operational_state}
        label={a.operational_state === 'On Break' && a.break_name ? `On Break · ${a.break_name}` : undefined} />
      {a.operational_state !== 'Offline' && a._stateAt != null && (
        <span className={`tabular-nums ${at && attn !== 'phone' ? 'font-semibold text-status-ringing' : 'text-ink'}`}>
          <Elapsed since={a._stateAt} />{at && attn !== 'phone' ? ` · ${at.wide}` : ''}
        </span>
      )}
      {v && <span className={`inline-flex items-center gap-1 ${PHONE_TONE[v.tone]}`} title={v.title}>● {PHONE_WORD[a.phone_status] || v.label}</span>}
      {a._loginAt != null && a.operational_state !== 'Offline'
        ? <span className="tabular-nums text-ink-faint">· logged in <Elapsed since={a._loginAt} /></span>
        : <span className="text-ink-faint">· not logged in</span>}
    </>
  );
}

const callActs = (p) => ({
  canMonitor: p.canMonitor, canHangup: p.canHangup, monitor: p.monitor, monitorBusy: p.monitorBusy,
  onListen: p.onListen, onMode: p.onMode, onStop: p.onStop, onHangup: p.onHangup,
});

export function AgentDetail({ a, gone, canChangeState, onSetStatus, canReports, queueByName, slaFor, queueLabel, ...acts }) {
  const cc = a.current_call;
  const sla = cc?.queue_name ? slaFor(qn(cc.queue_name)) : null;
  const label = cc?.queue_name ? queueLabel(qn(cc.queue_name)) : null;
  return (
    <>
      <Section title="Current call" aside={label ? `${label}${sla != null ? ` · target ${sla} s` : ''}` : null}>
        {!cc ? <p className="text-ink-faint">No call.</p> : (
          <SupervisorCallCard agent={a} cc={cc} gone={gone} queueLabel={label} enterAt={cc.queue_enter_time ? new Date(cc.queue_enter_time).getTime() : null}
            answerAt={a._callAt} ringAt={a.operational_state === 'Ringing' ? a._stateAt : null} {...callActs(acts)} />
        )}
      </Section>
      {canReports && <AgentToday agentId={a.agent_id} />}
      <RecentActivity agentId={a.agent_id} stateKey={`${a.operational_state}|${a._stateAt ?? ''}`} />
      <AgentQueues queues={a.queues || []} byName={queueByName} />
      {canChangeState && !gone && (
        <label className="flex flex-wrap items-center gap-2">
          <span className="text-ink-dim">Set state</span>
          <select value="" onChange={(e) => { if (e.target.value) onSetStatus(a.agent_id, e.target.value); }}
            aria-label={`Set state for ${a.full_name || a.agent_id}`} className="input-sm text-xs">
            <option value="">Choose…</option>
            <option value="Available">Available</option>
            <option value="On Break">On Break</option>
            <option value="Logged Out">Logged Out</option>
          </select>
          <span className="text-xs text-ink-faint">asks before changing</span>
        </label>
      )}
      <p className="text-xs text-ink-faint">Transfer and pick-up are not available from Live Operations. Every action follows your role's permissions and is recorded in the Activity Log.</p>
    </>
  );
}

// ── Call ─────────────────────────────────────────────────────────────────────
export function CallMeta({ c, breached }) {
  return (
    <>
      <StatusBadge status={c.state} />
      {c.state === 'Waiting' && (breached
        ? <span className="text-xs font-semibold text-status-error">Over target</span>
        : <span className="text-xs text-ink-dim">Within target</span>)}
    </>
  );
}

export function CallDetail({ c, agent, slaSeconds, gone, onOpenAgent, queueLabel, ...acts }) {
  const connected = c.state === 'Connected';
  const label = c.queue ? queueLabel(c.queue) : null;
  const cc = agent?.current_call?.call_uuid === c.uuid ? agent.current_call : null;
  const agentLink = c.agent_name || c.agent_ext ? (
    agent ? <button type="button" className={linkBtn} onClick={() => onOpenAgent(agent.agent_id)}>{c.agent_name || agent.full_name}{c.agent_ext ? ` · Ext ${c.agent_ext}` : ''}</button>
      : `${c.agent_name || ''}${c.agent_ext ? ` · Ext ${c.agent_ext}` : ''}`
  ) : <span className="text-ink-faint">Not offered yet</span>;
  return (
    <>
      {connected && cc ? (
        <Section title="Call" aside={label ? `${label}${slaSeconds != null ? ` · target ${slaSeconds} s` : ''}` : null}>
          <SupervisorCallCard agent={agent} cc={cc} gone={gone} queueLabel={label} enterAt={c._waitAt} answerAt={c._durAt} {...callActs(acts)} />
        </Section>
      ) : (
        <Rows items={[
          ['Queue', c.queue ? `${c.queue}${slaSeconds != null ? ` (target ${slaSeconds} s)` : ''}` : '—'],
          [connected ? 'Talk time' : c.state === 'Ringing' ? 'Ringing for' : 'Waiting', <b className="tabular-nums"><Elapsed since={c._durAt} /></b>],
          connected && c._waitAt != null && ['In queue since', <span className="tabular-nums"><Elapsed since={c._waitAt} /> ago</span>],
        ]} />
      )}
      <Rows items={[['Agent', agentLink]]} />
      <p className="text-xs text-ink-faint">From here you can listen to a call (then whisper or barge) or end a stuck call. Transfer and pick-up are not available.</p>
    </>
  );
}
