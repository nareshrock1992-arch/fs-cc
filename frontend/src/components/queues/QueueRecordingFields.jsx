import { inputClass } from '../form.jsx';
import Switch from '../Switch.jsx';

// "Recording" section of the queue form (admins, M5). Values use the queues API names (camelCase):
// recordingEnabled, recordingNoticeText (Piper, ≤300), recordingNoticeFile (name.wav). Text wins over file.
// Default off, so a queue saved without touching this behaves exactly as before.

export const RECORDING_DEFAULTS = { recordingEnabled: false, recordingNoticeText: null, recordingNoticeFile: null };
export const NOTICE_FILE_RE = /^[A-Za-z0-9_-]+\.wav$/;
export const NOTICE_MAX = 300;

/** A queue row from the API (snake_case columns, camelCase accepted too) → form values. */
export function recordingFromQueue(q = {}) {
  const pick = (snake, camel) => (q[snake] !== undefined ? q[snake] : q[camel]);
  const text = pick('recording_notice_text', 'recordingNoticeText');
  const file = pick('recording_notice_file', 'recordingNoticeFile');
  return {
    recordingEnabled: Boolean(pick('recording_enabled', 'recordingEnabled')),
    recordingNoticeText: text ? String(text) : null,
    recordingNoticeFile: !text && file ? String(file) : null,
  };
}

/** What callers hear before they wait: 'none' | 'text' | 'file'. */
export function noticeMode(v) {
  if (v.recordingNoticeText !== null && v.recordingNoticeText !== undefined) return 'text';
  if (v.recordingNoticeFile !== null && v.recordingNoticeFile !== undefined) return 'file';
  return 'none';
}

/** Only the fields the backend takes; empty → null. */
export function recordingPayload(v) {
  const text = String(v.recordingNoticeText ?? '').trim() || null;
  const file = text ? null : (String(v.recordingNoticeFile ?? '').trim() || null);
  return { recordingEnabled: Boolean(v.recordingEnabled), recordingNoticeText: text, recordingNoticeFile: file };
}

/** Plain-words check before saving; null when fine. The server checks again.
 *  With recording off the (hidden) notice may be left empty; only its format is checked. */
export function recordingError(v) {
  const mode = noticeMode(v);
  const p = recordingPayload(v);
  const on = Boolean(v.recordingEnabled);
  if (on && mode === 'text' && !p.recordingNoticeText) return 'Recording: type the message callers hear, or choose “No message”.';
  if (p.recordingNoticeText && p.recordingNoticeText.length > NOTICE_MAX) return `Recording: the message can be at most ${NOTICE_MAX} characters.`;
  if (on && mode === 'file' && !p.recordingNoticeFile) return 'Recording: enter the sound file name, or choose “No message”.';
  if (p.recordingNoticeFile && !NOTICE_FILE_RE.test(p.recordingNoticeFile)) {
    return 'Recording: use a .wav file name with letters, digits, - or _, such as recording_notice.wav.';
  }
  return null;
}

const MODES = [
  { value: 'none', label: 'No message' },
  { value: 'text', label: 'Typed text' },
  { value: 'file', label: 'Sound file' },
];

/** `value` = the queue form (with the recording keys), `onChange(patch)`. */
export default function QueueRecordingFields({ value, onChange, ttsAvailable = false, selfName }) {
  const v = value;
  const mode = noticeMode(v);
  // The dialplan example shows this queue's name (typed so far), or a placeholder.
  const name = String(selfName || v.name || '').trim() || 'your-queue@default';
  const manualTemplate = String(v.recordTemplate ?? '').trim();

  function pickMode(m) {
    if (m === mode) return;
    if (m === 'none') onChange({ recordingNoticeText: null, recordingNoticeFile: null });
    if (m === 'text') onChange({ recordingNoticeText: '', recordingNoticeFile: null });
    if (m === 'file') onChange({ recordingNoticeText: null, recordingNoticeFile: '' });
  }

  return (
    <fieldset aria-label="Recording" className="border-t border-border pt-4 mt-2">
      <legend className="flex w-full items-baseline justify-between text-[0.8125rem] font-semibold text-ink mb-3">
        Recording <span className="text-xs font-normal text-ink-faint">admins only</span>
      </legend>

      <Switch checked={v.recordingEnabled} label="Record calls in this queue"
        onChange={(on) => onChange({ recordingEnabled: on })} />
      <p className="text-xs text-ink-dim mt-1 mb-3">
        From the moment an agent answers until the call ends. Agents cannot pause it. Starts after Apply to FreeSWITCH.
      </p>

      {v.recordingEnabled && manualTemplate && (
        <p role="note" aria-label="Replaces Record calls to"
          className="text-xs text-ink border border-warning/40 bg-warning/10 rounded-md px-3 py-2 mb-3">
          This queue also has “Record calls to” set under Caller experience
          (<span className="font-mono break-all">{manualTemplate}</span>). With this switch on, the switch replaces it.
        </p>
      )}

      {v.recordingEnabled && (
        <div className="mb-4">
          <p id="rec-notice-label" className="text-[0.8125rem] font-medium text-ink mb-1.5">Tell callers before they wait</p>
          <div role="group" aria-labelledby="rec-notice-label"
            className="inline-flex rounded-md border border-border-strong overflow-hidden mb-2">
            {MODES.map((m) => {
              const unavailable = m.value === 'text' && !ttsAvailable && mode !== 'text';
              return (
                <button key={m.value} type="button" aria-pressed={mode === m.value} disabled={unavailable}
                  title={unavailable ? 'Typed text needs the Piper voice service.' : undefined}
                  onClick={() => pickMode(m.value)}
                  className={`px-3 py-1.5 text-[0.8125rem] border-r border-border last:border-r-0 transition-colors
                    focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus/50
                    disabled:opacity-50 disabled:cursor-not-allowed
                    ${mode === m.value ? 'bg-primary/10 text-primary font-semibold' : 'bg-surface text-ink-dim hover:bg-surface-2'}`}>
                  {m.label}
                </button>
              );
            })}
          </div>

          {mode === 'text' && (
            <>
              <input className={inputClass} value={v.recordingNoticeText ?? ''} maxLength={NOTICE_MAX}
                aria-label="Message callers hear before they wait"
                placeholder="This call may be recorded for quality and training."
                onChange={(e) => onChange({ recordingNoticeText: e.target.value })} />
              <p className="text-xs text-ink-dim mt-1">
                Spoken by the voice service once, before the caller joins the queue. Change takes effect after Save.
              </p>
            </>
          )}
          {mode === 'file' && (
            <>
              <input className={inputClass} value={v.recordingNoticeFile ?? ''} maxLength={64}
                aria-label="Sound file callers hear before they wait" placeholder="e.g. recording_notice.wav"
                onChange={(e) => onChange({ recordingNoticeFile: e.target.value })} />
              <p className="text-xs text-ink-dim mt-1">
                A .wav file in the cc sounds folder, played once before the caller joins the queue.
              </p>
            </>
          )}
          {!ttsAvailable && (
            <p className="text-xs text-ink-dim mt-1">
              Typed text needs the Piper service (PIPER_URL on the portal server); sound files work without it.
            </p>
          )}
          {mode !== 'none' && (
            <div className="text-xs text-ink-dim space-y-1 mt-2" aria-label="Phone system setup for the notice">
              <p>Needs this line before the queue&apos;s callcenter line in the dialplan (once per queue):</p>
              <code className="block font-mono text-[0.6875rem] bg-surface-2 rounded px-2 py-1 break-all">
                {`<action application="lua" data="cc_consent.lua ${name}"/>`}
              </code>
            </div>
          )}
        </div>
      )}

      <p className="text-xs text-warning">
        Many countries require callers to be told. You are responsible for following local law.
      </p>
    </fieldset>
  );
}
