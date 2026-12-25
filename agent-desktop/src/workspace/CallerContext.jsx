import React, { useEffect, useRef, useState } from 'react';
import { api } from '../api/client.js';
import { Badge } from '../ui/primitives.jsx';
import { formatDuration, useElapsed } from './format.js';

/**
 * M8 S1 — caller context on ring: why they called (IVR choices), how long they waited,
 * and whether they called before. Queue calls only; outbound / direct calls show nothing.
 *
 * Data: GET /agent-desk/calls/:callUuid/context — asked once when the queue call rings
 * and once more when it is answered (choices / answer time may be complete by then).
 * No polling. A late answer for a call that is no longer on the desk is dropped.
 * The repeat-caller badge reads the caller-history answer the desk already loaded.
 */

const ANSWERED = new Set(['connected', 'held', 'connected-elsewhere']);
const EMPTY = { key: null, uuid: null, data: null, error: null, loading: false };

/**
 * 'ringing' | 'answered' for a queue call with a FreeSWITCH call id; otherwise null.
 * 'ended' = the browser phone keeps a hung-up call for a few seconds while the queue
 * call may still read 'talking': not a new phase (the hook keeps the last one).
 */
export function contextPhase(interaction) {
  if (!interaction || interaction.kind !== 'queue' || !interaction.callUuid) return null;
  if (interaction.status === 'ended') return 'ended';
  return ANSWERED.has(interaction.status) ? 'answered' : 'ringing';
}

/** "Called 1× in 30 days"; null for 0 / unknown (show nothing). */
export function repeatLabel(n) {
  const c = Number(n) || 0;
  return c >= 1 ? `Called ${c}× in 30 days` : null;
}

export function useCallContext(interaction) {
  const raw = contextPhase(interaction);
  // Remember the last real phase per call so an ending call neither refetches nor
  // flips back to the live "Waiting" counter. Ended before any phase → nothing.
  const last = useRef({ uuid: null, phase: null });
  if (raw && raw !== 'ended') last.current = { uuid: interaction.callUuid, phase: raw };
  const phase = raw === 'ended'
    ? (last.current.uuid === interaction.callUuid ? last.current.phase : null)
    : raw;
  const uuid = phase ? interaction.callUuid : null;
  const fetchKey = uuid ? `${uuid}|${phase}` : null;
  const [state, setState] = useState(EMPTY);

  useEffect(() => {
    if (!fetchKey) { setState(EMPTY); return undefined; }
    let live = true;
    // Keep what the ringing answer showed (same call) while the answer refetch runs.
    setState((prev) => ({ key: fetchKey, uuid, data: prev.uuid === uuid ? prev.data : null, error: null, loading: true }));
    // Promise.resolve: a synchronous throw becomes a quiet 'unavailable', never a crash.
    Promise.resolve().then(() => api.callContext(uuid))
      .then((r) => {
        if (!live) return;
        if (r && r.call_uuid && r.call_uuid !== uuid) { // not this call — never show it
          setState((prev) => ({ key: fetchKey, uuid, data: prev.uuid === uuid ? prev.data : null, error: 'unavailable', loading: false }));
          return;
        }
        setState({ key: fetchKey, uuid, data: r || null, error: null, loading: false });
      })
      .catch((e) => {
        if (!live) return;
        setState((prev) => ({
          key: fetchKey, uuid, data: prev.uuid === uuid ? prev.data : null,
          error: e?.status === 404 ? 'not-found' : 'unavailable', loading: false,
        }));
      });
    return () => { live = false; };
  }, [fetchKey]); // eslint-disable-line react-hooks/exhaustive-deps -- uuid is part of fetchKey

  if (!fetchKey) return { ...EMPTY, phase: null };
  if (state.uuid !== uuid) return { ...EMPTY, key: fetchKey, uuid, loading: true, phase };
  return { ...state, phase };
}

/** Seconds waited after answer: the server's figure, else queue entry → answer. */
function answeredWait(data, interaction) {
  if (data?.waited_seconds != null && Number.isFinite(Number(data.waited_seconds))) return Number(data.waited_seconds);
  const enter = data?.queue_enter_time ? new Date(data.queue_enter_time).getTime() : NaN;
  const answer = new Date(data?.answered_at || interaction?.answeredAt || NaN).getTime();
  if (Number.isFinite(enter) && Number.isFinite(answer)) return Math.max(0, Math.round((answer - enter) / 1000));
  return null;
}

const LABEL = 'text-[0.6875rem] font-medium text-ink-dim';

/**
 * Compact block at the top of the Customer panel. `context` = useCallContext(),
 * `history` = useCallerHistory() (may be absent).
 */
export function CallerContextBlock({ interaction, context, history }) {
  const ringing = context?.phase === 'ringing';
  const data = context?.data || null;
  const enterIso = ringing && data?.queue_enter_time ? data.queue_enter_time : null;
  const ringWait = useElapsed(enterIso);
  if (!context?.phase) return null;

  const badge = history?.data ? repeatLabel(history.data.calls_30d) : null;
  const hideDetails = context.error === 'not-found' && !data; // not this agent's call any more → say nothing
  if (hideDetails && !badge) return null;

  let wait;
  if (data) {
    const secs = ringing ? (enterIso ? ringWait : null) : answeredWait(data, interaction);
    wait = secs == null
      ? <span className="text-ink-dim">— <span className="text-ink-faint">Wait not recorded</span></span>
      : <span className="font-mono tabular-nums text-ink" aria-label={ringing ? 'Waiting for' : 'Waited'}>{formatDuration(secs)}</span>;
  }

  const choices = data?.choices || [];

  return (
    <section aria-label="Caller context" className="space-y-2 rounded-md border border-panel-border bg-panel-raised px-3 py-2">
      {badge && (
        <div><Badge tone="warn" className="max-w-full truncate"><span className="sr-only">Repeat caller: </span>{badge}</Badge></div>
      )}
      {!hideDetails && (
        <>
          <div className="space-y-1">
            <p className={LABEL}>Why they called</p>
            {!data && context.loading && <p className="text-xs text-ink-dim">Loading…</p>}
            {!data && context.error === 'unavailable' && <p className="text-xs text-ink-dim">— <span className="text-ink-faint">Not available right now</span></p>}
            {data && choices.length === 0 && <p className="text-xs text-ink-dim">No menu choices</p>}
            {choices.length > 0 && (
              <ul aria-label="Menu choices" className="space-y-0.5">
                {choices.map((c, i) => (
                  <li key={`${c.category}-${i}`} className="text-xs text-ink [overflow-wrap:anywhere]">
                    <span className="text-ink-dim">{c.category}:</span> {c.value}
                  </li>
                ))}
              </ul>
            )}
          </div>
          {data && (
            <p className="flex items-baseline justify-between gap-3 text-xs">
              <span className="text-ink-dim">{ringing ? 'Waiting' : 'Waited'}</span>
              {wait}
            </p>
          )}
        </>
      )}
    </section>
  );
}
