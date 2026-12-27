import axios from 'axios';
import { getToken, setToken } from '../hooks/useAuth.js';
import { endSession } from '../lib/session.js';
import { installActivityTracker, isUserActive } from '../lib/userActivity.js';
import { isServerTrouble, noteServerOk, noteServerTrouble } from '../lib/authHealth.js';
import { clearSessionExpiry, setSessionExpiry } from '../lib/sessionExpiry.js';

// FS-CC 0d: real key / click / focus input in the last 60 s → `X-User-Active: 1`.
installActivityTracker();

// VITE_API_URL is baked in at build time:
//   Dev  (npm run dev):  /api      — Vite proxy forwards /api/* → cc-backend:4000
//   Prod (Docker/nginx): /cc/api   — nginx routes /cc/api/* → cc-backend /api/*
// Never hardcode an IP or absolute URL here — the proxy/nginx handles routing.
const API_URL = import.meta.env.VITE_API_URL || '/api';

export const api = axios.create({
  baseURL: API_URL,
  timeout: 10_000,
});

// Attach JWT on every request (+ the "someone is using the portal" mark, FS-CC 0d)
api.interceptors.request.use(cfg => {
  const token = getToken();
  if (token) {
    cfg.headers.Authorization = `Bearer ${token}`;
    if (isUserActive()) cfg.headers['X-User-Active'] = '1';
  }
  return cfg;
});

// A request sent with an older token while a new one was stored (own password reset or
// in-place sign-in returns a fresh token): its answer belongs to the old session.
// FS-CC 0d Renew: while the in-place sign-in is in flight, the server may already have ended
// the old session as 'renewed' — a background poll with the old token then gets 401 before
// the new token is stored. Such a 401 is held, not acted on; when the renew settles it is
// dropped if a new token was stored, and acted on if the old token is still the one in use.
let renewingToken = null;
let held401 = null;

function sentWithOldToken(config) {
  const sent = config?.headers?.Authorization;
  const now = getToken();
  return Boolean(sent && now && sent !== `Bearer ${now}`);
}

// 401 on an authenticated call = the session has ended (F-1a P2: user removed, demoted,
// password reset, token expired; older servers send no `code`). lib/session.js clears the
// token once, remembers the page and shows one message on the login page. The sign-in
// request itself uses plain axios below, so a wrong password never lands here.
// FS-CC 0d: 401 `session_revoked` carries `reason` (+ `endedBy`) for the login page's message.
// 503 `auth_unavailable` and every other 5xx never sign out: the token stays, a short note
// shows, background polls slow down (lib/authHealth.js).
api.interceptors.response.use(
  r => {
    noteServerOk();
    const exp = r?.headers?.['x-session-expires-at'];
    if (exp && !sentWithOldToken(r.config)) setSessionExpiry(exp);
    return r;
  },
  err => {
    const stale = sentWithOldToken(err.config);
    if (err.response?.status === 401 && !stale) {
      const body = err.response.data || {};
      const revoked = body.code === 'session_revoked';
      const ending = {
        withNotice: Boolean(err.config?.headers?.Authorization),
        reason:     revoked ? body.reason : undefined,
        endedBy:    revoked ? body.endedBy : undefined,
      };
      if (renewingToken && err.config?.headers?.Authorization === `Bearer ${renewingToken}`) held401 = held401 || ending;
      else endSession(ending);
    } else if (isServerTrouble(err)) {
      noteServerTrouble(err);
    } else if (err.response) {
      noteServerOk();          // the server answered (4xx / 500): it can check the sign-in
    }
    return Promise.reject(err);
  }
);

// Auth API (no JWT — uses same relative base so proxy handles routing)
export const Auth = {
  // `renewToken` (FS-CC 0d "Renew"): the in-place sign-in sends the current token, so the
  // server ends the old session as 'renewed' instead of leaving it open. The Login page sends none.
  login: (username, password, renewToken) =>
    axios.post(`${API_URL}/auth/login`, { username, password },
      renewToken ? { headers: { Authorization: `Bearer ${renewToken}` } } : undefined).then(r => r.data),
  // FS-CC 0d: end this session on the server before the token is cleared. Plain axios on
  // purpose (a 401 here must not start the "session ended" flow); never throws — the
  // caller clears the token locally whatever happens.
  logout: async () => {
    const token = getToken();
    if (!token) return false;
    try {
      await axios.post(`${API_URL}/auth/logout`, null, { headers: { Authorization: `Bearer ${token}` }, timeout: 5000 });
      return true;
    } catch { return false; }
  },
};

/**
 * FS-CC 0d Renew — the in-place sign-in: sends the current token with the sign-in, stores the
 * new token and time limit (no page reload). Throws the sign-in error (wrong password …).
 */
export async function renewSession(username, password) {
  const old = getToken();
  renewingToken = old; held401 = null;
  try {
    const res = await Auth.login(username, password, old);
    if (!res?.token) throw new Error('Sign-in failed. Please try again.');
    setToken(res.token);
    if (res.session?.expiresAt) setSessionExpiry(res.session.expiresAt);
    else clearSessionExpiry();                       // the next answer brings the new limit
    return res;
  } finally {
    const held = held401;
    renewingToken = null; held401 = null;
    if (held && old && getToken() === old) endSession(held);   // not renewed: that 401 was real
  }
}

// ---- Users (admin only) ----
export const Users = {
  list:              ()                   => api.get('/users').then(r => r.data),
  create:            (payload)            => api.post('/users', payload).then(r => r.data),
  update:            (id, payload)        => api.put(`/users/${id}`, payload).then(r => r.data),
  remove:            (id)                 => api.delete(`/users/${id}`),
  resetPassword:     (id, password)       => api.post(`/users/${id}/reset-password`, { password }).then(r => r.data),
  updatePermissions: (id, permissions)    => api.patch(`/users/${id}/permissions`, { permissions }).then(r => r.data),
  // M3: the phone FreeSWITCH rings when this user presses Listen (null clears it).
  // gateway: null = on this system; a gateway name = on another phone system (Avaya, Cisco, …).
  setMonitorExtension: (id, extension, gateway = null) =>
    api.put(`/users/${id}/monitor-extension`, { extension, gateway }).then(r => r.data),
  // M5: the queues a supervisor manages (whose recordings they may play). Admins only.
  queues:    (id)                 => api.get(`/users/${id}/queues`).then(r => r.data),
  setQueues: (id, queueIds)       => api.put(`/users/${id}/queues`, { queueIds }).then(r => r.data),
};

// ---- Agents ----
// Customer telephony mode (CP3) — read-only.
export const Telephony = {
  config: () => api.get('/telephony/config').then(r => r.data),
};

export const Agents = {
  list:      ()              => api.get('/agents').then(r => r.data),
  get:       (id)            => api.get(`/agents/${id}`).then(r => r.data),
  history:   (id)            => api.get(`/agents/${id}/history`).then(r => r.data),
  create:    (payload)       => api.post('/agents', payload).then(r => r.data),
  update:    (id, payload)   => api.put(`/agents/${id}`, payload).then(r => r.data),
  remove:    (id)            => api.delete(`/agents/${id}`),
  setStatus: (id, status)    => api.post(`/agents/${id}/status`, { status }).then(r => r.data),
  setState:  (id, state)     => api.post(`/agents/${id}/state`,  { state  }).then(r => r.data),
  setPin:    (id, pin)       => api.post(`/agents/${id}/set-pin`, { pin   }).then(r => r.data),
};

// ---- Queues ----
export const Queues = {
  list:       ()              => api.get('/queues').then(r => r.data),
  drift:      ()              => api.get('/queues/drift').then(r => r.data),
  get:       (name)          => api.get(`/queues/${encodeURIComponent(name)}`).then(r => r.data),
  create:     (payload)       => api.post('/queues', payload).then(r => r.data),
  update:     (name, payload) => api.put(`/queues/${encodeURIComponent(name)}`, payload).then(r => r.data),
  remove:     (name)          => api.delete(`/queues/${encodeURIComponent(name)}`),
  addTier:    (name, payload) => api.post(`/queues/${encodeURIComponent(name)}/tiers`, payload).then(r => r.data),
  setTier:    (name, agentId, payload) => api.put(`/queues/${encodeURIComponent(name)}/tiers/${agentId}`, payload).then(r => r.data),
  removeTier: (name, agentId) => api.delete(`/queues/${encodeURIComponent(name)}/tiers/${agentId}`),
  // Callback rules per queue (M8 part 3a)
  callbackSettings:     (name)           => api.get(`/queues/${encodeURIComponent(name)}/callback-settings`).then(r => r.data),
  saveCallbackSettings: (name, payload)  => api.put(`/queues/${encodeURIComponent(name)}/callback-settings`, payload).then(r => r.data),
  // Opening hours per queue (M4a): which schedule, and what callers get when closed
  hours:     (name)           => api.get(`/queues/${encodeURIComponent(name)}/hours`).then(r => r.data),
  saveHours: (name, payload)  => api.put(`/queues/${encodeURIComponent(name)}/hours`, payload).then(r => r.data),
  // When the queue lets a caller go (no agent / nobody answered): retries, then a final step
  overflow:     (name)          => api.get(`/queues/${encodeURIComponent(name)}/overflow`).then(r => r.data),
  saveOverflow: (name, payload) => api.put(`/queues/${encodeURIComponent(name)}/overflow`, payload).then(r => r.data),
  // Apply to FreeSWITCH: preview of callcenter.conf.xml, then write + reload
  previewXml: ()                => api.get('/queues/preview-xml', { responseType: 'text' }).then(r => r.data),
  applyXml:   ()                => api.post('/queues/export-xml').then(r => r.data),
};

// ---- Business hours (M4a; read = staff, write = manage_business_hours) ----
// OPS-10 — read-only system health (admins only).
export const SystemHealthApi = {
  get: (fresh = false) => api.get('/system-health', { params: fresh ? { fresh: 1 } : {}, timeout: 15_000 }).then(r => r.data),
};

export const Schedules = {
  list:        ()              => api.get('/schedules').then(r => r.data),
  queueStatus: ()              => api.get('/schedules/queue-status').then(r => r.data),
  phoneStatus: ()              => api.get('/schedules/phone-status').then(r => r.data),
  get:         (id)            => api.get(`/schedules/${id}`).then(r => r.data),
  create:      (payload)       => api.post('/schedules', payload).then(r => r.data),
  update:      (id, payload)   => api.put(`/schedules/${id}`, payload).then(r => r.data),
  remove:      (id)            => api.delete(`/schedules/${id}`),
  addClosure:    (id, payload)      => api.post(`/schedules/${id}/closures`, payload).then(r => r.data),
  updateClosure: (id, cid, payload) => api.put(`/schedules/${id}/closures/${cid}`, payload).then(r => r.data),
  removeClosure: (id, cid)          => api.delete(`/schedules/${id}/closures/${cid}`),
  check:       (id, date, time) => api.get(`/schedules/${id}/check`, { params: { date, time } }).then(r => r.data),
};

// ---- Live calls ----
export const Calls = {
  live:     () => api.get('/calls/live').then(r => r.data),
  prequeue: () => api.get('/calls/prequeue').then(r => r.data),
  // Supervisor: end a call stuck in FreeSWITCH (audited server-side).
  forceHangup: (callUuid) => api.post(`/calls/${encodeURIComponent(callUuid)}/force-hangup`).then(r => r.data),
  // M3: supervisor monitoring (listen / whisper / barge), audited server-side.
  monitorCurrent: ()               => api.get('/calls/monitor/current').then(r => r.data),
  monitorStart:   (callUuid)       => api.post(`/calls/${encodeURIComponent(callUuid)}/monitor`).then(r => r.data),
  monitorMode:    (callUuid, mode) => api.put(`/calls/${encodeURIComponent(callUuid)}/monitor`, { mode }).then(r => r.data),
  monitorStop:    (callUuid)       => api.delete(`/calls/${encodeURIComponent(callUuid)}/monitor`).then(r => r.data),
};

// ---- Stats / Reports ----
export const Stats = {
  dashboard:    () => api.get('/stats/dashboard').then(r => r.data),
  queues:       () => api.get('/stats/queues').then(r => r.data),
  businessDate: () => api.get('/stats/business-date').then(r => r.data),
  liveAgents:   () => api.get('/stats/live-agents').then(r => r.data),
  callsTrend:   () => api.get('/stats/calls-trend').then(r => r.data),
  utilization:  () => api.get('/stats/utilization-today').then(r => r.data),
};

export const Reports = {
  queuePerformance: (params) => api.get('/reports/queue-performance', { params }).then(r => r.data),
  agentPerformance: (params) => api.get('/reports/agent-performance', { params }).then(r => r.data),
  agentDaily:       (params) => api.get('/reports/agent-daily',        { params }).then(r => r.data),
  ivrPaths:         (params) => api.get('/reports/ivr-paths',         { params }).then(r => r.data),
  callReasons:      (params) => api.get('/reports/call-reasons',      { params }).then(r => r.data),
  callVolume:       (params) => api.get('/reports/call-volume',        { params }).then(r => r.data),
  cdr:              (params) => api.get('/reports/cdr',                { params }).then(r => r.data),
  // CSV through the API client (sends the login token); the page saves the Blob.
  // A plain <a href> link cannot carry the token, so the server answered 401.
  exportFile: (type, params = {}) =>
    api.get('/reports/export', { params: { type, format: 'csv', ...params }, responseType: 'blob', timeout: 30_000 }).then(r => r.data),

  // ── Phase 2: agent session + activity endpoints ────────────────────────────
  agentSessions:       (params)          => api.get('/reports/agent-sessions',                  { params }).then(r => r.data),
  agentSessionsList:   (agentId, params) => api.get(`/reports/agent-sessions/${agentId}`,       { params }).then(r => r.data),
  agentActivity:       (params)          => api.get('/reports/agent-activity',                   { params }).then(r => r.data),
  agentActivityDetail: (agentId, params) => api.get(`/reports/agent-activity/${agentId}`,       { params }).then(r => r.data),
  agentStateEvents:    (agentId, params) => api.get(`/reports/agent-state-events/${agentId}`,   { params }).then(r => r.data),

  // ── Phase 4/5: supervisor break + call history (paginated) ─────────────────
  breakHistory:        (params)          => api.get('/reports/break-history', { params }).then(r => r.data),
  callHistory:         (params)          => api.get('/reports/call-history',  { params }).then(r => r.data),
};

// ---- Call recording (M5) ----
// <audio> cannot send the login token, so each listen asks for a short-lived ticket URL first.
export const Recordings = {
  ticket:  (callUuid, download = false) =>
    api.post(`/recordings/${encodeURIComponent(callUuid)}/ticket`, download ? { download: true } : {}).then(r => r.data),
  setHold: (callUuid, legalHold) =>
    api.put(`/recordings/${encodeURIComponent(callUuid)}/hold`, { legalHold }).then(r => r.data),
};

export const RecordingSettings = {
  get:  ()        => api.get('/settings/recording').then(r => r.data),
  save: (payload) => api.put('/settings/recording', payload).then(r => r.data),
};

// ---- Break-code administration (requires manage_break_codes; admin implicit) ----
export const BreakCodes = {
  list:      (params)      => api.get('/break-codes', { params }).then(r => r.data),
  create:    (payload)     => api.post('/break-codes', payload).then(r => r.data),
  update:    (id, payload) => api.put(`/break-codes/${id}`, payload).then(r => r.data),
  setStatus: (id, active)  => api.patch(`/break-codes/${id}/status`, { active }).then(r => r.data),
};

// ---- Call outcomes / dispositions (requires manage_dispositions; admin implicit) ----
// 0d PR 2b: sign-in sessions (Security → Active sessions). The server decides the scope.
export const Sessions = {
  list:      (params) => api.get('/security/sessions', { params }).then(r => r.data),
  end:       (sid, reason) => api.post(`/security/sessions/${encodeURIComponent(sid)}/end`, { reason }).then(r => r.data),
  endPerson: (kind, id, reason) => api.post(`/security/people/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/end-sessions`, { reason }).then(r => r.data),
};

export const Activity = {
  list: (params) => api.get('/activity', { params }).then(r => r.data),
};

export const DispositionCodes = {
  list:      ()                 => api.get('/disposition-codes').then(r => r.data),
  create:    (payload)          => api.post('/disposition-codes', payload).then(r => r.data),
  update:    (id, payload)      => api.put(`/disposition-codes/${id}`, payload).then(r => r.data),
  setStatus: (id, active)       => api.patch(`/disposition-codes/${id}/status`, { active }).then(r => r.data),
  setQueue:  (queueId, codeIds) => api.put(`/disposition-codes/queues/${queueId}`, { code_ids: codeIds }).then(r => r.data),
};

// ---- Callbacks (M8 part 3a; supervisors and admins) ----
export const Callbacks = {
  list:    (params = {}) => api.get('/callbacks', { params }).then(r => r.data),
  cancel:  (id)          => api.post(`/callbacks/${encodeURIComponent(id)}/cancel`).then(r => r.data),
  release: (id)          => api.post(`/callbacks/${encodeURIComponent(id)}/release`).then(r => r.data),
};

// ---- Quality scoring (QM1): forms, evaluations, disputes, report ----
// Admins build forms; admins and supervisors with "Evaluate calls" score calls in their queues.
// A call or evaluation outside the user's queues answers 404 (like recordings).
const qid = (v) => encodeURIComponent(v);
export const Quality = {
  forms:        ()             => api.get('/quality/forms').then(r => r.data),
  form:         (id)           => api.get(`/quality/forms/${qid(id)}`).then(r => r.data),
  formVersion:  (id, version)  => api.get(`/quality/forms/${qid(id)}/versions/${qid(version)}`).then(r => r.data),
  createForm:   (payload)      => api.post('/quality/forms', payload).then(r => r.data),
  updateForm:   (id, payload)  => api.put(`/quality/forms/${qid(id)}`, payload).then(r => r.data),
  publishForm:  (id)           => api.post(`/quality/forms/${qid(id)}/publish`).then(r => r.data),
  discardDraft: (id)           => api.delete(`/quality/forms/${qid(id)}/draft`).then(r => r.data),
  retireForm:   (id)           => api.post(`/quality/forms/${qid(id)}/retire`).then(r => r.data),
  deleteForm:   (id)           => api.delete(`/quality/forms/${qid(id)}`),
  call:         (callUuid)     => api.get(`/quality/calls/${qid(callUuid)}`).then(r => r.data),
  evaluations:  (params)       => api.get('/quality/evaluations', { params }).then(r => r.data),
  evaluation:   (id)           => api.get(`/quality/evaluations/${qid(id)}`).then(r => r.data),
  createEvaluation: (payload)  => api.post('/quality/evaluations', payload).then(r => r.data),
  updateEvaluation: (id, payload) => api.put(`/quality/evaluations/${qid(id)}`, payload).then(r => r.data),
  deleteEvaluation: (id, reason)  => api.delete(`/quality/evaluations/${qid(id)}`, { data: { reason } }),
  replyDispute: (id, payload)  => api.post(`/quality/evaluations/${qid(id)}/dispute-reply`, payload).then(r => r.data),
  report:       (params)       => api.get('/quality/report', { params }).then(r => r.data),
  // CSV through the API (sends the login token); the page saves the Blob.
  exportReport: (params)       => api.get('/quality/report/export', { params, responseType: 'blob', timeout: 30_000 }).then(r => r.data),
};
