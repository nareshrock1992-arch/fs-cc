// Supervisor call card (LO-6d): the call and the supervisor's controls together, in the details panel.
// Same handlers and API as before (Listen = POST monitor, Whisper/Barge = PUT monitor mode, Stop = DELETE
// monitor, End call = the existing force hang-up with its confirm). End call has no reason (that is LO-6e).
import { Headphones, PhoneOff, Square } from 'lucide-react';
import Elapsed from './Elapsed.jsx';
import { fmtDur, qn } from './format.js';
import { MONITOR_MODES, monitorText } from './MonitorBar.jsx';
import { formatTime, useBusinessZone } from '../../lib/format.js';

/**
 * @param agent  the agent on the call (for the handlers), cc the agent's current_call ({ call_uuid, ani, caller_name,
 *               queue_name, queue_enter_time, agent_answer_time }), enterAt / answerAt in ms.
 */
export default function SupervisorCallCard({ agent, cc, enterAt, answerAt, ringAt = null, queueLabel, gone,
  canMonitor, canHangup, monitor, monitorBusy, onListen, onMode, onStop, onHangup }) {
  const { tz } = useBusinessZone();   // clock times in business time, like the header clock
  const caller = cc.caller_name || cc.ani || 'Unknown caller';
  const answered = answerAt != null;
  const mine = !!monitor && monitor.callUuid === cc.call_uuid;
  const other = !!monitor && !mine;
  const controls = !gone && (canMonitor || canHangup) && !!cc.call_uuid;
  const seg = 'inline-flex items-center gap-1.5 h-8 px-3 text-xs font-semibold border-r border-border-strong last:border-r-0 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus/50 disabled:cursor-not-allowed';
  return (
    <div className="rounded-lg border border-border overflow-hidden" data-testid="call-card">
      <div className="grid grid-cols-[1fr_auto] gap-x-3 px-3 py-2.5">
        <div className="min-w-0">
          <div className="truncate text-sm font-semibold text-ink" title={caller}>{caller}</div>
          {cc.caller_name && <div className="tabular-nums text-ink-dim">{cc.ani || '—'}</div>}
        </div>
        <div className="row-span-2 text-right">
          <b className="block text-xl leading-tight tabular-nums text-ink"><Elapsed since={answered ? answerAt : (ringAt ?? enterAt)} /></b>
          <span className="text-xs text-ink-faint">{answered ? 'talk time' : 'ringing'}</span>
        </div>
      </div>
      <div className="grid grid-cols-3 border-t border-border">
        {[
          ['Queue', queueLabel || (cc.queue_name ? qn(cc.queue_name) : '—')],
          ['Waited', enterAt == null ? '—' : answered ? fmtDur(Math.max(0, Math.round((answerAt - enterAt) / 1000))) : <Elapsed since={enterAt} />],
          ['Answered', answered ? formatTime(answerAt, tz, { hour: 'numeric', minute: '2-digit' }) : 'Not yet'],
        ].map(([l, v]) => (
          <div key={l} className="min-w-0 px-3 py-1.5 border-r border-border last:border-r-0">
            <div className="text-xs text-ink-faint">{l}</div>
            <div className="truncate font-semibold tabular-nums text-ink">{v}</div>
          </div>
        ))}
      </div>
      {mine && (
        <p className="flex items-start gap-2 border-t border-border bg-brand/5 px-3 py-1.5 text-xs text-brand" role="status">
          <Headphones size={13} className="mt-0.5 shrink-0" aria-hidden="true" />{monitorText(monitor)}
        </p>
      )}
      {controls && (
        <div className="flex flex-wrap items-center gap-2 border-t border-border bg-surface-2 px-3 py-2.5">
          {canMonitor && (
            <div role="group" aria-label={mine ? 'Monitoring mode' : 'Monitor this call'}
              className="inline-flex overflow-hidden rounded-md border border-border-strong bg-surface">
              {MONITOR_MODES.map(m => {
                const on = mine && monitor.mode === m.mode;
                const listen = m.mode === 'listen';
                const disabled = monitorBusy || other || (!mine && !listen);
                const title = other ? 'Stop the call you are monitoring first'
                  : !mine && !listen ? 'Start Listen first' : listen && !mine ? 'Rings your phone and lets you hear the call' : m.help;
                return (
                  <button key={m.mode} type="button" disabled={disabled} aria-pressed={mine ? on : undefined} title={title}
                    onClick={() => { if (!mine) onListen(agent, cc); else if (!on) onMode(m.mode); }}
                    className={`${seg} ${on ? 'bg-brand text-white' : disabled ? 'text-ink-faint font-medium' : 'text-ink hover:bg-surface-2'}`}>
                    {listen && <Headphones size={13} aria-hidden="true" />}{m.label}
                  </button>
                );
              })}
            </div>
          )}
          {canMonitor && mine && (
            <button type="button" disabled={monitorBusy} onClick={onStop}
              className="btn-secondary h-8 px-3 text-xs"><Square size={12} aria-hidden="true" />Stop</button>
          )}
          {canHangup && (
            <button type="button" className="ml-auto inline-flex items-center gap-1.5 h-8 px-3 rounded-md border border-status-error/45 bg-surface text-xs font-semibold text-status-error hover:bg-status-error/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50"
              title="End this call in FreeSWITCH — everyone on it is disconnected (use when a call is stuck)"
              onClick={() => onHangup(agent, cc)}><PhoneOff size={13} aria-hidden="true" />End call…</button>
          )}
        </div>
      )}
      {controls && canMonitor && !mine && (
        <p className="border-t border-border px-3 py-1.5 text-xs text-ink-dim">
          {other ? 'You are monitoring another call. Stop it first to listen to this one.'
            : <>Listen rings <b className="text-ink">your listening phone</b>. Whisper and Barge become available once you are listening.</>}
        </p>
      )}
    </div>
  );
}
