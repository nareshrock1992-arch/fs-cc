import { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';

// Dialog — the one box for forms and details (UI Phase 1C). It looks exactly like the old Modal and adds the
// keyboard rules of the Live Ops drawer (LO-4) and ConfirmDialog:
//   • role="dialog", aria-modal, named by its title;
//   • focus moves to the title when it opens (a field with autoFocus keeps it), Tab / Shift+Tab stay inside
//     the box (form fields too; a ConfirmDialog on top keeps Tab for itself);
//   • Esc calls onClose — the same close rule as a click outside, so a page that keeps the box open while
//     saving (onClose={() => !busy && …}) keeps doing so;
//   • focus returns to what had it before (the button that opened it) when it closes.
// An Esc already handled by a ConfirmDialog on top (it marks the event handled) is left alone.
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), '
  + 'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export default function Dialog({ open, title, onClose, children, footer, wide = false }) {
  const id = useId();
  const boxRef = useRef(null);
  const titleRef = useRef(null);
  const returnRef = useRef(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // Remember the opener during render: React focuses an autoFocus field inside the box while it commits,
  // before the effect below runs, so reading document.activeElement there would give that field.
  // Forgotten only when the box is closed, so React StrictMode's extra effect run (dev) keeps it.
  if (!open) returnRef.current = null;
  else if (returnRef.current == null) returnRef.current = document.activeElement;

  useEffect(() => {
    if (!open) return undefined;
    const back = returnRef.current;
    // A field that took focus itself (autoFocus, e.g. the PIN box) keeps it; otherwise focus the title.
    if (!boxRef.current?.contains(document.activeElement)) titleRef.current?.focus();
    return () => {
      if (back && back !== document.body && document.contains(back)) back.focus();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => {
      if (e.defaultPrevented || e.isComposing) return;      // handled by a box on top; or typing with an IME
      if (e.key === 'Escape') {
        e.preventDefault();
        closeRef.current?.();
        return;
      }
      if (e.key !== 'Tab' || !boxRef.current) return;
      // Another modal box on top (a ConfirmDialog) owns Tab while it is open.
      const top = document.activeElement?.closest?.('[aria-modal="true"]');
      if (top && top !== boxRef.current) return;
      const items = [...boxRef.current.querySelectorAll(FOCUSABLE)].filter((el) => !el.closest('[hidden]'));
      if (!items.length) { e.preventDefault(); titleRef.current?.focus(); return; }
      const first = items[0]; const last = items[items.length - 1];
      const a = document.activeElement;
      const inside = boxRef.current.contains(a);
      if (!inside) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
      else if (e.shiftKey && (a === first || a === titleRef.current)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && a === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center px-4">
      <div className="absolute inset-0 bg-black/50" aria-hidden="true" onClick={onClose} />
      <div ref={boxRef} role="dialog" aria-modal="true" aria-labelledby={`${id}-t`} data-testid="dialog"
        className={`relative w-full ${wide ? 'max-w-3xl' : 'max-w-lg'} rounded-xl border dark:border-panel-border border-border dark:bg-panel-surface bg-white shadow-card-hover`}>
        <div className="flex items-center justify-between px-5 py-4 border-b dark:border-panel-border border-border">
          <h3 id={`${id}-t`} ref={titleRef} tabIndex={-1} className="font-display font-semibold text-sm text-ink focus:outline-none">
            {title}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="text-ink-faint hover:text-ink dark:hover:text-ink transition-colors"
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>
        <div className="p-5 max-h-[70vh] overflow-y-auto">{children}</div>
        {footer && (
          <div className="px-5 py-4 border-t dark:border-panel-border border-border flex justify-end gap-2">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}
