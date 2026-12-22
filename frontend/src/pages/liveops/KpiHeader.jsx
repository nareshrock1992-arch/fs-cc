import { useEffect, useRef, useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { fmtDur } from './format.js';
import { KPI_TILES } from './kpis.js';

// KPI strip (LO-2, regrouped in LO-6a): the figures a supervisor reads first, for the queues in scope.
// Two groups so live and daily figures are never confused: NOW (live) and TODAY (the business day).
// The supervisor chooses which figures are shown (saved per user in this browser). Formulas are unchanged.
// When the feed is stale or disconnected the values are greyed and say how old they are ("as of …").
// Width of each tile relative to the others (LO-6 mockup): the Agents bar needs room for its five counts,
// so the NOW group ends up wider than TODAY.
export const TILE_WEIGHT = { agents: 3 };
const weight = (id) => TILE_WEIGHT[id] || 1;

export function Metric({ id, label, value, sub, tone = 'default', title, asOf, body }) {
  const color = asOf ? 'text-ink-dim'
    : { default: 'text-ink', bad: 'text-status-error', warn: 'text-status-ringing', good: 'text-status-available' }[tone];
  // Without an id (Dashboard): the tile exactly as before LO-6a. With an id: a weighted Live Ops strip tile.
  if (!id) {
    return (
      <div className="bg-surface px-4 py-2.5 min-w-0 last:col-span-2 sm:last:col-span-2 xl:last:col-span-1" title={title}>
        <div className="text-[0.6875rem] font-medium text-ink-dim whitespace-nowrap">{label}</div>
        <div className={`text-xl font-semibold tabular-nums leading-tight ${color}`}>{value}</div>
        {asOf
          ? <div className="text-xs text-ink-faint whitespace-nowrap tabular-nums">as of {asOf} ago</div>
          : sub && <div className="text-[0.6875rem] text-ink-faint whitespace-nowrap">{sub}</div>}
      </div>
    );
  }
  return (
    <div data-kpi={id} style={{ flex: `${weight(id)} 1 0%` }}
      className={`${id === 'agents' ? 'min-w-[15rem]' : 'min-w-[6.5rem]'} px-3 py-2 border-r border-border last:border-r-0`} title={title}>
      <div className="text-[0.6875rem] font-medium text-ink-dim whitespace-nowrap">
        {label}{body && asOf && <span className="font-normal text-ink-faint tabular-nums"> · as of {asOf} ago</span>}
      </div>
      {body ? body(asOf) : <div className={`text-xl font-semibold tabular-nums leading-tight ${color}`}>{value}</div>}
      {body ? null : asOf
        ? <div className="text-xs text-ink-faint whitespace-nowrap tabular-nums">as of {asOf} ago</div>
        : sub != null && <div className="text-[0.6875rem] text-ink-faint whitespace-nowrap truncate">{sub}</div>}
    </div>
  );
}

const AGENT_PARTS = [
  ['available', 'available', 'bg-status-available'],
  ['onCall', 'on call', 'bg-status-oncall'],
  ['ringing', 'ringing', 'bg-status-ringing'],
  ['onBreak', 'break', 'bg-status-onbreak'],
  ['offline', 'offline', 'bg-status-loggedout'],
];

/** Agents tile (LO-6 design): one bar split by state, and the five counts under it. */
function AgentsBar({ k, asOf }) {
  const total = AGENT_PARTS.reduce((n, [f]) => n + (k[f] || 0), 0);
  const short = k.waiting && !k.available; // callers waiting and nobody free
  return (
    <>
      <div className={`flex h-2 my-1.5 rounded overflow-hidden bg-surface-2 ${asOf ? 'opacity-40' : ''}`} aria-hidden="true">
        {total > 0 && AGENT_PARTS.map(([f, , bg]) => (k[f] ? <i key={f} className={`block h-full ${bg}`} style={{ width: `${(k[f] / total) * 100}%` }} /> : null))}
      </div>
      {/* Same order as the bar, so the colours read left to right (LO-6 mockup: no extra dots). */}
      <div className={`flex flex-wrap gap-x-2 text-[0.6875rem] whitespace-nowrap tabular-nums ${asOf ? 'text-ink-faint' : 'text-ink-dim'}`}>
        {AGENT_PARTS.map(([f, l], i) => (
          <span key={f}>
            {i > 0 && <span className="sr-only">, </span>}
            <b className={`font-semibold ${asOf ? '' : f === 'available' && short ? 'text-status-error' : 'text-ink'}`}>{k[f]}</b> {l}
          </span>
        ))}
      </div>
    </>
  );
}

/** Every tile's label, value, sub line and tone from the page's figures (same formulas as before LO-6a). */
export function kpiTiles({ k, sl, avgWait, abandoned, offered, answered, activeCalls }) {
  const pct = (n, d) => (d ? `${Math.round((n / d) * 1000) / 10}%` : null);
  return {
    waiting: { label: 'Waiting', value: k.waiting, tone: k.waiting ? 'warn' : 'default',
      sub: k.slaBreached ? `${k.slaBreached} over target` : k.waiting ? 'in queue' : 'none' },
    longest: { label: 'Longest wait', value: k.waiting ? fmtDur(k.longestWait) : '—', tone: k.slaBreached ? 'bad' : 'default' },
    // No big number: the bar and its five counts are the value (red "available" when callers wait and nobody is free).
    agents: { label: 'Agents', body: (asOf) => <AgentsBar k={k} asOf={asOf} /> },
    active: { label: 'Active calls', value: activeCalls, sub: 'talking now' },
    sl: { label: 'Service level', value: sl == null ? '—' : `${sl}%`,
      tone: sl == null ? 'default' : sl >= 80 ? 'good' : sl >= 60 ? 'warn' : 'bad',
      sub: sl == null ? 'no calls yet' : 'within target',
      title: "Calls answered within each queue's service level target ÷ (answered + abandoned), today" },
    avgwait: { label: 'Avg wait', value: avgWait == null ? '—' : fmtDur(avgWait), sub: 'answered calls' },
    answered: { label: 'Answered', value: answered ?? '—', sub: offered == null ? null : `of ${offered} offered` },
    abandoned: { label: 'Abandoned', value: abandoned ?? '—', tone: abandoned ? 'warn' : 'default',
      sub: abandoned == null ? null : (pct(abandoned, offered) ? `${pct(abandoned, offered)} of calls` : 'no calls yet') },
    offered: { label: 'Offered', value: offered ?? '—', sub: 'calls today' },
  };
}

/** Choose figures: joined to the KPIs button in the command bar (LO-6 design), only while the strip is shown. */
export function ChooseFigures({ tiles, onChange }) {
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
    <div className="relative">
      <button ref={btnRef} type="button" onClick={() => (open ? close() : setOpen(true))}
        aria-haspopup="dialog" aria-expanded={open} aria-label="Choose figures" title="Choose figures"
        className="relative focus:z-10 h-8 w-8 -ml-px inline-flex items-center justify-center rounded-r-md border border-border-strong bg-surface text-ink-dim hover:bg-surface-2 hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50">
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

export default function KpiHeader({ tiles, figures, asOf, scoped }) {
  const all = kpiTiles(figures);
  const group = (g) => KPI_TILES.filter(([id, grp]) => grp === g && tiles.includes(id));
  const box = (g, label, aria) => {
    const list = group(g);
    if (!list.length) return null;
    return (
      <div role="group" aria-label={aria} className="card flex min-w-0 overflow-hidden"
        style={{ flex: `${list.reduce((n, [id]) => n + weight(id), 0)} 1 0%` }}>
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
    </section>
  );
}

/** Collapsed KPI strip (LO-6a): the four figures that matter most, inside the command bar (LO-6 design). */
export function KpiSummary({ f, asOf }) {
  const { k } = f;
  const parts = [
    [`${k.waiting} waiting`, k.slaBreached ? 'text-status-error' : k.waiting ? 'text-status-ringing' : ''],
    [k.waiting ? `longest ${fmtDur(k.longestWait)}` : null, k.slaBreached ? 'text-status-error' : ''],
    [f.sl == null ? null : `SL today ${f.sl}%`, ''],
    [`${k.available} available`, k.waiting && !k.available ? 'text-status-error' : ''],
  ].filter(([t]) => t);
  const text = parts.map(([t]) => t).join(' · ') + (asOf ? ` (as of ${asOf} ago)` : '');
  return (
    <div role="group" aria-label="KPIs" data-testid="kpi-summary" title={text}
      className={`flex-1 min-w-[10rem] text-xs tabular-nums whitespace-nowrap truncate ${asOf ? 'text-ink-faint' : 'text-ink-dim'}`}>
      <span aria-hidden="true">· </span>
      {parts.map(([t, c], i) => (
        // eslint-disable-next-line react/no-array-index-key -- fixed four-part line
        <span key={i}>{i > 0 && <span aria-hidden="true"> · </span>}<b className={`font-semibold ${asOf ? '' : c}`}>{t}</b></span>
      ))}
      {asOf && <span> (as of {asOf} ago)</span>}
    </div>
  );
}
