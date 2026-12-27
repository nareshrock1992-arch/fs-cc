import React, { useEffect, useState } from 'react';
import { Clock } from 'lucide-react';
import { Button } from '../ui/primitives.jsx';

/** Show the banner this long before the session's time limit (0d §8). */
export const EXPIRY_WARNING_MS = 10 * 60_000;

/** "17:40" in the agent's local time (24 h). */
export function formatClock(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** True when the banner should be on screen now. */
export function expiryWarningDue(expiresAt, now = Date.now()) {
  return typeof expiresAt === 'number' && expiresAt > now && expiresAt - now <= EXPIRY_WARNING_MS;
}

/**
 * 0d: the desk session reaches its time limit soon. The agent signs in again here with
 * the PIN — no reload, the browser phone and any call stay up; the new token replaces
 * the old one. Hidden once the new session's later limit arrives.
 */
export default function SessionExpiryBanner({ expiresAt, onRenew }) {
  const [now, setNow] = useState(Date.now);
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => { setNow(Date.now()); setError(''); }, [expiresAt]);

  if (!expiryWarningDue(expiresAt, now)) return null;

  async function submit(e) {
    e.preventDefault();
    if (!pin || busy) return;
    setBusy(true);
    setError('');
    try {
      await onRenew(pin);
      setPin('');
    } catch (err) {
      setError(err?.message || 'Sign-in failed. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Session time limit"
      className="flex flex-wrap items-center gap-3 rounded-lg border border-status-ringing/50 bg-status-ringing/10 px-4 py-3">
      <Clock size={18} className="text-status-ringing shrink-0" aria-hidden="true" />
      <p className="flex-1 min-w-[14rem] text-sm text-ink" role="status" aria-live="polite">
        Your session ends at {formatClock(expiresAt)} — sign in again to continue.
      </p>
      <form onSubmit={submit} className="flex items-center gap-2" aria-label="Sign in again">
        <label htmlFor="renew-pin" className="text-xs text-ink-dim">PIN</label>
        <input id="renew-pin" type="password" inputMode="numeric" autoComplete="current-password"
          value={pin} onChange={(e) => setPin(e.target.value)} disabled={busy}
          className="h-8 w-28 px-2 rounded border border-panel-border bg-panel-surface text-sm text-ink focus:outline-none focus:border-primary disabled:opacity-60" />
        <Button type="submit" size="sm" variant="primary" disabled={!pin || busy}>{busy ? 'Signing in…' : 'Sign in'}</Button>
      </form>
      {error && <p role="alert" className="basis-full text-xs text-status-error">{error}</p>}
    </section>
  );
}
