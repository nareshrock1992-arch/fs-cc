import { FormField, inputClass } from '../form.jsx';
import HoursBadge from '../HoursBadge.jsx';
import { describeNextChange } from '../../lib/hoursText.js';

// M4a — the "Opening hours" section of the queue form (admin). Stored only: calls follow it after phase 4b.
// Defaults match the backend (no row = always open, closed message then end).
export const HOURS_DEFAULTS = { schedule_id: null, closed_action: 'message', closed_target: null, closed_message: null };

/** Only the fields the backend accepts. Closed-action details are dropped when they do not apply. */
export function hoursPayload(v) {
  const action = v?.closed_action || 'message';
  return {
    schedule_id: v?.schedule_id ? Number(v.schedule_id) : null,
    closed_action: action,
    closed_target: action === 'message' ? null : (String(v?.closed_target || '').trim() || null),
    closed_message: String(v?.closed_message || '').trim() || null,
  };
}

/** Plain-words check before saving; null when fine. The server checks again. */
export function hoursError(v) {
  if (!v?.schedule_id) return null;
  const t = String(v.closed_target || '').trim();
  if (v.closed_action === 'queue' && !t) return 'Opening hours: choose which queue callers go to when you are closed.';
  if (v.closed_action === 'number' && !/^\+?\d{2,32}$/.test(t)) return 'Opening hours: the number must be digits only (a leading + is allowed), 2 to 32 characters.';
  return null;
}

/**
 * `value` = this queue's hours settings, `onChange(next)`.
 * `schedules` = GET /schedules (for the picker and the live hint), `queues` = other queues for "go to another queue".
 */
export default function QueueHoursFields({ value, onChange, schedules = [], queues = [], selfName }) {
  const v = value || HOURS_DEFAULTS;
  const set = (patch) => onChange({ ...v, ...patch });
  const chosen = schedules.find((s) => String(s.id) === String(v.schedule_id));
  const has = Boolean(v.schedule_id);
  const action = v.closed_action || 'message';
  const others = queues.filter((q) => q.name !== selfName);

  return (
    <fieldset aria-label="Opening hours" className="border-t border-border pt-4 mt-2">
      <legend className="text-[0.8125rem] font-semibold text-ink mb-3">Opening hours</legend>
      <p className="text-xs text-ink-dim mb-3" role="note">
        Calls follow these hours after the phone-system step is switched on (phase 4b). Today this is saved only.
      </p>

      <FormField label="Opening hours">
        <select className={inputClass} value={v.schedule_id ?? ''} aria-label="Opening hours schedule"
          onChange={(e) => set({ schedule_id: e.target.value ? Number(e.target.value) : null })}>
          <option value="" className="dark:bg-panel-surface bg-white">Always open (no schedule)</option>
          {schedules.map((s) => <option key={s.id} value={s.id} className="dark:bg-panel-surface bg-white">{s.name}</option>)}
        </select>
        {chosen && (
          <span className="flex items-center gap-2 text-xs text-ink-dim mt-1.5">
            Right now: <HoursBadge now={chosen.now} /> {describeNextChange(chosen.now, chosen.effective_timezone || chosen.timezone)}
          </span>
        )}
      </FormField>

      <div className={has ? '' : 'opacity-60'}>
        <p className="text-[0.8125rem] font-medium text-ink mb-2">When you are closed, callers…</p>
        <div className="space-y-2 mb-4 text-[0.8125rem] text-ink">
          <label className="flex items-center gap-2">
            <input type="radio" name="closed-action" disabled={!has} checked={action === 'message'} onChange={() => set({ closed_action: 'message', closed_target: null })} />
            Hear the closed message, then the call ends
          </label>
          <label className="flex items-center gap-2 opacity-60">
            <input type="radio" name="closed-action" disabled /> Hear the closed message, then can leave a message
            <span className="rounded border border-border px-1 text-[0.6875rem] text-ink-faint">Coming later</span>
          </label>
          <label className="flex items-center gap-2 opacity-60">
            <input type="radio" name="closed-action" disabled /> Hear the closed message, then can ask for a callback
            <span className="rounded border border-border px-1 text-[0.6875rem] text-ink-faint">Coming later</span>
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" name="closed-action" disabled={!has} checked={action === 'queue'} onChange={() => set({ closed_action: 'queue', closed_target: null })} />
            Go to another queue
          </label>
          {action === 'queue' && has && (
            <div className="ml-6">
              <select className={inputClass} value={v.closed_target || ''} aria-label="Queue to go to when closed"
                onChange={(e) => set({ closed_target: e.target.value || null })}>
                <option value="" className="dark:bg-panel-surface bg-white">Choose a queue…</option>
                {others.map((q) => <option key={q.name} value={q.name} className="dark:bg-panel-surface bg-white">{q.display_name || q.name}</option>)}
              </select>
              <span className="block text-xs text-ink-dim mt-1">For example a 24×7 overflow team.</span>
            </div>
          )}
          <label className="flex items-center gap-2">
            <input type="radio" name="closed-action" disabled={!has} checked={action === 'number'} onChange={() => set({ closed_action: 'number', closed_target: '' })} />
            Go to a phone number
          </label>
          {action === 'number' && has && (
            <div className="ml-6">
              <input className={inputClass} value={v.closed_target || ''} placeholder="+971501234567" aria-label="Number to go to when closed"
                onChange={(e) => set({ closed_target: e.target.value })} />
            </div>
          )}
        </div>

        <FormField label="Closed message" hint="The sound file name, or the words to say. Holidays use this one too.">
          <input className={inputClass} value={v.closed_message || ''} maxLength={255} disabled={!has}
            aria-label="Closed message" placeholder="closed_main_office.wav"
            onChange={(e) => set({ closed_message: e.target.value })} />
        </FormField>
        <p className="text-xs text-ink-dim">Callers already waiting at closing time stay in the queue and are still answered.</p>
      </div>
    </fieldset>
  );
}
