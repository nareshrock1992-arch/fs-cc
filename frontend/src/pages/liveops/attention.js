// Agent floor attention markers (LO-6c). Derived from live data only — nothing is stored or sent.
//   ring  — ringing 30 s or more (the same rule as the "not answering" alert)
//   call  — on one call for the user's long-call minutes (0 = off)
//   break — on break for the user's long-break minutes (0 = off)
//   phone — browser phone offline while the agent is logged in
import { secsSince } from './format.js';

export const RING_SECONDS = 30;

export const ATTENTION_TEXT = {
  ring:  { wide: 'not answering', short: 'no answer', title: 'Ringing for 30 s or more without an answer' },
  call:  { wide: 'long call',     short: 'long',      title: 'On this call longer than your long-call setting' },
  break: { wide: 'long break',    short: 'long',      title: 'On break longer than your long-break setting' },
  phone: { wide: 'phone offline', short: 'phone',     title: 'Browser phone is not connected while the agent is logged in' },
};

/** Attention reason for one agent at `nowMs`, or null. Thresholds in minutes: { call, brk }. */
export function attentionOf(a, nowMs, thresholds) {
  const st = a.operational_state;
  const inState = secsSince(a._stateAt, nowMs) ?? 0;
  if (st === 'Ringing' && inState >= RING_SECONDS) return 'ring';
  if (st === 'On Call' && thresholds.call > 0) {
    const onCall = secsSince(a._callAt ?? a._stateAt, nowMs) ?? 0;
    if (onCall >= thresholds.call * 60) return 'call';
  }
  if (st === 'On Break' && thresholds.brk > 0 && inState >= thresholds.brk * 60) return 'break';
  if (st !== 'Offline' && a.phone_status === 'offline') return 'phone';
  return null;
}

/**
 * "id:reason|id:reason" for every agent that needs attention. The page keeps it as a memo key, so the
 * memoized rows re-render only when an agent crosses a threshold — not every second.
 */
export function attentionKey(agents, nowMs, thresholds) {
  const out = [];
  for (const a of agents) {
    const r = attentionOf(a, nowMs, thresholds);
    if (r) out.push(`${a.agent_id}:${r}`);
  }
  return out.join('|');
}

export function parseAttentionKey(key) {
  const m = new Map();
  if (!key) return m;
  for (const part of key.split('|')) {
    const i = part.lastIndexOf(':');
    m.set(part.slice(0, i), part.slice(i + 1));
  }
  return m;
}
