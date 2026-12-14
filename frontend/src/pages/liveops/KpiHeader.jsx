import { fmtDur } from './format.js';

// KPI header (LO-2): the 7 figures a supervisor reads first, for the queues in scope.
// When the feed is stale or disconnected the values are greyed and say how old they are ("as of …").
export function Metric({ label, value, sub, tone = 'default', title, asOf }) {
  const color = asOf ? 'text-ink-dim'
    : { default: 'text-ink', bad: 'text-status-error', warn: 'text-status-ringing', good: 'text-status-available' }[tone];
  return (
    <div className="bg-surface px-4 py-2.5 min-w-0 last:col-span-2 sm:last:col-span-2 xl:last:col-span-1" title={title}>
      <div className="text-[0.6875rem] font-medium text-ink-dim whitespace-nowrap">{label}</div>
      <div className={`text-xl font-semibold tabular-nums leading-tight ${color}`}>{value}</div>
      {asOf
        ? <div className="text-[0.6875rem] text-ink-faint whitespace-nowrap tabular-nums">as of {asOf} ago</div>
        : sub && <div className="text-[0.6875rem] text-ink-faint whitespace-nowrap">{sub}</div>}
    </div>
  );
}

export default function KpiHeader({ k, sl, avgWait, abandoned, offered, activeCalls, asOf, scoped }) {
  return (
    <section aria-label={scoped ? 'Health of the queues in scope' : 'Contact center health'}
      className="card overflow-hidden grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-7 gap-px bg-border">
      <Metric asOf={asOf} label="Waiting" value={k.waiting} tone={k.waiting ? 'warn' : 'default'}
        sub={k.slaBreached ? `${k.slaBreached} over target` : k.waiting ? 'in queue' : 'none'} />
      <Metric asOf={asOf} label="Longest wait" value={k.waiting ? fmtDur(k.longestWait) : '—'} tone={k.slaBreached ? 'bad' : 'default'} />
      <Metric asOf={asOf} label="Service level today" value={sl == null ? '—' : `${sl}%`}
        tone={sl == null ? 'default' : sl >= 80 ? 'good' : sl >= 60 ? 'warn' : 'bad'}
        sub={sl == null ? 'no calls yet' : 'answered within target'}
        title="Calls answered within each queue's service level target ÷ (answered + abandoned), today" />
      <Metric asOf={asOf} label="Avg wait today" value={avgWait == null ? '—' : fmtDur(avgWait)} sub="answered calls" />
      <Metric asOf={asOf} label="Calls today" value={offered ?? '—'}
        sub={abandoned == null ? null : `${abandoned} abandoned`} tone={abandoned ? 'warn' : 'default'} />
      <Metric asOf={asOf} label="Active calls" value={activeCalls} sub="talking now" />
      <Metric asOf={asOf} label="Agents available" value={k.available} tone={k.waiting && !k.available ? 'bad' : 'default'}
        sub={`${k.onCall} on call · ${k.onBreak} break`} />
    </section>
  );
}
