// Live Operations workspace preferences (LO-2): the queue scope and saved queue sets; tab view (LO-3/4); saved views (LO-5).
// Kept in THIS browser only, per signed-in user, under one versioned key. Nothing is sent to the server.
// Bad, old or foreign data falls back to the defaults silently.
import { useCallback, useEffect, useState } from 'react';
import { sanitizeKpi, KPI_DEFAULTS } from './kpis.js';

export const PREFS_KEY = 'fscc.liveops.v1';
export const MAX_SETS = 10;
export const MAX_VIEWS = 10;
// Workspace tabs (LO-3): which tab is open and each tab's chips and sort. Search text is never saved.
// LO-6c: display order — the two lists supervisors live in come first. Saved views store ids, so order never matters there.
export const TAB_IDS = ['overview', 'agents', 'waiting', 'live', 'queues', 'ivr'];
export const VIEW_DEFAULTS = {
  tab: 'overview',
  queues:  { health: 'all', sort: 'attention' },
  waiting: { state: 'all', over: false, sort: 'attention' },
  live:    { sort: 'talk' },
  agents:  { state: 'all', attn: false, group: 'state', sort: 'duration', density: 'standard', hidden: [], extra: [] },
};
// Agent floor columns that can be hidden (LO-4; LO-6c: state + time in one cell, Phone column). Agent and Actions are always shown.
export const AGENT_COLUMNS = [['state', 'State · time'], ['phone', 'Phone'], ['queues', 'Queues'], ['call', 'Current call']];
// Off by default, switched on in the column picker (LO-6c): Call time repeats the state time of an agent on a call.
export const OPTIONAL_COLUMNS = [['calltime', 'Call time']];
const VIEW_ALLOWED = {
  queues:  { health: ['all', 'critical', 'warning', 'ok', 'idle', 'closed'], sort: ['attention', 'waiting', 'longest', 'sl', 'abandon', 'available', 'name'] },
  waiting: { state: ['all', 'Waiting', 'Ringing'], over: [true, false], sort: ['attention', 'wait', 'newest', 'sla', 'queue', 'agent'] },
  live:    { sort: ['talk', 'newest', 'queue', 'agent'] },
  agents:  { state: ['all', 'Idle', 'On Call', 'Ringing', 'On Break', 'Offline'], attn: [true, false], group: ['state', 'queue', 'none'],
             sort: ['state', 'duration', 'agent', 'ext', 'calldur', 'break', 'idle'], density: ['comfortable', 'standard', 'compact'] },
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
  // Kept in column order, so the same columns hidden in any click order are the same view.
  out.agents.hidden = Array.isArray(v.agents?.hidden) ? cols.filter((c) => v.agents.hidden.includes(c)) : [];
  out.agents.extra = Array.isArray(v.agents?.extra) ? OPTIONAL_COLUMNS.map(([id]) => id).filter((c) => v.agents.extra.includes(c)) : [];
  return out;
}

// kpi (LO-6a): which figures the KPI strip shows and whether it is collapsed. Display only — not part of a saved view.
// panelW (LO-6b): width of the details panel beside the list. attention (LO-6c): long call / long break after N minutes
// (0 = off). Both are this user's display settings, not part of a saved view.
export const PANEL_W = { min: 360, max: 560, def: 400 };
export const ATTENTION_DEFAULTS = { call: 10, brk: 30 };
const DEFAULTS = { scope: [], sets: [], view: sanitizeView(null), views: [], landing: null, kpi: KPI_DEFAULTS,
  panelW: PANEL_W.def, attention: ATTENTION_DEFAULTS };
const minutes = (v, def) => (Number.isInteger(v) && v >= 0 && v <= 240 ? v : def);
export const sanitizeAttention = (a) => ({
  call: minutes(a?.call, ATTENTION_DEFAULTS.call), brk: minutes(a?.brk, ATTENTION_DEFAULTS.brk),
});
const sanitizePanelW = (w) => (Number.isFinite(w) ? Math.round(Math.min(PANEL_W.max, Math.max(PANEL_W.min, w))) : PANEL_W.def);

const strList = (v) => (Array.isArray(v) ? [...new Set(v.filter((x) => typeof x === 'string' && x))] : []);

export function sanitizePrefs(raw) {
  if (!raw || typeof raw !== 'object' || raw.v !== 1) return { ...DEFAULTS };
  const sets = (Array.isArray(raw.sets) ? raw.sets : [])
    .filter((s) => s && typeof s.name === 'string' && s.name.trim())
    .map((s) => ({ name: s.name.trim().slice(0, 40), queues: strList(s.queues) }))
    .filter((s) => s.queues.length)
    .slice(0, MAX_SETS);
  // Saved views (LO-5): a name + the whole screen (scope + tab + every tab's chips, sort, density, columns).
  const seen = new Set();
  const views = (Array.isArray(raw.views) ? raw.views : [])
    .filter((v) => v && typeof v.name === 'string' && v.name.trim())
    .map((v) => ({ name: v.name.trim().slice(0, 40), scope: strList(v.scope), view: sanitizeView(v.view) }))
    .filter((v) => !seen.has(v.name) && seen.add(v.name))
    .slice(0, MAX_VIEWS);
  const landing = typeof raw.landing === 'string' && views.some((v) => v.name === raw.landing) ? raw.landing : null;
  return { scope: strList(raw.scope), sets, view: sanitizeView(raw.view), views, landing, kpi: sanitizeKpi(raw.kpi),
    panelW: sanitizePanelW(raw.panelW), attention: sanitizeAttention(raw.attention) };
}

// Same screen? Used to show which saved view is on screen.
export const sameScreen = (a, b) => JSON.stringify([[...a.scope].sort(), a.view]) === JSON.stringify([[...b.scope].sort(), b.view]);

// On page load: the opening view if one is set, else the last screen.
export function withLanding(p) {
  const v = p.landing && p.views.find((x) => x.name === p.landing);
  return v ? { ...p, scope: v.scope, view: v.view } : p;
}

const keyFor = (userId) => `${PREFS_KEY}:${userId ?? 'anon'}`;

export function loadPrefs(userId) {
  try { return sanitizePrefs(JSON.parse(localStorage.getItem(keyFor(userId)) || 'null')); }
  catch { return { ...DEFAULTS }; }
}

export function useWorkspacePrefs(userId) {
  const [prefs, setPrefs] = useState(() => withLanding(loadPrefs(userId)));
  useEffect(() => { setPrefs(withLanding(loadPrefs(userId))); }, [userId]);
  const update = useCallback((patch) => setPrefs((p) => {
    const next = sanitizePrefs({ v: 1, ...p, ...(typeof patch === 'function' ? patch(p) : patch) });
    try { localStorage.setItem(keyFor(userId), JSON.stringify({ v: 1, ...next })); } catch { /* storage full / blocked: keep in memory */ }
    return next;
  }), [userId]);
  return [prefs, update];
}
