import { useId } from 'react';

/**
 * Switch — an on/off control (role="switch"), keyboard accessible (Space / Enter via <button>).
 * `label` = visible text next to it (clicking it toggles too); `ariaLabel` when the text is elsewhere.
 */
export default function Switch({ checked, onChange, label, ariaLabel, describedBy, disabled = false }) {
  const id = useId();
  const on = Boolean(checked);
  return (
    <span className="inline-flex items-center gap-2">
      <button type="button" role="switch" id={id} aria-checked={on} aria-label={ariaLabel || label} aria-describedby={describedBy}
        disabled={disabled} onClick={() => onChange(!on)}
        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors
          focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50 disabled:opacity-50 disabled:cursor-not-allowed
          ${on ? 'bg-primary border-primary' : 'bg-surface-2 border-border-strong'}`}>
        <span aria-hidden="true"
          className={`inline-block h-3.5 w-3.5 rounded-full bg-white border border-border transition-transform
            ${on ? 'translate-x-[1.05rem]' : 'translate-x-0.5'}`} />
      </button>
      {label && <label htmlFor={id} className="text-[0.8125rem] text-ink cursor-pointer select-none">{label}</label>}
    </span>
  );
}
