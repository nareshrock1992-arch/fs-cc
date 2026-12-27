import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Clock, RefreshCw } from 'lucide-react';
import { renewSession } from '../../api/client.js';
import { getToken, useAuth } from '../../hooks/useAuth.js';
import { AUTH_TROUBLE_MESSAGE, useAuthUnavailable } from '../../lib/authHealth.js';
import { WARN_BEFORE_MS, useSessionExpiry } from '../../lib/sessionExpiry.js';
import { formatTime, useBusinessZone } from '../../lib/format.js';

// FS-CC 0d — the two session notes under the top bar:
//  1. "Can't check your sign-in — retrying" while the server cannot check sign-ins (503).
//     Nobody is signed out; the note goes away with the next good answer.
//  2. 10 minutes before the sign-in's time limit: "Your session ends at HH:MM — sign in
//     again to continue", with a sign-in dialog right here (the page is not reloaded).

const MAX_TIMEOUT = 2 ** 31 - 1;

/** True from 10 minutes before `expiresAt` until it passes (re-checked at the right moments). */
export function useExpiryWarning(expiresAt) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!expiresAt) return undefined;
    const t = Date.now();
    const warnAt = expiresAt - WARN_BEFORE_MS;
    const next = t < warnAt ? warnAt - t : t < expiresAt ? expiresAt - t : null;
    if (next === null) return undefined;
    const id = setTimeout(() => setTick((n) => n + 1), Math.min(next + 50, MAX_TIMEOUT));
    return () => clearTimeout(id);
  }, [expiresAt, tick]);
  const now = Date.now();
  return Boolean(expiresAt) && now >= expiresAt - WARN_BEFORE_MS && now < expiresAt;
}

function SignInAgainDialog({ username, endsAt, onClose }) {
  const id = useId();
  const pwRef = useRef(null);
  const boxRef = useRef(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  // Once per opening: focus the password, Esc closes, Tab stays inside (as ConfirmDialog),
  // focus returns to what had it on close.
  useEffect(() => {
    const back = document.activeElement;
    pwRef.current?.focus();
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeRef.current(); return; }
      if (e.key !== 'Tab' || !boxRef.current) return;
      const items = [...boxRef.current.querySelectorAll('input:not([disabled]), button:not([disabled])')];
      if (!items.length) return;
      const first = items[0]; const last = items[items.length - 1];
      const a = document.activeElement;
      const inside = boxRef.current.contains(a) && a !== boxRef.current;
      if (!inside) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
      else if (e.shiftKey && a === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && a === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      if (back && back !== document.body && document.contains(back)) back.focus();
    };
  }, []);

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    if (!password) { setError('Enter your password.'); return; }
    setBusy(true); setError('');
    try {
      await renewSession(username, password);   // old token sent: the old session ends as 'renewed'
      closeRef.current();
    } catch (err) {
      setPassword('');
      setError(err.response?.data?.error || err.message || 'Sign-in failed. Please try again.');
      setBusy(false);
      pwRef.current?.focus();
    }
  }

  return (
    <div className="fixed inset-0 z-[300] flex items-center justify-center px-4">
      <div className="absolute inset-0 bg-navy/40" aria-hidden="true" onClick={onClose} />
      <form ref={boxRef} onSubmit={submit} noValidate role="dialog" aria-modal="true" aria-labelledby={`${id}-t`} aria-describedby={`${id}-d`}
        data-testid="signin-again-dialog"
        className="relative w-full max-w-sm rounded-md border border-border bg-surface shadow-card-hover">
        <div className="px-4 py-3 border-b border-border">
          <h2 id={`${id}-t`} className="text-sm font-semibold text-ink">Sign in again</h2>
          <p id={`${id}-d`} className="mt-0.5 text-xs text-ink-dim">
            Your session ends at {endsAt}. Enter your password to keep working — this page stays as it is.
          </p>
        </div>
        <div className="px-4 py-3 space-y-3">
          <div>
            <label htmlFor={`${id}-u`} className="block text-xs font-semibold text-ink-dim mb-1">Username</label>
            <input id={`${id}-u`} type="text" autoComplete="username" value={username} readOnly
              className="field-input h-8 py-1 bg-surface-2 text-ink-dim" />
          </div>
          <div>
            <label htmlFor={`${id}-p`} className="block text-xs font-semibold text-ink-dim mb-1">Password</label>
            <input id={`${id}-p`} ref={pwRef} type="password" autoComplete="current-password" value={password}
              onChange={(e) => setPassword(e.target.value)} className="field-input h-8 py-1"
              aria-invalid={error ? 'true' : undefined} aria-describedby={error ? `${id}-e` : undefined} />
            {error && <p id={`${id}-e`} role="alert" className="mt-1 text-xs text-danger">{error}</p>}
          </div>
        </div>
        <div className="px-4 py-3 border-t border-border flex justify-end gap-2">
          <button type="button" className="btn-secondary h-8 px-3 text-xs" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn-primary h-8 px-3 text-xs" disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
        </div>
      </form>
    </div>
  );
}

export default function SessionNotices() {
  const { user } = useAuth();
  const authUnavailable = useAuthUnavailable();
  const expiresAt = useSessionExpiry();
  const warn = useExpiryWarning(expiresAt);
  const zone = useBusinessZone();
  const [dialog, setDialog] = useState(false);
  const closeDialog = useCallback(() => setDialog(false), []);
  const signedIn = Boolean(getToken());

  const endsAt = expiresAt ? formatTime(expiresAt, zone.tz, { hour: '2-digit', minute: '2-digit' }) : '';
  const showWarn = signedIn && warn && Boolean(user?.username);

  if (!signedIn || (!authUnavailable && !showWarn && !dialog)) return null;

  return (
    <div className="shrink-0">
      {authUnavailable && (
        <div role="status" aria-live="polite" data-testid="auth-trouble-note"
          className="flex items-center gap-2 border-b border-warning/30 bg-warning/10 px-3 md:px-6 py-1.5 text-xs text-ink">
          <RefreshCw size={13} className="text-warning shrink-0" aria-hidden="true" />
          <span>{AUTH_TROUBLE_MESSAGE}</span>
          <span className="hidden sm:inline text-ink-faint">You stay signed in; figures may be a little behind.</span>
        </div>
      )}
      {showWarn && (
        <div role="status" aria-live="polite" data-testid="session-expiry-banner"
          className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-info/25 bg-info/10 px-3 md:px-6 py-1.5 text-xs text-ink">
          <Clock size={13} className="text-info shrink-0" aria-hidden="true" />
          <span className="font-medium">Your session ends at {endsAt} — sign in again to continue</span>
          <span className="hidden md:inline text-ink-faint">Sign-ins last a limited time for security.</span>
          <button type="button" onClick={() => setDialog(true)}
            className="ml-auto btn-secondary h-7 px-2.5 text-xs">
            Sign in again
          </button>
        </div>
      )}
      {dialog && user?.username && (
        <SignInAgainDialog username={user.username} endsAt={endsAt} onClose={closeDialog} />
      )}
    </div>
  );
}
