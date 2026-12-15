import { useEffect, useRef } from 'react';
import { X, Headphones, PhoneOff } from 'lucide-react';
import StatusBadge from '../../components/StatusBadge.jsx';
import PhoneStatus from '../../components/PhoneStatus.jsx';
import HoursBadge from '../../components/HoursBadge.jsx';
import Elapsed from './Elapsed.jsx';
import { fmtDur, qn } from './format.js';

// Detail drawer (LO-4): queue, agent or call details on the right while the list stays visible and live.
// It only reads data the page already has (by id) and uses the page's own action handlers — no fetch,
// no new action. When the item goes away it says so instead of showing old numbers as live.

const HEALTH = { critical: 'Critical', warning: 'Attention', ok: 'Healthy', idle: 'No agents', closed: 'Closed' };
const HEALTH_DOT = { critical: 'bg-status-error', warning: 'bg-status-ringing', ok: 'bg-status-available', idle: 'bg-status-loggedout', closed: 'bg-ink-faint' };

export function Drawer({ focusKey, kicker, title, sub, onClose, gone, goneAt, children }) {
  const titleRef = useRef(null);
  const boxRef = useRef(null);
  // Focus moves only when a different item opens, never on a live update of the same one.
  useEffect(() => { titleRef.current?.focus(); }, [focusKey]);
  useEffect(() => {
    // Esc closes the drawer when focus is in it (or nowhere), not while another menu has focus.
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const a = document.activeElement;
      if (!a || a === document.body || boxRef.current?.contains(a)) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <aside ref={boxRef} role="complementary" aria-label={`${kicker} details`} data-testid="detail-drawer"
      className="fixed inset-y-0 right-0 z-40 w-full sm:w-[400px] flex flex-col bg-surface border-l border-border
                 shadow-[-4px_0_16px_rgb(0_0_0/0.06)]">
      <header className="flex items-start gap-3 px-4 py-3 border-b border-border">
        <div className="min-w-0">
          <div className="text-xs text-ink-faint">{kicker}</div>
          <h2 ref={titleRef} tabIndex={-1} className="text-base font-semibold text-ink break-words focus:outline-none">{title}</h2>
          {sub && <div className="mt-1 text-sm text-ink-dim">{sub}</div>}
        </div>
        <button type="button" onClick={onClose} aria-label="Close details"
          className="ml-auto h-8 w-8 inline-flex items-center justify-center rounded-md text-ink-dim hover:bg-surface-2 hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50">
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <div className="flex-1 overflow-auto px-4 py-3 space-y-4 text-sm">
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

const Section = ({ title, children }) => (
  <section><h3 className="mb-1.5 text-xs font-semibold text-ink-dim">{title}</h3>{children}</section>
);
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

// ── Agent + call actions (same handlers and permission checks as the rows) ──────
function CallActions({ agent, cc, canMonitor, canHangup, monitorCallUuid, monitorBusy, onListen, onHangup }) {
  if (!agent || !cc?.call_uuid || (!canMonitor && !canHangup)) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {canMonitor && (monitorCallUuid === cc.call_uuid ? (
        <span className="inline-flex items-center gap-1.5 h-8 text-xs font-medium text-brand"><Headphones size={14} aria-hidden="true" />Monitoring…</span>
      ) : (
        <button type="button" className="btn-secondary h-8 px-3 text-xs" disabled={!!monitorCallUuid || monitorBusy}
          title={monitorCallUuid ? 'Stop the call you are monitoring first' : 'Ring your phone and listen to this call'}
          onClick={() => onListen(agent, cc)}><Headphones size={14} aria-hidden="true" />Listen</button>
      ))}
      {canHangup && (
        <button type="button" className="btn-danger h-8 px-3 text-xs" title="End this call in FreeSWITCH (use when a call is stuck)"
          onClick={() => onHangup(agent, cc)}><PhoneOff size={14} aria-hidden="true" />End stuck call…</button>
      )}
    </div>
  );
}

export function AgentDetail({ a, gone, canChangeState, onSetStatus, ...actions }) {
  const cc = a.current_call;
  const queues = (a.queues || []).map((q) => q.display_name || qn(q.queue));
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge status={a.operational_state}
          label={a.operational_state === 'On Break' && a.break_name ? `On Break · ${a.break_name}` : undefined} />
        <span className="tabular-nums text-ink">{a._stateAt != null ? <Elapsed since={a._stateAt} /> : '—'}</span>
        <PhoneStatus status={a.phone_status} />
      </div>
      <Rows items={[
        ['Logged in', a._loginAt != null && a.operational_state !== 'Offline' ? <span className="tabular-nums"><Elapsed since={a._loginAt} /> ago</span> : <span className="text-ink-faint">Not logged in</span>],
        a.operational_state === 'On Break' && a.break_name && ['Break reason', a.break_name],
      ]} />
      <Section title="Current call">
        {!cc ? <p className="text-ink-faint">No call.</p> : (
          <div className="space-y-2">
            <Rows items={[
              ['Caller', <span className="tabular-nums">{cc.caller_name ? `${cc.caller_name} · ${cc.ani || '—'}` : (cc.ani || 'Unknown')}</span>],
              cc.queue_name && ['Queue', qn(cc.queue_name)],
              ['Talk time', a._callAt != null ? <b className="tabular-nums"><Elapsed since={a._callAt} /></b> : <span className="text-ink-faint">Ringing</span>],
            ]} />
            {!gone && <CallActions agent={a} cc={cc} {...actions} />}
          </div>
        )}
      </Section>
      <Section title={`Queues (${queues.length})`}>
        {queues.length === 0 ? <p className="text-ink-faint">No queues.</p> : (
          <div className="flex flex-wrap gap-1">{queues.map((n) => <span key={n} className="rounded bg-surface-2 px-1.5 py-0.5 text-xs text-ink-dim">{n}</span>)}</div>
        )}
      </Section>
      {canChangeState && !gone && (
        <label className="flex items-center gap-2">
          <span className="text-ink-dim">Set state</span>
          <select value="" onChange={(e) => { if (e.target.value) onSetStatus(a.agent_id, e.target.value); }}
            aria-label={`Set state for ${a.full_name || a.agent_id}`} className="input-sm text-xs">
            <option value="">Choose…</option>
            <option value="Available">Available</option>
            <option value="On Break">On Break</option>
            <option value="Logged Out">Logged Out</option>
          </select>
        </label>
      )}
      <p className="text-xs text-ink-faint">Actions follow your role's permissions and are recorded in the Activity Log.</p>
    </>
  );
}

export function CallDetail({ c, agent, slaSeconds, breached, gone, onOpenAgent, ...actions }) {
  const connected = c.state === 'Connected';
  const cc = agent?.current_call?.call_uuid === c.uuid ? agent.current_call : null;
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge status={c.state} />
        {c.state === 'Waiting' && (breached
          ? <span className="text-xs font-semibold text-status-error">Over target</span>
          : <span className="text-xs text-ink-dim">Within target</span>)}
      </div>
      <Rows items={[
        ['Queue', c.queue ? `${c.queue}${slaSeconds != null ? ` (target ${slaSeconds} s)` : ''}` : '—'],
        [connected ? 'Talk time' : c.state === 'Ringing' ? 'Ringing for' : 'Waiting', <b className="tabular-nums"><Elapsed since={c._durAt} /></b>],
        connected && c._waitAt != null && ['In queue since', <span className="tabular-nums"><Elapsed since={c._waitAt} /> ago</span>],
        ['Agent', c.agent_name || c.agent_ext ? (
          agent ? <button type="button" className={linkBtn} onClick={() => onOpenAgent(agent.agent_id)}>{c.agent_name || agent.full_name}{c.agent_ext ? ` · Ext ${c.agent_ext}` : ''}</button>
            : `${c.agent_name || ''}${c.agent_ext ? ` · Ext ${c.agent_ext}` : ''}`
        ) : <span className="text-ink-faint">Not offered yet</span>],
      ]} />
      {!gone && connected && <CallActions agent={agent} cc={cc} {...actions} />}
      <p className="text-xs text-ink-faint">From here you can listen to a call (then whisper or barge) or end a stuck call. Transfer and pick-up are not available.</p>
    </>
  );
}
