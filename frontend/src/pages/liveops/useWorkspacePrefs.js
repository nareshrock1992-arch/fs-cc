// Live Operations workspace preferences (LO-2): the queue scope and saved queue sets.
// Kept in THIS browser only, per signed-in user, under one versioned key. Nothing is sent to the server.
// Bad, old or foreign data falls back to the defaults silently.
import { useCallback, useEffect, useState } from 'react';

export const PREFS_KEY = 'fscc.liveops.v1';
export const MAX_SETS = 10;
// Workspace tabs (LO-3): which tab is open and each tab's chips and sort. Search text is never saved.
export const TAB_IDS = ['overview', 'queues', 'waiting', 'live', 'ivr', 'agents'];
export const VIEW_DEFAULTS = {
  tab: 'overview',
  queues:  { health: 'all', sort: 'attention' },
  waiting: { state: 'all', over: false, sort: 'attention' },
  live:    { sort: 'talk' },
  agents:  { state: 'all', sort: 'state', density: 'standard', hidden: [] },
};
// Agent floor columns that can be hidden (LO-4). Agent and Actions are always shown.
export const AGENT_COLUMNS = [['state', 'State'], ['instate', 'Time in state'], ['queues', 'Queues'], ['call', 'Current call'], ['calltime', 'Call time']];
const VIEW_ALLOWED = {
  queues:  { health: ['all', 'critical', 'warning', 'ok', 'idle', 'closed'], sort: ['attention', 'waiting', 'longest', 'sl', 'abandon', 'available', 'name'] },
  waiting: { state: ['all', 'Waiting', 'Ringing'], over: [true, false], sort: ['attention', 'wait', 'newest', 'sla', 'queue', 'agent'] },
  live:    { sort: ['talk', 'newest', 'queue', 'agent'] },
  agents:  { state: ['all', 'Idle', 'On Call', 'Ringing', 'On Break', 'Offline'], sort: ['state', 'duration', 'agent', 'ext', 'calldur', 'break', 'idle'],
             density: ['comfortable', 'standard', 'compact'] },
};
export function sanitizeView(raw) {
  const v = raw && typeof raw === 'object' ? raw : {};
  const out = { tab: TAB_IDS.includes(v.tab) ? v.tab : VIEW_DEFAULTS.tab };
  for (const [tab, fields] of Object.entries(VIEW_ALLOWED)) {
    const src = v[tab] && typeof v[tab] === 'object' ? v[tab] : {};
    out[tab] = {};
    for (const [k, allowed] of Object.entries(fields)) out[tab][k] = allowed.includes(src[k]) ? src[k] : VIEW_DEFAULTS[tab][k];
  }
  const cols = AGENT_COLUMNS.map(([id]) => id);
  out.agents.hidden = Array.isArray(v.agents?.hidden) ? [...new Set(v.agents.hidden.filter((c) => cols.includes(c)))] : [];
  return out;
}

const DEFAULTS = { scope: [], sets: [], view: sanitizeView(null) };

const strList = (v) => (Array.isArray(v) ? [...new Set(v.filter((x) => typeof x === 'string' && x))] : []);

export function sanitizePrefs(raw) {
  if (!raw || typeof raw !== 'object' || raw.v !== 1) return { ...DEFAULTS };
  const sets = (Array.isArray(raw.sets) ? raw.sets : [])
    .filter((s) => s && typeof s.name === 'string' && s.name.trim())
    .map((s) => ({ name: s.name.trim().slice(0, 40), queues: strList(s.queues) }))
    .filter((s) => s.queues.length)
    .slice(0, MAX_SETS);
  return { scope: strList(raw.scope), sets, view: sanitizeView(raw.view) };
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
