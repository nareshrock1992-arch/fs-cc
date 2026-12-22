// Live Operations view model — pure functions over data the page already loads
// (/calls/live, /stats/live-agents, /stats/queues). No values are invented:
// anything without data is returned as null and rendered as "—".

import { qn } from './format.js';

export { qn }; // kept for existing importers (Dashboard, LiveOperations)

/**
 * Today's service level across queues: Σ within-target ÷ Σ (answered + ALL abandoned)
 * (owner decision 2026-11-23), one decimal like every other screen. null when no calls.
 */
export function overallServiceLevel(queueStats) {
  let within = 0, base = 0;
  for (const q of queueStats || []) {
    const b = Number(q.answered_today || 0) + Number(q.abandoned_today || 0);
    if (!b || q.sla_pct_today == null) continue;
    within += (Number(q.sla_pct_today) / 100) * b;
    base += b;
  }
  return base ? Math.round((1000 * within) / base) / 10 : null;
}

/** Sum of a today counter across queues; null when stats are not loaded. */
export function sumToday(queueStats, field) {
  if (!Array.isArray(queueStats) || queueStats.length === 0) return null;
  return queueStats.reduce((s, q) => s + Number(q[field] || 0), 0);
}

/** Average wait (answered calls) across queues, weighted by answered; null when none. */
export function overallAvgWait(queueStats) {
  let tot = 0, n = 0;
  for (const q of queueStats || []) {
    const a = Number(q.answered_today || 0);
    if (!a) continue;
    tot += Number(q.avg_wait_today || 0) * a;
    n += a;
  }
  return n ? Math.round(tot / n) : null;
}

export const agentInQueue = (a, name) =>
  (a.queues || []).some((q) => qn(q.queue) === name || (q.display_name || '') === name);

// ── Queue scope (LO-2) ──────────────────────────────────────────────────────
// scope = null (all queues) or a Set of normalized queue names (qn of queue_name).
export const inScope = (scope, queueName) => !scope || scope.has(queueName);
export const agentInScope = (scope, a) =>
  !scope || (a.queues || []).some((q) => scope.has(qn(q.queue)) || scope.has(q.display_name || ''));

/**
 * One row per configured queue: live waiting / longest from call rows (real time),
 * today's figures from /stats/queues, agent availability from live agent states.
 * health: 'critical' (callers waiting, nobody available or SL breach),
 *         'warning' (callers waiting / SL today under 80 %), 'ok', or 'idle'.
 */
export function buildQueueRows(queueStats, callRows, agentRows) {
  return (queueStats || []).map((q) => {
    const name = qn(q.queue_name);
    const waiting = callRows.filter((r) => r.state === 'Waiting' && r.queue === name);
    const longest = waiting.reduce((m, r) => Math.max(m, r._wait || 0), 0);
    const breached = waiting.filter((r) => r.sla === 'breached').length;
    const members = agentRows.filter((a) => agentInQueue(a, name));
    const loggedIn = members.filter((a) => a.operational_state !== 'Offline').length;
    const available = members.filter((a) => a.operational_state === 'Idle').length;
    const base = Number(q.answered_today || 0) + Number(q.abandoned_today || 0);
    const sl = base ? Number(q.sla_pct_today) : null;
    let health = 'ok';
    if (waiting.length && (available === 0 || breached)) health = 'critical';
    else if (waiting.length || (sl != null && sl < 80)) health = 'warning';
    else if (!loggedIn) health = 'idle';
    return {
      name, display: q.display_name || name, slaSeconds: q.sla_seconds ?? null,
      waiting: waiting.length, longest: waiting.length ? longest : null, breached,
      sl, offered: Number(q.offered_today || 0), abandoned: Number(q.abandoned_today || 0),
      available, loggedIn, members: members.length, health,
    };
  });
}

/**
 * Operational alerts derived from live data only. Severity: critical | warning.
 * Ringing threshold 30 s = agent not answering an offered call.
 * `target` (LO-6a): the queue or agent an alert is about, so the alerts menu can open it.
 */
export function buildAlerts({ health, pqFailed, queueRows, agentRows }) {
  const out = [];
  if (health === 'disconnected') out.push({ id: 'esl', sev: 'critical', title: 'FreeSWITCH not connected', detail: 'Live call and agent data cannot be updated.' });
  else if (health === 'stale') out.push({ id: 'stale', sev: 'warning', title: 'Live data is stale', detail: 'No update received recently; reconnecting.' });
  if (pqFailed) out.push({ id: 'pq', sev: 'warning', title: 'IVR monitor unavailable', detail: 'Callers in the IVR may not be shown.' });
  for (const q of queueRows) {
    if (q.waiting && q.available === 0) {
      out.push({ id: `noagent-${q.name}`, sev: 'critical', target: { kind: 'queue', id: q.name }, title: `${q.display}: no agent available`,
        detail: `${q.waiting} caller${q.waiting === 1 ? '' : 's'} waiting, ${q.loggedIn} agent${q.loggedIn === 1 ? '' : 's'} logged in.` });
    }
    if (q.breached) {
      out.push({ id: `sla-${q.name}`, sev: 'critical', target: { kind: 'queue', id: q.name }, title: `${q.display}: service level breached`,
        detail: `${q.breached} caller${q.breached === 1 ? '' : 's'} waiting over ${q.slaSeconds}s.` });
    }
  }
  for (const a of agentRows) {
    if (a.operational_state === 'Ringing' && (a._stateDur ?? 0) >= 30) {
      out.push({ id: `ring-${a.agent_id}`, sev: 'warning', target: { kind: 'agent', id: a.agent_id }, title: `${a.full_name || a.agent_id} not answering`,
        detail: `Ringing for ${a._stateDur}s.` });
    }
  }
  return out.sort((x, y) => (x.sev === y.sev ? 0 : x.sev === 'critical' ? -1 : 1));
}

/** Agent state counts in display order. */
export function agentStateCounts(agentRows) {
  const order = [['Idle', 'Available'], ['On Call', 'On call'], ['Ringing', 'Ringing'], ['On Break', 'On break'], ['Offline', 'Offline']];
  const counts = order.map(([state, label]) => ({ state, label, n: agentRows.filter((a) => a.operational_state === state).length }));
  const known = new Set(order.map(([s]) => s));
  const other = agentRows.filter((a) => !known.has(a.operational_state)).length;
  if (other) counts.push({ state: 'Other', label: 'Other', n: other });
  return counts;
}

// ── Queues tab (LO-3) ────────────────────────────────────────────────────────
/**
 * A queue closed by its business hours with nobody waiting is "closed" (not "no agents" / "healthy").
 * Callers waiting in a closed queue keep their critical / attention health. hours: { name: queue-status row }.
 */
export function withClosedHealth(rows, hours = {}) {
  return rows.map((r) => {
    const h = hours[r.name];
    const closed = h && (h.reason === 'holiday' || (!h.open && h.reason !== 'special_hours'));
    return closed && !r.waiting ? { ...r, health: 'closed' } : r;
  });
}

const HEALTH_RANK = { critical: 0, warning: 1, ok: 2, idle: 3, closed: 4 };
const desc = (a, b) => (b ?? -1) - (a ?? -1);
const abandonRate = (q) => (q.offered ? q.abandoned / q.offered : null);

export const QUEUE_SORTS = [
  ['attention', 'Needs attention first'], ['waiting', 'Highest waiting'], ['longest', 'Longest wait'],
  ['sl', 'Lowest service level'], ['abandon', 'Highest abandonment'], ['available', 'Most available agents'],
  ['name', 'Queue name'],
];

/** Sorted copy of queue rows. "attention" = health rank, then longest wait, then most waiting, then name. */
export function sortQueues(rows, sort = 'attention') {
  const byName = (a, b) => a.display.localeCompare(b.display);
  const cmp = {
    attention: (a, b) => (HEALTH_RANK[a.health] ?? 9) - (HEALTH_RANK[b.health] ?? 9)
      || desc(a.longest, b.longest) || b.waiting - a.waiting || byName(a, b),
    waiting: (a, b) => b.waiting - a.waiting || desc(a.longest, b.longest) || byName(a, b),
    longest: (a, b) => desc(a.longest, b.longest) || byName(a, b),
    sl: (a, b) => (a.sl ?? Infinity) - (b.sl ?? Infinity) || byName(a, b),
    abandon: (a, b) => desc(abandonRate(a), abandonRate(b)) || byName(a, b),
    available: (a, b) => b.available - a.available || byName(a, b),
    name: byName,
  }[sort] || byName;
  return [...rows].sort(cmp);
}

/**
 * Calls by hour with the quiet hours put back. /stats/calls-trend returns one row per business-local
 * hour that HAD calls ("HH:00"), so an hour without a row is a real 0 (not unknown). Fills every hour
 * from the first row up to the later of the last row and `nowHour` (0–23, business time; pass null
 * when the business time zone is not known — then it stops at the last row). Rows keep their order.
 */
export function fillHours(rows, nowHour = null) {
  const list = Array.isArray(rows) ? rows : [];
  const hourOf = (r) => { const m = /^(\d{1,2})/.exec(String(r?.hour ?? '')); return m ? Number(m[1]) : null; };
  if (!list.length || list.some((r) => hourOf(r) == null)) return list;
  const byHour = new Map(list.map((r) => [hourOf(r), r]));
  const first = Math.min(...byHour.keys());
  let last = Math.max(...byHour.keys());
  if (Number.isInteger(nowHour) && nowHour > last && nowHour <= 23) last = nowHour;
  const out = [];
  for (let h = first; h <= last; h++) {
    out.push(byHour.get(h) || { hour: `${String(h).padStart(2, '0')}:00`, offered: 0, answered: 0, abandoned: 0 });
  }
  return out;
}
