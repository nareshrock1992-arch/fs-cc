import { AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid, Legend } from 'recharts';
import Panel from '../../components/Panel.jsx';
import EmptyState from '../../components/EmptyState.jsx';
import HoursBadge from '../../components/HoursBadge.jsx';
import { useMemo } from 'react';
import { fmtDur } from './format.js';
import { fillHours } from './model.js';
import { hourIn, useBusinessZone } from '../../lib/format.js';
import { SERIES, liveOpsChartStyle } from '../../ui/chartTheme.js';

export { fmtDur }; // kept for existing importers (Dashboard)
export { Metric } from './KpiHeader.jsx'; // moved in LO-2; Dashboard still imports it from here

// ── Queue performance ────────────────────────────────────────────────────────
const HEALTH = {
  critical: { dot: 'bg-status-error', label: 'Critical' },
  warning:  { dot: 'bg-status-ringing', label: 'Attention' },
  ok:       { dot: 'bg-status-available', label: 'Healthy' },
  idle:     { dot: 'bg-status-loggedout', label: 'No agents' },
  closed:   { dot: 'bg-ink-faint', label: 'Closed' },
};

// checked/onCheck (LO-3 Queues tab): tick queues to focus the screen on them. onSelect is optional.
export function QueuePerformance({ rows, selected, onSelect, hours = {}, checked, onCheck, title = 'Queue performance', fill = false,
  count, action, footer, emptyTitle = 'No queue statistics', emptyBody = 'queue figures appear once the statistics load' }) {
  return (
    <Panel title={title} eyebrow="Live + today" count={count ?? rows.length} noPad action={action} fill={fill}>
      {rows.length === 0 ? (
        <EmptyState compact title={emptyTitle} body={emptyBody} />
      ) : (
        <div className={`overflow-auto ${fill ? 'tall:flex-1 tall:min-h-0' : ''}`}>
          <table className="data-table" style={{ minWidth: 640 }}>
            <thead className="sticky top-0 z-10">
              <tr>
                {onCheck && <th scope="col" className="th w-8"><span className="sr-only">Select</span></th>}
                {['Queue', 'Waiting', 'Longest', 'Service level', 'Calls / abandoned', 'Agents avail / in', 'Health'].map((h) => (
                  <th key={h} scope="col" className="th">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((q) => {
                const h = HEALTH[q.health];
                const active = selected === q.name;
                const tick = checked?.has(q.name);
                return (
                  <tr key={q.name} className={`tr-row ${onSelect ? 'cursor-pointer' : ''} ${active || tick ? 'bg-primary/5' : ''}`}
                    onClick={onSelect ? (e) => { if (!e.target.closest('button,input,label,a')) onSelect(q.name); } : undefined}
                    title={onSelect ? `Details for ${q.display}` : undefined}>
                    {onCheck && (
                      <td className="td w-8">
                        <input type="checkbox" checked={!!tick} onChange={() => onCheck(q.name)} aria-label={`Select ${q.display}`} />
                      </td>
                    )}
                    <td className="td font-medium">
                      {onSelect ? (
                        <button type="button" onClick={() => onSelect(q.name)} aria-label={`Details for ${q.display}`}
                          className="text-left hover:underline rounded-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50">{q.display}</button>
                      ) : q.display}
                      {hours[q.name] && <span className="ml-2 align-middle" data-testid="queue-hours-badge"><HoursBadge now={hours[q.name]} /></span>}
                    </td>
                    <td className={`td tabular-nums font-semibold ${q.waiting ? 'text-status-ringing' : 'text-ink-dim'}`}>{q.waiting}</td>
                    <td className={`td tabular-nums ${q.breached ? 'text-status-error font-semibold' : ''}`}>{fmtDur(q.longest)}</td>
                    <td className="td tabular-nums whitespace-nowrap">
                      {q.sl == null ? <span className="text-ink-faint">—</span> : `${Math.round(q.sl)}%`}
                      {q.slaSeconds != null && <span className="ml-1 text-[0.6875rem] text-ink-faint">≤{q.slaSeconds}s</span>}
                    </td>
                    <td className="td tabular-nums">{q.offered}<span className="text-ink-faint"> / {q.abandoned}</span></td>
                    <td className={`td tabular-nums ${q.waiting && !q.available ? 'text-status-error font-semibold' : ''}`}>
                      {q.available}<span className="text-ink-faint"> / {q.loggedIn}</span>
                    </td>
                    <td className="td whitespace-nowrap">
                      <span className="inline-flex items-center gap-1.5 text-xs">
                        <span className={`h-2 w-2 rounded-full ${h.dot}`} aria-hidden="true" />{h.label}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {footer}
    </Panel>
  );
}

// ── Alerts ───────────────────────────────────────────────────────────────────
export function AlertsPanel({ alerts }) {
  return (
    <Panel title="Alerts" count={alerts.length} className="flex flex-col">
      {alerts.length === 0 ? (
        <p className="flex items-center gap-2 text-sm text-ink-dim">
          <CheckCircle2 size={16} className="text-status-available" aria-hidden="true" /> No active alerts
        </p>
      ) : (
        <ul className="space-y-2" aria-label="Active alerts">
          {alerts.map((a) => (
            <li key={a.id} className={`flex gap-2 rounded-md border px-2.5 py-2 text-sm
              ${a.sev === 'critical' ? 'border-status-error/30 bg-status-error/[0.06]' : 'border-status-ringing/30 bg-status-ringing/[0.06]'}`}>
              {a.sev === 'critical'
                ? <AlertTriangle size={16} className="mt-0.5 shrink-0 text-status-error" aria-hidden="true" />
                : <Info size={16} className="mt-0.5 shrink-0 text-status-ringing" aria-hidden="true" />}
              <div className="min-w-0">
                <div className="font-medium text-ink">{a.title}</div>
                <div className="text-xs text-ink-dim">{a.detail}</div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

// ── Calls by hour (today) ────────────────────────────────────────────────────
export function CallsByHour({ data: rows, failed, scoped = false }) {
  // Quiet hours shown as 0 (no row = no calls) so the time axis is true; up to the current business hour.
  const zone = useBusinessZone();
  const nowHour = zone.business ? hourIn(Date.now(), zone.tz) : null;
  const data = useMemo(() => fillHours(rows, nowHour), [rows, nowHour]);
  const total = (data || []).reduce((s, r) => s + (r.offered || 0), 0);
  return (
    <Panel title="Calls by hour" eyebrow={scoped ? 'Today · all queues' : 'Today'}>
      {failed ? (
        <EmptyState compact tone="warn" title="Hourly figures unavailable" body="retrying with the next refresh" />
      ) : !total ? (
        <EmptyState compact title="No calls today yet" body="offered, answered and abandoned calls appear per hour" />
      ) : (
        <div className="h-48" role="img" aria-label={`Calls by hour today: ${total} offered`}>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={data} margin={{ top: 4, right: 8, left: -18, bottom: 0 }} maxBarSize={36}>
              <CartesianGrid vertical={false} stroke={liveOpsChartStyle.grid} />
              <XAxis dataKey="hour" tick={{ fontSize: 11 }} tickLine={false} axisLine={false} />
              <YAxis allowDecimals={false} tick={{ fontSize: 11 }} tickLine={false} axisLine={false} />
              <Tooltip cursor={{ fill: liveOpsChartStyle.cursor }} />
              <Legend iconType="square" iconSize={8} wrapperStyle={{ fontSize: 11 }} />
              <Bar dataKey="answered" name="Answered" stackId="c" fill={SERIES.liveOps.answered} />
              <Bar dataKey="abandoned" name="Abandoned" stackId="c" fill={SERIES.liveOps.abandoned} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}
    </Panel>
  );
}

// ── Agent overview: one stacked bar + legend (no decorative donut) ───────────
const STATE_COLOR = {
  Idle: 'bg-status-available', 'On Call': 'bg-status-oncall', Ringing: 'bg-status-ringing',
  'On Break': 'bg-status-onbreak', Offline: 'bg-status-loggedout', Other: 'bg-ink-faint',
};

export function AgentOverview({ counts, onPick }) {
  const total = counts.reduce((s, c) => s + c.n, 0);
  return (
    <Panel title="Agents" count={total}>
      {!total ? (
        <EmptyState compact title="No agents configured" />
      ) : (
        <>
          <div className="flex h-3 w-full overflow-hidden rounded-sm bg-surface-2" aria-hidden="true">
            {counts.filter((c) => c.n).map((c) => (
              <div key={c.state} className={STATE_COLOR[c.state]} style={{ width: `${(100 * c.n) / total}%` }} />
            ))}
          </div>
          <ul className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5 text-sm">
            {counts.map((c) => (
              <li key={c.state}>
                <button type="button" onClick={() => onPick(c.state)} className="flex w-full items-center gap-2 rounded px-1 hover:bg-surface-2">
                  <span className={`h-2.5 w-2.5 rounded-sm ${STATE_COLOR[c.state]}`} aria-hidden="true" />
                  <span className="text-ink-dim">{c.label}</span>
                  <span className="ml-auto font-semibold tabular-nums">{c.n}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </Panel>
  );
}
