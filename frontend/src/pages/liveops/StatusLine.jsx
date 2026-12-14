import { AlertTriangle, CheckCircle2, WifiOff } from 'lucide-react';
import { fmtDur } from './format.js';

// Status line (LO-2): is the data live, and is anything critical right now?
// Shows the first 2 critical alerts by name; the rest are one click away in the Alerts panel.
export default function StatusLine({ health, lastOk, alerts, onShowAlerts }) {
  const ago = lastOk ? Math.max(0, Math.floor((Date.now() - lastOk) / 1000)) : null;
  // The feed's own alert is already said by the health box.
  const crit = alerts.filter((a) => a.sev === 'critical' && a.id !== 'esl');
  const more = crit.length - 2;

  const box = 'card flex items-center gap-2 h-9 px-3 text-sm whitespace-nowrap';
  let feed;
  if (health === 'disconnected') {
    feed = (
      <div role="status" className={`${box} font-semibold text-status-error border-status-error/35 bg-status-error/[0.06]`}>
        <WifiOff size={14} aria-hidden="true" /> Disconnected
        <span className="hidden md:inline font-normal text-ink-dim">· FreeSWITCH not connected</span>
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
      <div role="status" className={`${box} font-semibold text-status-available`}>
        <span className="h-2 w-2 rounded-full bg-status-available" aria-hidden="true" /> Live
        {ago != null && <span aria-live="off" className="font-normal tabular-nums text-ink-faint">· updated {fmtDur(ago)} ago</span>}
      </div>
    );
  }

  return (
    <div className="flex flex-wrap gap-2" data-testid="status-line">
      {feed}
      {crit.length === 0 ? (
        <div className={`${box} flex-1 min-w-0 text-ink-dim`}>
          <CheckCircle2 size={14} className="text-status-available" aria-hidden="true" /> No critical alerts
        </div>
      ) : (
        <div role="alert" aria-label="Critical alerts"
          className="flex-1 min-w-0 flex items-center gap-2 h-9 px-3 rounded-md border border-status-error/35
                     bg-status-error/[0.06] text-sm text-status-error whitespace-nowrap overflow-hidden">
          <AlertTriangle size={14} className="shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate">
            {crit.slice(0, 2).map((a, i) => (
              <span key={a.id}>
                {i > 0 && <span className="text-ink-faint px-2" aria-hidden="true">|</span>}
                <b className="font-semibold text-ink">{a.title}</b>
                <span className="text-ink-dim"> — {a.detail}</span>
              </span>
            ))}
          </span>
          {more > 0 && (
            <button type="button" onClick={onShowAlerts}
              className="ml-auto shrink-0 text-xs font-semibold underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50 rounded">
              +{more} more critical
            </button>
          )}
        </div>
      )}
    </div>
  );
}
