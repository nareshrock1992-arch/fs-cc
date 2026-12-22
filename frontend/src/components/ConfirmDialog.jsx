import { useCallback, useEffect, useId, useRef, useState } from 'react';

// ConfirmDialog — asks once before an action that changes something for someone else.
// role="alertdialog", named by its title, described by its body. Focus moves to Cancel (the safe
// choice); Tab stays inside; Esc cancels without reaching other Esc handlers (e.g. the Live Ops
// drawer), even when a click inside the dialog moved focus away from its buttons; focus returns
// to what had it before (the control that asked). Enter on Confirm confirms.
export default function ConfirmDialog({ open, title, body, confirmLabel = 'Confirm', cancelLabel = 'Cancel',
  tone = 'primary', onConfirm, onCancel }) {
  const id = useId();
  const boxRef = useRef(null);
  const cancelRef = useRef(null);
  const returnRef = useRef(null);
  const doneRef = useRef(false);
  const cancelFnRef = useRef(onCancel);
  cancelFnRef.current = onCancel;

  useEffect(() => {
    if (!open) return undefined;
    returnRef.current = document.activeElement;
    doneRef.current = false;
    cancelRef.current?.focus();
    return () => {
      const el = returnRef.current; returnRef.current = null;
      if (el && el !== document.body && document.contains(el)) el.focus();
    };
  }, [open]);

  // While open, Esc and Tab are handled on the document in the capture phase, so they work wherever
  // focus is (e.g. on the page body after a click) and no other Esc handler (the drawer) sees Esc.
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation();
        if (!doneRef.current) { doneRef.current = true; cancelFnRef.current?.(); }
        return;
      }
      if (e.key !== 'Tab' || !boxRef.current) return;
      const items = [...boxRef.current.querySelectorAll('button:not([disabled])')];
      if (!items.length) return;
      const first = items[0]; const last = items[items.length - 1];
      const a = document.activeElement;
      const inside = boxRef.current.contains(a) && a !== boxRef.current;
      if (!inside) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
      else if (e.shiftKey && a === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && a === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [open]);

  if (!open) return null;

  // One answer per opening: a double click or Enter + click cannot confirm twice.
  const answer = (fn) => { if (doneRef.current) return; doneRef.current = true; fn?.(); };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center px-4">
      <div className="absolute inset-0 bg-navy/40" aria-hidden="true" onClick={() => answer(onCancel)} />
      <div ref={boxRef} role="alertdialog" aria-modal="true" aria-labelledby={`${id}-t`} aria-describedby={body ? `${id}-d` : undefined}
        data-testid="confirm-dialog" tabIndex={-1}
        className="focus:outline-none relative w-full max-w-sm rounded-md border border-border bg-surface p-4 space-y-3 shadow-card-hover">
        <h2 id={`${id}-t`} className="text-sm font-semibold text-ink break-words">{title}</h2>
        {body && <p id={`${id}-d`} className="text-sm text-ink-dim break-words">{body}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <button ref={cancelRef} type="button" className="btn-secondary h-8 px-3 text-xs" onClick={() => answer(onCancel)}>
            {cancelLabel}
          </button>
          <button type="button" className={`${tone === 'danger' ? 'btn-danger' : 'btn-primary'} h-8 px-3 text-xs`}
            onClick={() => answer(onConfirm)}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

// The words for a supervisor changing an agent's state (Available / On Break / Logged Out).
// A forced break carries no reason (the backend records it as a manual break), so the text says so.
const STATE_WORDS = { 'Available': 'Available', 'On Break': 'On break', 'Logged Out': 'Logged out' };
export function agentStateConfirm(name, status) {
  const label = STATE_WORDS[status] || status;
  const body = status === 'Available' ? `${name} starts receiving queue calls.`
    : status === 'On Break' ? `${name} stops receiving new calls. The break is recorded without a reason.`
    : `${name} stops receiving new calls.`;
  return { title: `Set ${name} to ${label}?`, body, confirmLabel: `Set to ${label}`, tone: status === 'Logged Out' ? 'danger' : 'primary' };
}

// useConfirm — the in-page replacement for window.confirm (UI Phase 1C). `ask({ title, body, confirmLabel,
// cancelLabel, tone })` opens one ConfirmDialog and resolves true (confirmed) or false (Cancel, Esc, click
// outside). Render `dialog` once in the page. Same flow as before: `if (!(await ask({...}))) return;`.
export function useConfirm() {
  const [req, setReq] = useState(null);       // { title, body, …, resolve }
  const pendingRef = useRef(null);            // resolver of the open question
  // A new question (or the page going away) answers an earlier open one with "no", so no caller waits forever.
  const ask = useCallback((opts) => new Promise((resolve) => {
    pendingRef.current?.(false);
    pendingRef.current = resolve;
    setReq({ ...opts, resolve });
  }), []);
  useEffect(() => () => { pendingRef.current?.(false); pendingRef.current = null; }, []);
  const answer = (ok) => {
    const r = req; setReq(null);
    if (pendingRef.current === r?.resolve) pendingRef.current = null;
    r?.resolve(ok);
  };
  const { resolve: _r, ...words } = req || {};
  const dialog = <ConfirmDialog open={!!req} {...words} onConfirm={() => answer(true)} onCancel={() => answer(false)} />;
  return [dialog, ask];
}
