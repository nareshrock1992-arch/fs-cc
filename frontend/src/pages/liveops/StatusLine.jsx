import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, WifiOff } from 'lucide-react';
import { fmtDur } from './format.js';

// Status (LO-2; compact command-bar form in LO-6a): is the data live, and does anything need attention?
// Feed health keeps its own box. Alerts are one button that opens the full list (grouped critical / warnings);
// a queue or agent alert opens that item's detail panel. Feed alerts (FreeSWITCH, stale) are already said by the
// feed box, so they are not counted twice.
const FEED_IDS = new Set(['esl', 'stale']);

function AlertsMenu({ alerts, onOpen, onShowAll }) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef(null);
  const popRef = useRef(null);
  const crit = alerts.filter((a) => a.sev === 'critical');
  const warn = alerts.filter((a) => a.sev !== 'critical');
  const close = (focus = true) => { setOpen(false); if (focus) btnRef.current?.focus(); };
  // Every alert cleared while the menu was open: close it (it must not pop open again with the next alert).
  useEffect(() => { if (!alerts.length) setOpen(false); }, [alerts.length]);
  useEffect(() => {
    if (!open) return undefined;
    popRef.current?.querySelector('button')?.focus();
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
    const onDown = (e) => { if (!popRef.current?.contains(e.target) && !btnRef.current?.contains(e.target)) close(false); };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('mousedown', onDown); };
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const box = 'h-8 inline-flex items-center gap-1.5 px-2.5 rounded-md border text-sm whitespace-nowrap focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50';
  if (!alerts.length) {
    return (
      <span className={`${box} border-border bg-surface text-ink-dim`}>
        <CheckCircle2 size={14} className="text-status-available" aria-hidden="true" /> No critical alerts
      </span>
    );
  }
  const words = [
    crit.length ? `${crit.length} critical` : 'No critical alerts',
    warn.length ? `${warn.length} warning${warn.length === 1 ? '' : 's'}` : null,
  ].filter(Boolean).join(' · ');
  const item = (a) => {
    const body = (
      <>
        <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${a.sev === 'critical' ? 'bg-status-error' : 'bg-status-ringing'}`} aria-hidden="true" />
        <span className="min-w-0">
          <span className="block text-sm text-ink">{a.title}</span>
          <span className="block text-xs text-ink-faint">{a.detail}</span>
        </span>
      </>
    );
    return (
      <li key={a.id}>
        {a.target ? (
          <button type="button" onClick={() => { close(true); onOpen(a.target); }}
            className="w-full flex gap-2.5 px-3 py-2 text-left hover:bg-surface-2 focus:outline-none focus-visible:bg-surface-2">
            {body}
          </button>
        ) : <div className="flex gap-2.5 px-3 py-2">{body}</div>}
      </li>
    );
  };
  return (
    <div className="relative min-w-0">
      {/* Critical alerts are announced: a short live message, kept apart from the button so the button is not re-read. */}
      <span role="alert" data-testid="critical-announce" className="sr-only">
        {crit.length ? `${crit.length} critical alert${crit.length === 1 ? '' : 's'}` : ''}
      </span>
      <button ref={btnRef} type="button" onClick={() => (open ? close() : setOpen(true))}
        aria-haspopup="dialog" aria-expanded={open} data-testid="alerts-button"
        className={`${box} font-semibold ${crit.length
          ? 'border-status-error/35 bg-status-error/[0.06] text-status-error'
          : 'border-status-ringing/35 bg-status-ringing/[0.06] text-status-ringing'}`}>
        <AlertTriangle size={14} aria-hidden="true" /> {words}
        <ChevronDown size={13} className={`opacity-70 ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
      </button>
      {open && (
        <div ref={popRef} role="dialog" aria-label="Alerts"
          className="card absolute left-0 top-full mt-1 z-30 w-[24rem] max-w-[calc(100vw-2rem)] shadow-lg overflow-hidden">
          <div className="max-h-[60vh] overflow-auto">
          {[['Critical', crit], ['Warnings', warn]].map(([title, list]) => list.length > 0 && (
            <section key={title} aria-label={title}>
              <h3 className="px-3 py-1.5 text-[0.6875rem] font-semibold uppercase tracking-wide text-ink-faint border-b border-border bg-surface-2">
                {title} ({list.length})
              </h3>
              <ul className="divide-y divide-border border-b border-border">{list.map(item)}</ul>
            </section>
          ))}
          </div>
          <div className="px-3 py-2 text-right">
            <button type="button" onClick={() => { close(false); onShowAll(); }}
              className="text-xs font-medium text-primary hover:underline">See all in Overview</button>
          </div>
        </div>
      )}
    </div>
  );
}

export default function StatusLine({ health, lastOk, alerts, onShowAlerts, onOpenAlert }) {
  const ago = lastOk ? Math.max(0, Math.floor((Date.now() - lastOk) / 1000)) : null;
  const shown = alerts.filter((a) => !FEED_IDS.has(a.id));

  const box = 'h-8 inline-flex items-center gap-2 px-2.5 rounded-md border text-sm whitespace-nowrap';
  let feed;
  if (health === 'disconnected') {
    feed = (
      <div role="status" title="FreeSWITCH not connected — live call and agent data cannot be updated"
        className={`${box} font-semibold text-status-error border-status-error/35 bg-status-error/[0.06]`}>
        <WifiOff size={14} aria-hidden="true" /> Disconnected
        <span className="sr-only">: FreeSWITCH not connected</span>
      </div>
    );
  } else if (health === 'stale') {
    feed = (
      <div role="status" className={`${box} font-semibold text-status-ringing border-status-ringing/35 bg-status-ringing/[0.06]`}>
        <AlertTriangle size={14} aria-hidden="true" /> Stale — reconnecting
        {ago != null && <span aria-live="off" className="font-normal tabular-nums text-ink-dim">· last update {fmtDur(ago)} ago</span>}
      </div>
    );
  } else {
    feed = (
      <div role="status" className={`${box} border-border bg-surface font-semibold text-status-available`}>
        <span className="h-2 w-2 rounded-full bg-status-available" aria-hidden="true" /> Live
        {ago != null && <span aria-live="off" className="font-normal tabular-nums text-ink-faint">· updated {fmtDur(ago)} ago</span>}
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="status-line">
      {feed}
      <AlertsMenu alerts={shown} onOpen={onOpenAlert} onShowAll={onShowAlerts} />
    </div>
  );
}
