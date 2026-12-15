import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Star, X } from 'lucide-react';
import { MAX_VIEWS } from './useWorkspacePrefs.js';

// Saved views (LO-5): one click switches the whole screen (queue scope, tab, every tab's chips, sort,
// row size and columns). ★ = open the page on this view. Stored in this browser only, per user.
// views: [{ name }]; current: name of the saved view on screen, or null.
export default function ViewsMenu({ views, current, landing, onApply, onSave, onDelete, onLanding }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const btnRef = useRef(null);
  const popRef = useRef(null);
  const nameRef = useRef(null);
  // After a delete the focused button is gone: move focus to the next view, or to the name field.
  const [refocus, setRefocus] = useState(null);
  useEffect(() => {
    if (refocus == null || !popRef.current) return;
    const items = popRef.current.querySelectorAll('li > button:first-child');
    (items[Math.min(refocus, items.length - 1)] || nameRef.current)?.focus();
    setRefocus(null);
  }, [refocus, views]);

  const close = (focus = true) => { setOpen(false); setName(''); if (focus) btnRef.current?.focus(); };
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
    const onDown = (e) => {
      if (!popRef.current?.contains(e.target) && !btnRef.current?.contains(e.target)) close(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('mousedown', onDown); };
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const trimmed = name.trim().slice(0, 40);
  const replacing = views.some((v) => v.name === trimmed);
  const full = views.length >= MAX_VIEWS && !replacing;
  const save = (e) => {
    e.preventDefault();
    if (!trimmed || full) return;
    onSave(trimmed);
    setName('');
  };

  return (
    <div className="relative shrink-0" data-testid="views-menu">
      <button ref={btnRef} type="button" onClick={() => (open ? close() : setOpen(true))}
        aria-haspopup="dialog" aria-expanded={open} aria-label={`Saved views: ${current || 'Custom'}`}
        className="input-sm inline-flex items-center gap-2 max-w-[16rem] hover:bg-surface-2">
        <span className="text-xs font-semibold text-ink-dim">View</span>
        <span className="truncate font-medium">{current || 'Custom'}</span>
        <ChevronDown size={14} className="text-ink-faint shrink-0" aria-hidden="true" />
      </button>

      {open && (
        <div ref={popRef} role="dialog" aria-label="Saved views"
          className="card absolute right-0 top-full mt-1 z-30 w-[20rem] max-w-[calc(100vw-2rem)] p-3 space-y-3 shadow-lg">
          {views.length === 0 ? (
            <p className="text-sm text-ink-dim">No saved views yet. Set up the screen the way you like it, then save it here.</p>
          ) : (
            <ul className="-mx-1 space-y-0.5" aria-label="Your views">
              {views.map((v) => {
                const isLanding = landing === v.name;
                return (
                  <li key={v.name} className={`flex items-center gap-1 rounded px-1 ${current === v.name ? 'bg-surface-2' : ''}`}>
                    <button type="button" onClick={() => { onApply(v.name); close(); }}
                      aria-current={current === v.name ? 'true' : undefined}
                      className="flex-1 min-w-0 truncate text-left text-sm py-1.5 hover:underline rounded-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50">
                      {v.name}
                    </button>
                    <button type="button" onClick={() => onLanding(isLanding ? null : v.name)} aria-pressed={isLanding}
                      aria-label={isLanding ? `Stop opening on ${v.name}` : `Open the page on ${v.name}`}
                      title={isLanding ? 'The page opens on this view' : 'Open the page on this view'}
                      className={`h-7 w-7 inline-flex items-center justify-center rounded hover:bg-surface-2 ${isLanding ? 'text-primary' : 'text-ink-faint hover:text-ink'}`}>
                      <Star size={14} aria-hidden="true" fill={isLanding ? 'currentColor' : 'none'} />
                    </button>
                    <button type="button" onClick={() => { onDelete(v.name); setRefocus(views.indexOf(v)); }} aria-label={`Delete view ${v.name}`}
                      className="h-7 w-7 inline-flex items-center justify-center rounded text-ink-faint hover:text-status-error hover:bg-surface-2">
                      <X size={14} aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="text-xs text-ink-faint">
            {landing ? <>The page opens on <b className="font-medium text-ink-dim">{landing}</b>.</> : 'The page opens where you left it. Use ★ to always open on a view.'}
          </p>
          <form onSubmit={save} className="border-t border-border pt-3 space-y-1.5">
            <label htmlFor="lo-view-name" className="block text-xs font-semibold text-ink-dim">Save this screen as</label>
            <div className="flex gap-2">
              <input ref={nameRef} id="lo-view-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={40}
                autoFocus={views.length === 0} placeholder="e.g. Billing — waiting" className="input-sm flex-1 min-w-0" />
              <button type="submit" disabled={!trimmed || full} className="btn-primary h-8 px-3 text-xs">
                {replacing ? 'Replace' : 'Save'}
              </button>
            </div>
            <p className="text-xs text-ink-faint">
              {full ? `You have ${MAX_VIEWS} views. Delete one to save another.`
                : 'Saves the queues, tab, filters, sort, row size and columns. Search text is not saved.'}
            </p>
          </form>
        </div>
      )}
    </div>
  );
}
