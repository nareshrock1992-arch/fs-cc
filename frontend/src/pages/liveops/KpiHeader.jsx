import { useEffect, useRef, useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { fmtDur } from './format.js';
import { KPI_TILES } from './kpis.js';

// KPI strip (LO-2, regrouped in LO-6a): the figures a supervisor reads first, for the queues in scope.
// Two groups so live and daily figures are never confused: NOW (live) and TODAY (the business day).
// The supervisor chooses which figures are shown (saved per user in this browser). Formulas are unchanged.
// When the feed is stale or disconnected the values are greyed and say how old they are ("as of …").
export function Metric({ id, label, value, sub, tone = 'default', title, asOf }) {
  const color = asOf ? 'text-ink-dim'
    : { default: 'text-ink', bad: 'text-status-error', warn: 'text-status-ringing', good: 'text-status-available' }[tone];
  return (
    <div data-kpi={id} className="flex-1 min-w-[8rem] px-3.5 py-2 border-r border-border last:border-r-0" title={title}>
      <div className="text-[0.6875rem] font-medium text-ink-dim whitespace-nowrap">{label}</div>
      <div className={`text-xl font-semibold tabular-nums leading-tight ${color}`}>{value}</div>
      {asOf
        ? <div className="text-xs text-ink-faint whitespace-nowrap tabular-nums">as of {asOf} ago</div>
        : sub != null && <div className="text-[0.6875rem] text-ink-faint whitespace-nowrap truncate">{sub}</div>}
    </div>
  );
}

const DOT = { onCall: 'bg-status-oncall', ringing: 'bg-status-ringing', onBreak: 'bg-status-onbreak', offline: 'bg-status-loggedout' };

/** Every tile's label, value, sub line and tone from the page's figures (same formulas as before LO-6a). */
export function kpiTiles({ k, sl, avgWait, abandoned, offered, answered, activeCalls }) {
  const pct = (n, d) => (d ? `${Math.round((n / d) * 1000) / 10}%` : null);
  return {
    waiting: { label: 'Waiting', value: k.waiting, tone: k.waiting ? 'warn' : 'default',
      sub: k.slaBreached ? `${k.slaBreached} over target` : k.waiting ? 'in queue' : 'none' },
    longest: { label: 'Longest wait', value: k.waiting ? fmtDur(k.longestWait) : '—', tone: k.slaBreached ? 'bad' : 'default' },
    agents: { label: 'Agents available', value: k.available, tone: k.waiting && !k.available ? 'bad' : 'default',
      sub: (
        <span className="inline-flex items-center gap-2">
          {[['onCall', 'on call'], ['ringing', 'ringing'], ['onBreak', 'break'], ['offline', 'offline']].map(([f, l], i) => (
            <span key={f} className="inline-flex items-center gap-1">
              {i > 0 && <span className="sr-only">, </span>}
              <span className={`h-1.5 w-1.5 rounded-full ${DOT[f]}`} aria-hidden="true" /><b className="font-semibold text-ink-dim">{k[f]}</b> {l}
            </span>
          ))}
        </span>
      ) },
    active: { label: 'Active calls', value: activeCalls, sub: 'talking now' },
    sl: { label: 'Service level', value: sl == null ? '—' : `${sl}%`,
      tone: sl == null ? 'default' : sl >= 80 ? 'good' : sl >= 60 ? 'warn' : 'bad',
      sub: sl == null ? 'no calls yet' : 'answered within target',
      title: "Calls answered within each queue's service level target ÷ (answered + abandoned), today" },
    avgwait: { label: 'Avg wait', value: avgWait == null ? '—' : fmtDur(avgWait), sub: 'answered calls' },
    answered: { label: 'Answered', value: answered ?? '—', sub: offered == null ? null : `of ${offered} offered` },
    abandoned: { label: 'Abandoned', value: abandoned ?? '—', tone: abandoned ? 'warn' : 'default',
      sub: abandoned == null ? null : (pct(abandoned, offered) ? `${pct(abandoned, offered)} of calls` : 'no calls yet') },
    offered: { label: 'Offered', value: offered ?? '—', sub: 'calls today' },
  };
}

function ChooseFigures({ tiles, onChange }) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef(null);
  const popRef = useRef(null);
  const close = (focus = true) => { setOpen(false); if (focus) btnRef.current?.focus(); };
  useEffect(() => {
    if (!open) return undefined;
    popRef.current?.querySelector('input:not(:disabled)')?.focus();
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
    const onDown = (e) => { if (!popRef.current?.contains(e.target) && !btnRef.current?.contains(e.target)) close(false); };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('mousedown', onDown); };
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const toggle = (id) => onChange(tiles.includes(id) ? tiles.filter((t) => t !== id) : [...tiles, id]);
  return (
    <div className="relative self-start">
      <button ref={btnRef} type="button" onClick={() => (open ? close() : setOpen(true))}
        aria-haspopup="dialog" aria-expanded={open} aria-label="Choose figures" title="Choose figures"
        className="h-8 w-8 inline-flex items-center justify-center rounded-md border border-border bg-surface text-ink-dim hover:bg-surface-2 hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50">
        <SlidersHorizontal size={14} aria-hidden="true" />
      </button>
      {open && (
        <div ref={popRef} role="dialog" aria-label="Choose figures"
          className="card absolute right-0 top-full mt-1 z-30 w-60 p-3 space-y-3 shadow-lg">
          {[['now', 'Now — live'], ['today', 'Today']].map(([g, title]) => (
            <fieldset key={g} className="space-y-1">
              <legend className="text-xs font-semibold text-ink-dim mb-1">{title}</legend>
              {KPI_TILES.filter(([, grp]) => grp === g).map(([id, , label]) => {
                const on = tiles.includes(id);
                const last = on && tiles.length === 1;
                return (
                  <label key={id} className={`flex items-center gap-2 text-sm ${last ? 'text-ink-faint' : 'text-ink cursor-pointer'}`}>
                    <input type="checkbox" checked={on} disabled={last} onChange={() => toggle(id)} />
                    {label}
                  </label>
                );
              })}
            </fieldset>
          ))}
          <p className="text-xs text-ink-faint">Saved in this browser. At least one figure stays on.</p>
        </div>
      )}
    </div>
  );
}

export default function KpiHeader({ tiles, figures, asOf, scoped, onTiles }) {
  const all = kpiTiles(figures);
  const group = (g) => KPI_TILES.filter(([id, grp]) => grp === g && tiles.includes(id));
  const box = (g, label, aria) => {
    const list = group(g);
    if (!list.length) return null;
    return (
      <div role="group" aria-label={aria} className="card flex min-w-0 overflow-hidden" style={{ flex: `${list.length} 1 0%` }}>
        <div aria-hidden="true"
          className="shrink-0 flex items-center justify-center px-1 border-r border-border text-[0.625rem] font-bold tracking-wider text-ink-faint [writing-mode:vertical-rl] rotate-180">
          {label}
        </div>
        <div className="flex flex-wrap flex-1 min-w-0">
          {list.map(([id]) => <Metric key={id} id={id} asOf={asOf} {...all[id]} />)}
        </div>
      </div>
    );
  };
  return (
    <section id="lo-kpis" aria-label={scoped ? 'Health of the queues in scope' : 'Contact center health'}
      className="flex flex-wrap items-stretch gap-2">
      {box('now', 'NOW', 'Now — live figures')}
      {box('today', 'TODAY', 'Today — figures for the business day')}
      <ChooseFigures tiles={tiles} onChange={onTiles} />
    </section>
  );
}

/** Collapsed KPI strip (LO-6a): the four figures that matter most, in one line of the command bar. */
export function KpiSummary({ f, asOf }) {
  const { k } = f;
  const parts = [
    [`${k.waiting} waiting`, k.slaBreached ? 'text-status-error' : k.waiting ? 'text-status-ringing' : ''],
    [k.waiting ? `longest ${fmtDur(k.longestWait)}` : null, k.slaBreached ? 'text-status-error' : ''],
    [f.sl == null ? null : `service level ${f.sl}%`, ''],
    [`${k.available} available`, k.waiting && !k.available ? 'text-status-error' : ''],
  ].filter(([t]) => t);
  return (
    <div role="group" aria-label="KPIs" data-testid="kpi-summary"
      className={`shrink-0 -mt-1 text-xs tabular-nums truncate ${asOf ? 'text-ink-faint' : 'text-ink-dim'}`}>
      {parts.map(([t, c], i) => (
        // eslint-disable-next-line react/no-array-index-key -- fixed four-part line
        <span key={i}>{i > 0 && <span aria-hidden="true"> · </span>}<b className={`font-semibold ${asOf ? '' : c}`}>{t}</b></span>
      ))}
      {asOf && <span> (as of {asOf} ago)</span>}
    </div>
  );
}
