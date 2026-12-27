// FS-CC 0d: when this sign-in reaches its time limit. The server sends it on every
// authenticated answer (`X-Session-Expires-At`, ISO); sign-in answers carry
// `session.expiresAt`. 10 minutes before, the portal shows "Your session ends at HH:MM —
// sign in again to continue" with an in-place sign-in. Older servers send nothing: no banner.
import { useSyncExternalStore } from 'react';
import { getToken } from '../hooks/useAuth.js';

export const WARN_BEFORE_MS = 10 * 60 * 1000;

let expiresAt = null;                 // ms since epoch, or null = unknown
const subs = new Set();
const emit = () => subs.forEach((f) => f());

export function setSessionExpiry(value) {
  const t = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(t) || t === expiresAt) return;
  expiresAt = t;
  emit();
}

export function clearSessionExpiry() {
  if (expiresAt === null) return;
  expiresAt = null;
  emit();
}

export function getSessionExpiry() { return expiresAt; }

function subscribe(f) { subs.add(f); return () => subs.delete(f); }
export function useSessionExpiry() {
  return useSyncExternalStore(subscribe, getSessionExpiry, getSessionExpiry);
}

// Signed out (token cleared): forget the old limit.
if (typeof window !== 'undefined') {
  window.addEventListener('cc-token-changed', () => { if (!getToken()) clearSessionExpiry(); });
}
