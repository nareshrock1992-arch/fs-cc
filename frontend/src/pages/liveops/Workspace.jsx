import { useRef } from 'react';
import { Search } from 'lucide-react';

// Workspace tabs (LO-3): one tab bar, and the small toolbar pieces every tab uses.

/** Tab bar with counts. ←/→/Home/End move between tabs (WAI-ARIA tabs pattern, automatic activation). */
export function WorkspaceTabs({ tabs, active, onChange }) {
  const refs = useRef({});
  const onKey = (e) => {
    const i = tabs.findIndex((t) => t.id === active);
    const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const next = tabs[(to + tabs.length) % tabs.length];
    onChange(next.id);
    refs.current[next.id]?.focus();
  };
  return (
    <div role="tablist" aria-label="Live operations views" onKeyDown={onKey}
      className="flex shrink-0 items-end gap-1 overflow-x-auto overflow-y-hidden border-b border-border">
      {tabs.map((t) => {
        const on = t.id === active;
        return (
          <button key={t.id} ref={(el) => { refs.current[t.id] = el; }} type="button" role="tab"
            id={`lo-tab-${t.id}`} aria-controls={`lo-panel-${t.id}`} aria-selected={on} tabIndex={on ? 0 : -1}
            onClick={() => onChange(t.id)}
            className={`inline-flex items-center gap-1.5 h-10 px-3 -mb-px border-b-2 text-sm whitespace-nowrap transition-colors
              focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50 rounded-t
              ${on ? 'border-primary text-ink font-semibold' : 'border-transparent text-ink-dim hover:text-ink'}`}>
            {t.label}
            {t.alert != null && t.alert > 0 && (
              <span className="count-pill !text-xs !bg-status-error/10 !text-status-error" title={t.alertTitle}>{t.alert} {t.alertLabel}</span>
            )}
            {t.count != null && <span className="count-pill">{t.count}</span>}
          </button>
        );
      })}
    </div>
  );
}

// fill (LO-6a, desktop-size windows only): 'list' = the tab's list panel takes the remaining height and scrolls
// inside; 'scroll' = the whole tab scrolls as one area. Smaller windows: normal page flow.
const FILL = {
  list: 'flex flex-col gap-3 tall:flex-1 tall:min-h-0',
  scroll: 'space-y-3 tall:flex-1 tall:min-h-0 tall:overflow-auto',
};
export function TabPanel({ id, children, fill }) {
  return (
    <div role="tabpanel" id={`lo-panel-${id}`} aria-labelledby={`lo-tab-${id}`} className={FILL[fill] || 'space-y-3'}>
      {children}
    </div>
  );
}

/** One toolbar row above a tab's list: search, chips, extra controls, "12 of 115", Reset. */
export function TabToolbar({ search, onSearch, placeholder, children, shown, total, onReset, right }) {
  const filtered = shown !== total;
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2">
      {onSearch && (
        <div className="relative">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint pointer-events-none" aria-hidden="true" />
          <input value={search} onChange={(e) => onSearch(e.target.value)} type="search" aria-label={placeholder}
            placeholder={placeholder} className="input-sm pl-8 w-64 max-w-full" />
        </div>
      )}
      {children}
      {filtered && (
        <span className="text-xs text-ink-dim tabular-nums" aria-live="polite">
          {shown} of {total}
          {onReset && <button type="button" onClick={onReset} className="ml-2 font-medium text-primary hover:underline">Reset</button>}
        </span>
      )}
      {right && <div className="ml-auto flex flex-wrap items-center gap-2">{right}</div>}
    </div>
  );
}

/** Single-choice chips with counts. options: [[value, label, count?]] */
export function Chips({ label, value, onChange, options }) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-center gap-0.5">
      {options.map(([v, l, n]) => (
        <button key={String(v)} type="button" className="chip" aria-pressed={value === v} onClick={() => onChange(v)}>
          {l}{n != null && <span className="tabular-nums text-ink-faint">{n}</span>}
        </button>
      ))}
    </div>
  );
}

export function ToggleChip({ on, onChange, children }) {
  return <button type="button" className="chip" aria-pressed={on} onClick={() => onChange(!on)}>{children}</button>;
}
