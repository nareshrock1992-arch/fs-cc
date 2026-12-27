import { useCallback, useEffect, useRef, useState } from 'react';
import { Stats } from '../api/client.js';
import { useSocketEvent } from '../api/socket.js';
import { fmtDur, formatTime, useBusinessZone } from '../lib/format.js';
import { pollGate } from '../lib/authHealth.js'; // FS-CC 0d: slow down while the server cannot check sign-ins

// Durations as m:ss like everywhere else. A real 0 s stays "0:00"; "—" only when unknown.
const fmtSeconds = (s) => (s == null || s === '' || Number.isNaN(Number(s)) ? '—' : fmtDur(Math.round(Number(s))));
const known = (v) => (v == null ? '—' : v);

function SlaBar({ pct }) {
  // null = no answered or abandoned calls yet: show "—", never a fake 0 %.
  if (pct == null) {
    return <p className="text-xs text-ink-faint mt-0.5" title="No answered or abandoned calls yet">— no calls yet</p>;
  }
  const color = pct >= 80 ? 'bg-lamp-ok' : pct >= 60 ? 'bg-lamp-warn' : 'bg-lamp-alert';
  return (
    <div className="flex items-center gap-1.5 mt-0.5">
      <div className="flex-1 h-1.5 rounded-full dark:bg-panel-border bg-border overflow-hidden">
        <div className={`h-full rounded-full ${color}`} style={{ width: `${Math.min(pct, 100)}%` }} />
      </div>
      <span className="text-xs font-mono tnum text-ink-dim shrink-0">{pct}%</span>
    </div>
  );
}

// Stat cell used in both Live and Today grids
function Stat({ label, value, colorClass, title }) {
  return (
    <div title={title} className="min-w-0">
      <p className="text-[0.6875rem] font-display font-medium text-ink-faint leading-none mb-0.5">
        {label}
      </p>
      <p className={`text-sm font-semibold font-mono tnum min-w-0 [overflow-wrap:anywhere] ${colorClass ?? 'text-ink'}`}>
        {value}
      </p>
    </div>
  );
}

function QueueCard({ q }) {
  // ── Frontend-derived metrics ────────────────────────────────────────────────
  // Nothing offered today → rates are unknown ("—"), never a made-up 0 %.
  const offered = q.offered_today ?? 0;

  // abandoned_today is returned directly by the API; fall back to breakdown sum
  const abandonedTotal = q.abandoned_today
    ?? ((q.abandoned_queue_today ?? 0) + (q.abandoned_agent_today ?? 0));

  const answerRate = offered > 0
    ? Math.round((q.answered_today ?? 0) / offered * 100)
    : null;

  const abandonRate = offered > 0
    ? Math.round(abandonedTotal / offered * 100)
    : null;

  // Color: answer rate — higher is better
  const answerRateColor = offered === 0
    ? 'text-ink-dim'
    : answerRate >= 80 ? 'text-lamp-ok'
    : answerRate >= 60 ? 'text-lamp-warn'
    : 'text-lamp-alert';

  // Color: abandon rate — lower is better
  const abandonRateColor = offered === 0
    ? 'text-ink-dim'
    : abandonRate === 0    ? 'text-lamp-ok'
    : abandonRate <= 10   ? 'text-lamp-warn'
    : 'text-lamp-alert';

  const slaVal = q.sla_pct_today == null ? null : Number(q.sla_pct_today);

  return (
    <div className="rounded-lg border shadow-card dark:bg-panel-surface dark:border-panel-border bg-white border-border">

      {/* Card header — compact py-2.5 vs Panel's py-3.5 */}
      <div className="px-4 py-2.5 border-b dark:border-panel-border border-border">
        <p className="text-[0.6875rem] tracking-[0.12em] font-bold dark:text-brand-light text-blue-500 font-display mb-0.5">
          {q.strategy}
        </p>
        <h2 className="font-display font-semibold text-sm text-ink">
          {q.display_name || q.queue_name}
        </h2>
      </div>

      <div className="p-4">

        {/* ── LIVE — 4 KPI tiles ──────────────────────────────────────── */}
        <div className="kpi-grid [--kpi-min:6.5rem] mb-3">
          {[
            { label: 'Waiting',          value: q.waiting,          tone: q.waiting > 0 ? 'amber' : null },
            { label: 'In Call',           value: q.active,           tone: q.active  > 0 ? 'green' : null },
            // Counts agents in Available status, which includes agents on a call or ringing
            // (Live Operations counts only idle agents) — so the label says what it counts.
            { label: 'In Available status', value: known(q.available_agents), tone: q.available_agents > 0 ? 'green' : 'red',
              hint: 'includes agents on a call' },
            // Longest wait only means something while someone is waiting.
            { label: 'Longest Wait',      value: q.waiting > 0 ? fmtSeconds(q.longest_wait_seconds) : '—', tone: null },
          ].map(({ label, value, tone, hint }) => {
            const color = tone === 'green' ? 'text-lamp-ok'
              : tone === 'amber' ? 'text-lamp-warn'
              : tone === 'red'   ? 'text-lamp-alert'
              : 'text-ink';
            return (
              <div key={label} className="min-w-0">
                <p className="text-[0.6875rem] font-display font-medium text-ink-faint leading-none mb-0.5">
                  {label}
                </p>
                <p className={`text-metric ${color}`}>{value}</p>
                {hint && <p className="text-[0.6875rem] text-ink-faint leading-tight">{hint}</p>}
              </div>
            );
          })}
        </div>

        {/* ── TODAY — 4×2 compact stat grid ───────────────────────────── */}
        <div className="border-t dark:border-panel-border border-border pt-3">
          <p className="text-[0.6875rem] font-display font-medium text-ink-faint mb-2">
            Today
          </p>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-3 gap-y-2.5">

            {/* Row 1: volume + efficiency */}
            <Stat label="Offered"     value={known(q.offered_today)}  />
            <Stat label="Answered"    value={known(q.answered_today)} colorClass="text-lamp-ok" />
            <Stat label="Answer Rate" value={answerRate == null ? '—' : `${answerRate}%`} colorClass={answerRateColor}
              title={answerRate == null ? 'No calls offered yet today' : undefined} />
            {/* Avg wait of answered calls: unknown until a call is answered (the server sends 0 then). */}
            <Stat label="Avg Wait"    value={q.answered_today > 0 ? fmtSeconds(q.avg_wait_today) : '—'} colorClass="text-ink-dim"
              title={q.answered_today > 0 ? undefined : 'No answered calls yet today'} />

            {/* Row 2: abandonment + SLA */}
            <Stat
              label="Abandoned Queue"
              value={known(q.abandoned_queue_today ?? q.abandoned_today)}
              colorClass="text-lamp-alert"
              title="Caller hung up before any agent was offered"
            />
            <Stat
              label="Missed by Agent"
              value={known(q.abandoned_agent_today)}
              colorClass="text-orange-500 dark:text-orange-400"
              title="Agent was offered the call but did not answer"
            />
            <Stat label="Abandon Rate" value={abandonRate == null ? '—' : `${abandonRate}%`} colorClass={abandonRateColor}
              title={abandonRate == null ? 'No calls offered yet today' : undefined} />

            {/* Service level — measured against the queue's target (sla_seconds), not its max wait. */}
            <div>
              <p className="text-[0.6875rem] font-display font-medium text-ink-faint leading-none mb-0.5">
                {q.sla_seconds != null ? `Answered within ${q.sla_seconds} s` : 'Answered within target'}
              </p>
              <SlaBar pct={slaVal} />
            </div>

          </div>
        </div>
      </div>
    </div>
  );
}

export default function QueueStats() {
  const [queues, setQueues] = useState(null);      // null = never loaded
  const [loading, setLoading] = useState(true);
  const [error, setError]   = useState(null);
  const [updatedAt, setUpdatedAt] = useState(null); // time of the last good load
  const zone = useBusinessZone();

  // A failed refresh keeps the last good figures on screen and says they are not fresh.
  const load = useCallback(async () => {
    try {
      const rows = await Stats.queues();
      setQueues(Array.isArray(rows) ? rows : []);
      setUpdatedAt(new Date());
      setError(null);
    } catch (err) {
      setError(err.message || 'Request failed');
    } finally {
      setLoading(false);
    }
  }, []);

  // A burst of call/agent events makes one request (400 ms, same as Live Operations).
  const debounceRef = useRef(null);
  const scheduleRefresh = useCallback(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(load, 400);
  }, [load]);
  useEffect(() => () => { if (debounceRef.current) clearTimeout(debounceRef.current); }, []);

  // Polling — unchanged
  useEffect(() => {
    load();
    const t = setInterval(pollGate(load), 8000);
    return () => clearInterval(t);
  }, [load]);

  // Socket.IO live events — same events, now debounced
  useSocketEvent('call:enqueued',   scheduleRefresh);
  useSocketEvent('call:bridged',    scheduleRefresh);
  useSocketEvent('call:abandoned',  scheduleRefresh);
  useSocketEvent('call:bridge-end', scheduleRefresh);
  useSocketEvent('channel:hangup',  scheduleRefresh);
  useSocketEvent('agent:state',     scheduleRefresh);
  useSocketEvent('agent:status',    scheduleRefresh);

  if (loading && queues == null) return <p className="text-sm text-ink-dim">Loading queue statistics…</p>;
  if (error && queues == null)   return <p role="alert" className="text-sm text-lamp-alert">{error}</p>;

  const asOf = updatedAt ? formatTime(updatedAt, zone.tz, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : null;

  // Responsive 2-column grid: 1 col on mobile, 2 cols from md (768px) up.
  // Any number of queues flows naturally:
  //   1 queue  → 1 card  (1 col)
  //   2 queues → 2 cards side-by-side
  //   3 queues → 2+1 across two rows
  //   4 queues → 2×2
  //   5+       → continues in 2-col rows
  return (
    <div className="space-y-3">
      {error ? (
        <p role="status" data-testid="qs-freshness" className="text-xs text-lamp-warn">
          As of {asOf} · could not refresh ({error}). Trying again.
        </p>
      ) : asOf && (
        <p data-testid="qs-freshness" className="text-xs text-ink-faint">Updated {asOf}</p>
      )}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {queues.length === 0 ? (
          <div className="col-span-full rounded-lg border shadow-card dark:bg-panel-surface dark:border-panel-border bg-white border-border p-5">
            <p className="text-sm text-ink-dim">No active queues found.</p>
          </div>
        ) : (
          queues.map(q => <QueueCard key={q.queue_name} q={q} />)
        )}
      </div>
    </div>
  );
}
