import { useCallback, useEffect, useState } from 'react';
import { RecordingSettings } from '../api/client.js';
import Panel from '../components/Panel.jsx';
import Switch from '../components/Switch.jsx';
import { buttonPrimary, buttonSecondary } from '../components/form.jsx';
import { KEEP_DAYS_MAX, KEEP_DAYS_MIN, keepDaysError, sizeText } from '../lib/recording.js';

// M5 — Call recording settings (admins only): how long recordings are kept, plus read-only facts.
// Recording itself is turned on per queue (Queues → Edit queue → Recording).
// Design: FS-ENGINEERING/feature-briefs/m5-call-recording-mockup.html (section 3).

const when = (iso) => (iso ? new Date(iso).toLocaleString([], { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

export const NOTICE_ON_MOVE_LABEL =
  'Also play the notice when a caller is moved here from another queue (closed hours or nobody answered)';

export function cleanupText(last) {
  if (!last) return '— not run yet';
  const n = Number(last.deleted) || 0;
  const what = n === 0 ? 'nothing to delete' : `${n.toLocaleString()} recording${n === 1 ? '' : 's'} deleted${last.bytes ? ` (${sizeText(last.bytes)})` : ''}`;
  return `${when(last.at)} · ${what}`;
}

/** CN-8: "Stored on" words from GET /api/settings/recording → storage. null = older server (row hidden). */
export function storageText(s) {
  if (!s || typeof s.name !== 'string' || !s.name) return null;
  if (!s.configured && s.name !== 'local') return s.location || 'not set up';
  return `${s.location || s.name} (${s.name})`;
}
const storageMissing = (s) => Boolean(s && s.name && s.name !== 'local' && !s.configured);

function Fact({ label, children }) {
  return (
    <>
      <dt className="text-ink-dim">{label}</dt>
      <dd className="text-ink min-w-0">{children}</dd>
    </>
  );
}

export default function CallRecording() {
  const [data, setData]       = useState(null);
  const [form, setForm]       = useState({ keepDays: 90, keepForever: false, noticeOnMove: true });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [saving, setSaving]   = useState(false);
  const [formError, setFormError] = useState(null);
  const [saved, setSaved]     = useState(false);

  const load = useCallback(async () => {
    setLoading(true); setLoadError(null);
    try {
      const d = await RecordingSettings.get();
      setData(d);
      setForm({ keepDays: d?.keepDays ?? 90, keepForever: Boolean(d?.keepForever), noticeOnMove: d?.noticeOnMove !== false });
    } catch (err) {
      setLoadError(err.response?.data?.error || 'The recording settings could not be loaded.');
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { load(); }, [load]);

  async function save(e) {
    e.preventDefault();
    setSaved(false);
    const err = keepDaysError(form);
    if (err) { setFormError(err); return; }
    setFormError(null); setSaving(true);
    try {
      const body = { keepDays: Number(form.keepDays), keepForever: form.keepForever, noticeOnMove: form.noticeOnMove };
      const r = await RecordingSettings.save(body);
      setData((d) => ({ ...d, ...body, ...(r && typeof r === 'object' ? r : {}) }));
      setSaved(true);
    } catch (err2) {
      setFormError(err2.response?.data?.error || 'The settings could not be saved. Try again.');
    } finally { setSaving(false); }
  }

  if (loading) return <p className="text-sm text-ink-dim" role="status">Loading recording settings…</p>;
  if (loadError) {
    return (
      <Panel title="Call recording">
        <p className="text-sm text-danger mb-3" role="alert">{loadError}</p>
        <button type="button" className={buttonSecondary} onClick={load}>Try again</button>
      </Panel>
    );
  }

  const queues = Array.isArray(data?.queuesRecording) ? data.queuesRecording : [];
  const storedOn = storageText(data?.storage);

  return (
    <div className="max-w-3xl space-y-4">
      {storageMissing(data?.storage) && (
        <div role="alert" className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-ink">
          <p className="font-semibold">Recording storage is not set up</p>
          <p className="text-ink-dim mt-0.5">
            RECORDING_STORAGE on the portal server names a storage this server does not have, so recordings are not stored
            or played. Calls are not affected. Set it to local (or remove it) and restart the portal.
          </p>
        </div>
      )}
      {data?.folderReadable === false && !storageMissing(data?.storage) && (
        <div role="alert" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-ink">
          <p className="font-semibold">The portal cannot read the recordings folder</p>
          <p className="text-ink-dim mt-0.5">
            New recordings are not found, so no play button appears for them. Check FS_RECORDING_DIR on the portal server
            and that the folder can be read.
          </p>
        </div>
      )}

      <Panel title="Call recording" eyebrow="applies to all queues">
        <form onSubmit={save} noValidate>
          <p id="keep-label" className="text-[0.8125rem] font-semibold text-ink mb-1.5">Keep recordings for</p>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <span className="inline-flex items-center gap-2">
              <input type="number" min={KEEP_DAYS_MIN} max={KEEP_DAYS_MAX} step="1" inputMode="numeric"
                className="field-input w-24 tabular-nums" aria-labelledby="keep-label" aria-describedby="keep-hint"
                disabled={form.keepForever} value={form.keepDays}
                onChange={(e) => { setSaved(false); setForm((f) => ({ ...f, keepDays: e.target.value === '' ? '' : Number(e.target.value) })); }} />
              <span className="text-sm text-ink-dim">days</span>
            </span>
            <Switch checked={form.keepForever} label="Keep forever"
              onChange={(on) => { setSaved(false); setForm((f) => ({ ...f, keepForever: on })); }} />
          </div>
          <p id="keep-hint" className="text-xs text-ink-dim mt-1.5">
            {form.keepForever
              ? 'Nothing is deleted automatically. Watch the disk space in System health.'
              : `Older recordings (${KEEP_DAYS_MIN} to ${KEEP_DAYS_MAX} days) are deleted every night at 02:00 server time${data?.serverTimeZone ? ` (${data.serverTimeZone})` : ''}. Recordings on legal hold are kept. Each run is written to the Activity Log.`}
          </p>

          <div className="mt-5 pt-4 border-t border-border">
            <p className="text-[0.8125rem] font-semibold text-ink mb-1.5">Recording notice</p>
            <Switch checked={form.noticeOnMove} label={NOTICE_ON_MOVE_LABEL}
              onChange={(on) => { setSaved(false); setForm((f) => ({ ...f, noticeOnMove: on })); }} />
            <p className="text-xs text-ink-dim mt-1.5">
              {form.noticeOnMove
                ? 'Callers hear a queue\'s notice once per call, also when they are moved into it.'
                : 'Callers moved into a recording queue from another queue go straight in, without its notice.'}
            </p>
          </div>

          <dl className="grid grid-cols-1 sm:grid-cols-[10rem_1fr] gap-x-4 gap-y-2 text-[0.8125rem] mt-5 pt-4 border-t border-border">
            <Fact label="Queues recording">
              {queues.length
                ? <span className="flex flex-wrap gap-1">{queues.map((q) => (
                    <span key={q} className="inline-flex px-2 py-0.5 rounded-full text-xs bg-primary/10 text-primary">{q}</span>
                  ))}</span>
                : <span className="text-ink-dim">None yet. Turn it on per queue in Queues → Edit queue → Recording.</span>}
            </Fact>
            <Fact label="Recordings stored">
              {data?.count == null
                ? <span className="text-ink-dim">— not known</span>
                : <span className="tabular-nums">{Number(data.count).toLocaleString()} call{Number(data.count) === 1 ? '' : 's'} · {sizeText(data.bytes ?? 0)}</span>}
            </Fact>
            {storedOn && <Fact label="Stored on">{storedOn}</Fact>}
            <Fact label="Last clean-up">{cleanupText(data?.lastCleanup)}</Fact>
            <Fact label="Disk space"><span className="text-ink-dim">See System health (warns when the disk runs low).</span></Fact>
          </dl>

          <div className="flex flex-wrap items-center justify-end gap-3 mt-5">
            {formError && <p className="text-sm text-danger mr-auto" role="alert">{formError}</p>}
            {saved && !formError && <p className="text-sm text-success mr-auto" role="status">Saved.</p>}
            <button type="submit" className={buttonPrimary} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
          </div>
        </form>
      </Panel>
    </div>
  );
}
