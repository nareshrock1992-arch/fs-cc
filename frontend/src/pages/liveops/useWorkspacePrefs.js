// Live Operations workspace preferences (LO-2): the queue scope and saved queue sets.
// Kept in THIS browser only, per signed-in user, under one versioned key. Nothing is sent to the server.
// Bad, old or foreign data falls back to the defaults silently.
import { useCallback, useEffect, useState } from 'react';

export const PREFS_KEY = 'fscc.liveops.v1';
export const MAX_SETS = 10;
const DEFAULTS = { scope: [], sets: [] };

const strList = (v) => (Array.isArray(v) ? [...new Set(v.filter((x) => typeof x === 'string' && x))] : []);

export function sanitizePrefs(raw) {
  if (!raw || typeof raw !== 'object' || raw.v !== 1) return { ...DEFAULTS };
  const sets = (Array.isArray(raw.sets) ? raw.sets : [])
    .filter((s) => s && typeof s.name === 'string' && s.name.trim())
    .map((s) => ({ name: s.name.trim().slice(0, 40), queues: strList(s.queues) }))
    .filter((s) => s.queues.length)
    .slice(0, MAX_SETS);
  return { scope: strList(raw.scope), sets };
}

const keyFor = (userId) => `${PREFS_KEY}:${userId ?? 'anon'}`;

export function loadPrefs(userId) {
  try { return sanitizePrefs(JSON.parse(localStorage.getItem(keyFor(userId)) || 'null')); }
  catch { return { ...DEFAULTS }; }
}

export function useWorkspacePrefs(userId) {
  const [prefs, setPrefs] = useState(() => loadPrefs(userId));
  useEffect(() => { setPrefs(loadPrefs(userId)); }, [userId]);
  const update = useCallback((patch) => setPrefs((p) => {
    const next = sanitizePrefs({ v: 1, ...p, ...(typeof patch === 'function' ? patch(p) : patch) });
    try { localStorage.setItem(keyFor(userId), JSON.stringify({ v: 1, ...next })); } catch { /* storage full / blocked: keep in memory */ }
    return next;
  }), [userId]);
  return [prefs, update];
}
