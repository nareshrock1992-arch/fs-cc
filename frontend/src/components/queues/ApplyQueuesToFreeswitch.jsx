import { useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { Queues as QueuesApi } from '../../api/client.js';
import { buttonSecondary } from '../form.jsx';

const NOTE = 'Rewrites the FreeSWITCH queue file (callcenter.conf.xml) from the queue list in this portal. '
  + 'Queues set up outside the portal are kept, and the old file is backed up. '
  + 'A queue with callers in it is left alone until it is empty.';

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Turns the POST /queues/export-xml answer into plain words for the admin.
 * Returns { tone: 'ok' | 'warn' | 'error', title, lines: string[] }. Pure, unit-tested.
 */
export function summarizeExport(r) {
  if (!r || r.written === false) {
    return { tone: 'error', title: 'Queues were not applied', lines: [r?.reason || 'The queue file could not be written.'] };
  }
  const live = Array.isArray(r.live) ? r.live : [];
  const names = (pred) => live.filter(pred).map((x) => x.name);
  const started = names((x) => x.action === 'load' && x.ok);
  const updated = names((x) => x.action === 'reload' && x.ok);
  const removed = names((x) => x.action === 'unload' && x.ok);
  const unchanged = live.filter((x) => x.action === 'unchanged').length;
  const waiting = live.filter((x) => /-skipped$/.test(x.action));
  const failed = live.filter((x) => !x.ok && !/-skipped$/.test(x.action));

  const lines = [];
  if (started.length) lines.push(`Started: ${started.join(', ')}`);
  if (updated.length) lines.push(`Updated: ${updated.join(', ')}`);
  if (removed.length) lines.push(`Removed: ${removed.join(', ')}`);
  if (unchanged) lines.push(`${plural(unchanged, 'queue')} already running, unchanged`);
  for (const w of waiting) lines.push(`Not changed yet: ${w.name} — ${w.message || 'callers in the queue'}`);
  for (const f of failed) lines.push(`Failed: ${f.name === '*' ? 'all queues' : f.name} — ${f.message || 'FreeSWITCH refused'}`);
  const keptQueues = r.kept?.queues?.length || 0;
  if (keptQueues) lines.push(`Kept ${plural(keptQueues, 'queue')} set up outside the portal`);
  if (r.backupFile) lines.push(`Old file backed up as ${r.backupFile}`);

  if (r.reloadError) {
    return { tone: 'warn', title: 'File saved, but FreeSWITCH was not updated', lines: [r.reloadError, ...lines] };
  }
  if (failed.length) return { tone: 'error', title: 'Some queues could not be applied', lines };
  if (waiting.length) return { tone: 'warn', title: 'Applied — some busy queues will change later', lines };
  return { tone: 'ok', title: 'Queues applied to FreeSWITCH', lines: lines.length ? lines : ['Nothing to change.'] };
}

const TONE = {
  ok:    'border-emerald-400/60 bg-emerald-50 dark:bg-emerald-500/10 text-emerald-900 dark:text-emerald-100',
  warn:  'border-amber-400/60 bg-amber-50 dark:bg-amber-500/10 text-amber-900 dark:text-amber-100',
  error: 'border-red-400/60 bg-red-50 dark:bg-red-500/10 text-red-900 dark:text-red-100',
};

/** Admin-only: export the queue file and bring portal queues live in FreeSWITCH. */
export function ApplyQueuesButton({ onApplied, onResult }) {
  const [busy, setBusy] = useState(false);
  async function apply() {
    if (!window.confirm(`Apply queues to FreeSWITCH?\n\n${NOTE}`)) return;
    setBusy(true);
    try {
      onResult(summarizeExport(await QueuesApi.exportXml()));
    } catch (err) {
      const msg = err.response?.status === 403 ? 'Only an administrator can apply queues.'
        : err.response?.data?.error || err.message || 'The portal did not answer.';
      onResult({ tone: 'error', title: 'Queues were not applied', lines: [msg] });
    } finally {
      setBusy(false);
      onApplied?.();
    }
  }
  return (
    <button onClick={apply} disabled={busy} className={buttonSecondary} title={NOTE}>
      <RefreshCw size={15} className={busy ? 'animate-spin' : ''} /> {busy ? 'Applying…' : 'Apply to FreeSWITCH'}
    </button>
  );
}

export function ApplyQueuesResult({ result, onClose }) {
  if (!result) return null;
  return (
    <div role={result.tone === 'ok' ? 'status' : 'alert'} aria-label="Apply to FreeSWITCH result"
         className={`rounded-md border p-3 text-sm ${TONE[result.tone]}`}>
      <div className="flex items-start justify-between gap-3">
        <p className="font-semibold">{result.title}</p>
        <button onClick={onClose} aria-label="Close result" className="opacity-70 hover:opacity-100"><X size={14} /></button>
      </div>
      <ul className="mt-1 space-y-0.5">
        {result.lines.map((l) => <li key={l}>{l}</li>)}
      </ul>
      <p className="mt-2 text-xs opacity-80">{NOTE}</p>
    </div>
  );
}
