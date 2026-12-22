// Agent panel sections (LO-6f): Today, Recent activity, Queues. Existing endpoints only:
//   Today           GET /reports/agent-activity/:agentId  (today's business day; needs view_reports) — on open + every 60 s
//   Recent activity GET /agents/:agentId/history           (agent_state_log, newest first)     — on open + on a state change
//   Queues          the page's live queue figures (no fetch)
// A failed fetch says "not available"; nothing is estimated.
import { useEffect, useState } from 'react';
import { Reports, Agents as AgentsApi } from '../../api/client.js';
import Elapsed from './Elapsed.jsx';
import { fmtDur, qn } from './format.js';
import { formatTime, useBusinessZone } from '../../lib/format.js';

export const TODAY_REFRESH_MS = 60_000;
export const FETCH_DELAY_MS = 300;
// Clock times in business time, like the header clock (browser time until the zone is known).
const useHhmm = () => { const { tz } = useBusinessZone(); return (ms) => formatTime(ms, tz, { hour: 'numeric', minute: '2-digit' }); };

export function Section({ title, aside, children }) {
  return (
    <section>
      <h3 className="mb-1.5 flex items-baseline justify-between gap-2 text-[0.6875rem] font-bold uppercase tracking-wide text-ink-faint">
        {title}{aside && <span className="truncate font-medium normal-case tracking-normal">{aside}</span>}
      </h3>
      {children}
    </section>
  );
}

export function AgentToday({ agentId }) {
  const hhmm = useHhmm();
  const [res, setRes] = useState({ id: agentId, data: null, failed: false, at: null });
  useEffect(() => {
    let off = false;
    setRes({ id: agentId, data: null, failed: false, at: null });
    const get = () => Reports.agentActivityDetail(agentId)
      .then((d) => { if (!off) setRes({ id: agentId, data: d, failed: false, at: Date.now() }); })
      .catch(() => { if (!off) setRes((p) => ({ ...p, id: agentId, failed: true })); });
    // Wait briefly after a selection: browsing with ↑/↓ asks only for the agent the user stops on.
    const first = setTimeout(get, FETCH_DELAY_MS);
    const t = setInterval(get, TODAY_REFRESH_MS);
    return () => { off = true; clearTimeout(first); clearInterval(t); };
  }, [agentId]);
  const d = res.id === agentId ? res.data : null;
  const c = d?.call_metrics; const s = d?.state_durations;
  const val = (v, f = (x) => x) => (d && v != null ? f(v) : '—');
  return (
    <Section title="Today" aside={res.failed && !d ? null : res.at ? `from reports · updated ${hhmm(res.at)}` : 'from reports'}>
      {res.failed && !d ? (
        <p className="text-ink-faint" role="status">Today's figures are not available right now.</p>
      ) : (
        <div className="grid grid-cols-4 rounded-lg border border-border" data-testid="agent-today">
          {[
            ['Answered', val(c?.calls_answered)],
            ['Avg talk', val(c?.avg_talk_seconds, (x) => (c.calls_answered ? fmtDur(Math.round(x)) : '—'))],
            ['Talk time', val(c?.total_talk_seconds, (x) => fmtDur(Math.round(x)))],
            ['Break', val(s?.break_seconds, (x) => fmtDur(Math.round(x)))],
          ].map(([l, v]) => (
            <div key={l} className="min-w-0 px-2.5 py-1.5 border-r border-border last:border-r-0">
              <div className="whitespace-nowrap text-xs text-ink-faint">{l}</div>
              <div className="whitespace-nowrap text-sm font-semibold tabular-nums text-ink">{v}</div>
            </div>
          ))}
        </div>
      )}
      {res.failed && d && <p className="mt-1 text-xs text-ink-faint">Could not refresh; showing {hhmm(res.at)}.</p>}
    </Section>
  );
}

// agent_state_log rows: a status (Available / On Break / Logged Out) or a mod_callcenter state.
const STATE_WORDS = { 'In a queue call': 'On call', Receiving: 'Ringing', Waiting: 'Waiting for a call', Idle: 'Idle' };
const STATUS_WORDS = { Available: 'Available', 'Available (On Demand)': 'Available', 'On Break': 'On break', 'Logged Out': 'Logged out' };
const REASON_WORDS = { manual: 'set by a supervisor', phone_offline: 'phone offline' };
export function activityLabel(row) {
  const base = row.status ? (STATUS_WORDS[row.status] || row.status) : (STATE_WORDS[row.state] || row.state);
  const why = REASON_WORDS[row.reason];
  return why ? `${base} · ${why}` : base;
}

export function RecentActivity({ agentId, stateKey }) {
  const hhmm = useHhmm();
  const [res, setRes] = useState({ id: agentId, rows: null, failed: false });
  useEffect(() => {
    let off = false;
    const t = setTimeout(() => AgentsApi.history(agentId)
      .then((rows) => { if (!off) setRes({ id: agentId, rows: Array.isArray(rows) ? rows : [], failed: false }); })
      .catch(() => { if (!off) setRes((p) => ({ id: agentId, rows: p.id === agentId ? p.rows : null, failed: true })); }), FETCH_DELAY_MS);
    return () => { off = true; clearTimeout(t); };
  }, [agentId, stateKey]);
  const rows = res.id === agentId && res.rows ? res.rows.filter((r) => (r.status || r.state) && r.changed_at).slice(0, 6) : null;
  return (
    <Section title="Recent activity">
      {res.failed && !rows ? <p className="text-ink-faint" role="status">Recent activity is not available right now.</p>
        : !rows ? <p className="text-ink-faint">Loading…</p>
        : rows.length === 0 ? <p className="text-ink-faint">No state changes recorded.</p> : (
          <ul className="text-xs tabular-nums" data-testid="agent-activity">
            {rows.map((r, i) => {
              const at = new Date(r.changed_at).getTime();
              const until = i > 0 ? new Date(rows[i - 1].changed_at).getTime() : null;
              return (
                <li key={r.id ?? `${r.changed_at}-${i}`} className="grid grid-cols-[3.75rem_1fr_auto] gap-2 py-1 border-b border-dashed border-border last:border-0">
                  <span className="text-ink-faint">{hhmm(at)}</span>
                  <span className="min-w-0 truncate text-ink" title={activityLabel(r)}>{activityLabel(r)}</span>
                  <span className="text-ink-faint">{until == null ? <Elapsed since={at} /> : fmtDur(Math.max(0, Math.round((until - at) / 1000)))}</span>
                </li>
              );
            })}
          </ul>
        )}
    </Section>
  );
}

/** The agent's queues with each queue's live waiting count (page data). byName: normalized name → queue row. */
export function AgentQueues({ queues, byName }) {
  return (
    <Section title={`Queues (${queues.length})`}>
      {queues.length === 0 ? <p className="text-ink-faint">No queues.</p> : (
        <ul className="text-xs">
          {queues.map((q) => {
            const name = qn(q.queue);
            const row = byName[name];
            return (
              <li key={name} className="flex justify-between gap-2 py-1 border-b border-dashed border-border last:border-0">
                <span className="truncate text-ink">{q.display_name || name}</span>
                <span className={`tabular-nums whitespace-nowrap ${row?.waiting ? 'font-semibold text-status-ringing' : 'text-ink-faint'}`}>
                  {!row ? 'not in scope' : row.waiting ? `${row.waiting} waiting${row.longest != null ? ` · longest ${fmtDur(row.longest)}` : ''}` : 'none waiting'}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}
