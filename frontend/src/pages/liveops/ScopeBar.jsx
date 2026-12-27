import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Search, X } from 'lucide-react';
import { MAX_SETS } from './useWorkspacePrefs.js';

const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

// Queue scope bar (LO-2): which queues this screen is about. Every figure and list below follows it.
// queues: [{ name, display }] (configured queues); scope: [] = all queues, else queue names.
export default function ScopeBar({ queues, scope, onScope, sets, onSaveSet, onDeleteSet, agentsInScope, callsInScope, showCount = true }) {
  const [open, setOpen] = useState(false);
  const [term, setTerm] = useState('');
  const [setName, setSetName] = useState('');
  const btnRef = useRef(null);
  const popRef = useRef(null);

  const byName = useMemo(() => Object.fromEntries(queues.map((q) => [q.name, q.display])), [queues]);
  const shown = useMemo(() => {
    const t = term.trim().toLowerCase();
    return t ? queues.filter((q) => `${q.display} ${q.name}`.toLowerCase().includes(t)) : queues;
  }, [queues, term]);

  // Close on Esc (focus back to the button) and on a click outside.
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') { setOpen(false); btnRef.current?.focus(); } };
    const onDown = (e) => {
      if (!popRef.current?.contains(e.target) && !btnRef.current?.contains(e.target)) setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('mousedown', onDown); };
  }, [open]);

  const toggle = (name) => onScope(scope.includes(name) ? scope.filter((x) => x !== name) : [...scope, name]);
  const label = scope.length ? `${scope.length} of ${queues.length} queues` : `All queues (${queues.length})`;
  const canSave = scope.length > 0 && setName.trim() && (sets.length < MAX_SETS || sets.some((s) => s.name === setName.trim()));

  return (
    <div className="relative flex flex-wrap items-center gap-x-3 gap-y-1.5" data-testid="scope-bar">
      <button ref={btnRef} type="button" onClick={() => setOpen((o) => !o)}
        aria-haspopup="dialog" aria-expanded={open} aria-label={`Queue scope: ${label}`}
        className="input-sm inline-flex items-center gap-1.5 font-medium hover:bg-surface-2">
        <span className="font-normal text-ink-faint" aria-hidden="true">Queues</span><span>{label}</span><ChevronDown size={14} className="text-ink-faint" aria-hidden="true" />
      </button>
      {scope.length > 0 && (
        <span className="flex items-center gap-1.5 text-xs text-ink-dim min-w-0">
          {scope.slice(0, 3).map((n) => (
            <span key={n} className="rounded border border-border px-1.5 py-0.5 bg-surface-2 truncate max-w-[10rem]">{byName[n] || n}</span>
          ))}
          {scope.length > 3 && <span>+{scope.length - 3}</span>}
          <button type="button" onClick={() => onScope([])} className="font-medium text-primary hover:underline">Clear</button>
        </span>
      )}
      {/* Short on screen so the command bar stays one line (LO-6a); screen readers hear the full sentence. */}
      {/* Hidden while the KPIs are collapsed: the one-line summary takes its place in the bar. */}
      {showCount && <span className="ml-auto text-xs text-ink-faint tabular-nums whitespace-nowrap" title="Agents and open calls in the queues in scope">
        {agentsInScope} agent{agentsInScope === 1 ? '' : 's'} · {callsInScope} <span className="sr-only">open </span>call{callsInScope === 1 ? '' : 's'}<span className="sr-only"> in scope</span>
      </span>}

      {open && (
        <div ref={popRef} role="dialog" aria-label="Choose queues"
          className="card absolute left-0 top-full mt-1 z-30 w-[22rem] max-w-[calc(100vw-2rem)] p-3 space-y-2.5 shadow-lg">
          <div className="flex flex-wrap gap-1" role="group" aria-label="Saved queue sets">
            <button type="button" className="chip" aria-pressed={scope.length === 0} onClick={() => onScope([])}>All queues</button>
            {sets.map((s) => (
              <span key={s.name} className="inline-flex items-center">
                <button type="button" className="chip" aria-pressed={s.queues.some((n) => byName[n] !== undefined) && sameSet(s.queues.filter((n) => byName[n] !== undefined), scope)}
                  onClick={() => onScope(s.queues.filter((n) => byName[n] !== undefined))}>{s.name}</button>
                <button type="button" onClick={() => onDeleteSet(s.name)} aria-label={`Delete set ${s.name}`}
                  className="h-6 w-6 inline-flex items-center justify-center rounded text-ink-faint hover:text-status-error hover:bg-surface-2">
                  <X size={12} aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint pointer-events-none" aria-hidden="true" />
            <input autoFocus type="search" value={term} onChange={(e) => setTerm(e.target.value)}
              aria-label="Search queues" placeholder="Search queues" className="input-sm pl-8 w-full" />
          </div>
          <ul className="max-h-60 overflow-auto -mx-1" aria-label="Queues">
            {shown.length === 0 && <li className="px-2 py-1.5 text-sm text-ink-faint">No queue matches</li>}
            {shown.map((q) => (
              <li key={q.name}>
                <label className="flex items-center gap-2 px-2 py-1 rounded text-sm hover:bg-surface-2 cursor-pointer">
                  <input type="checkbox" checked={scope.includes(q.name)} onChange={() => toggle(q.name)} />
                  <span className="truncate">{q.display}</span>
                </label>
              </li>
            ))}
          </ul>
          <div className="flex items-center gap-3 text-xs">
            <span className="text-ink-dim">{scope.length ? `${scope.length} selected` : 'None ticked: all queues shown'}</span>
            {term && shown.length > 0 && (
              <button type="button" className="font-medium text-primary hover:underline"
                onClick={() => onScope([...new Set([...scope, ...shown.map((q) => q.name)])])}>Select shown</button>
            )}
            {scope.length > 0 && <button type="button" className="font-medium text-primary hover:underline" onClick={() => onScope([])}>Clear</button>}
          </div>
          <form className="flex items-center gap-2 border-t border-border pt-2.5"
            onSubmit={(e) => { e.preventDefault(); if (canSave) { onSaveSet(setName.trim(), scope); setSetName(''); } }}>
            <input value={setName} onChange={(e) => setSetName(e.target.value)} maxLength={40}
              aria-label="Name for this queue set" placeholder={scope.length ? 'Save as set, e.g. Billing' : 'Pick queues to save a set'}
              disabled={!scope.length} className="input-sm flex-1" />
            <button type="submit" disabled={!canSave} className="btn-secondary h-8 px-3 text-xs">Save set</button>
            <button type="button" onClick={() => { setOpen(false); btnRef.current?.focus(); }} className="btn-primary h-8 px-3 text-xs">Done</button>
          </form>
          {sets.length >= MAX_SETS && <p className="text-xs text-ink-faint">Up to {MAX_SETS} sets. Delete one to save another.</p>}
        </div>
      )}
    </div>
  );
}
