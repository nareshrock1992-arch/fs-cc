import { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';

// Modal — a dialog for a form or a longer question. role="dialog", named by its title. While open:
// focus moves into it (the first field, else the first button), Tab stays inside, Esc closes;
// on close focus returns to what had it before (the control that opened it).
const FOCUSABLE = 'input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

export default function Modal({ open, title, onClose, children, footer, wide = false }) {
  const id = useId();
  const boxRef = useRef(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return undefined;
    const back = document.activeElement;
    const box = boxRef.current;
    const items = () => [...(box?.querySelectorAll(FOCUSABLE) || [])];
    const first = box?.querySelector('input:not([disabled]), select:not([disabled]), textarea:not([disabled])')
      || items().find((el) => el.getAttribute('aria-label') !== 'Close') || items()[0];
    first?.focus();
    const onKey = (e) => {
      // A confirm box (ConfirmDialog, role=alertdialog) open on top handles its own keys.
      if (document.querySelector('[role="alertdialog"]')) return;
      if (e.key === 'Escape') { e.stopPropagation(); closeRef.current?.(); return; }
      if (e.key !== 'Tab') return;
      const list = items();
      if (!list.length) return;
      const i = list.indexOf(document.activeElement);
      if (e.shiftKey && (i <= 0)) { e.preventDefault(); list[list.length - 1].focus(); }
      else if (!e.shiftKey && (i === -1 || i === list.length - 1)) { e.preventDefault(); list[0].focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      if (back && back !== document.body && document.contains(back)) back.focus();
    };
  }, [open]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center px-4">
      <div className="absolute inset-0 bg-black/50" onClick={onClose} />
      <div ref={boxRef} role="dialog" aria-modal="true" aria-labelledby={`${id}-t`}
        className={`relative w-full ${wide ? 'max-w-3xl' : 'max-w-lg'} rounded-xl border dark:border-panel-border border-border dark:bg-panel-surface bg-white shadow-card-hover`}>
        <div className="flex items-center justify-between px-5 py-4 border-b dark:border-panel-border border-border">
          <h3 id={`${id}-t`} className="font-display font-semibold text-sm text-ink">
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
