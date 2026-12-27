// ─────────────────────────────────────────────────────────────────────────────
// F-1 safety net — route-access matrix.
//
// Mounts the REAL route files and the REAL auth middleware in exactly the order of
// server.js, and sends one request per route × identity. Only the terminal handlers
// (controllers) and the services the route files call directly are replaced by
// stand-ins, so no request touches the database, FreeSWITCH or files.
// The expected outcome is the reviewed table in routeAccessMatrix.expected.js.
//
// Guards that keep this faithful:
//   1. the mount list below must equal the app.use/app.get lines of server.js;
//   2. every route registered in the route files must be in the expected table and
//      vice versa (a new route without a reviewed access rule fails the build).
// ─────────────────────────────────────────────────────────────────────────────
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import { EventEmitter } from 'node:events';
import { COLUMNS, POLICIES, ROUTES } from './routeAccessMatrix.expected.js';

const SECRET = 'matrix-test-secret';

vi.mock('../../../config/index.js', () => ({
  config: {
    env: 'test',
    jwt: { secret: 'matrix-test-secret' },
    telephony: { mode: 'HYBRID', ticketTtlMs: 30_000 },   // HYBRID: the browser-phone routes exist
    internalApi: { key: 'internal-test-key' },
    fs: {}, cors: { origin: '*' },
  },
}));

// ── Database stand-in: answers only the identity lookups (users / agents by key) ──
const DB = { users: new Map(), agents: new Map(), calls: [] };
vi.mock('../../../db/pool.js', () => ({
  query: async (sql, params = []) => {
    DB.calls.push(sql);
    const s = String(sql);
    if (/FROM\s+users\b/i.test(s) && /\bid\s*=\s*\$1/i.test(s)) {
      const u = DB.users.get(Number(params[0]));
      // 0d: the session column is only there for a token sid ($2); no sid → no session
      return { rows: u ? [{ ...u, session: params[1] ? u.session : null }] : [], rowCount: u ? 1 : 0 };
    }
    if (/FROM\s+agents\b/i.test(s) && /agent_id\s*=\s*\$1/i.test(s)) {
      const a = DB.agents.get(String(params[0]));
      return { rows: a ? [{ ...a, session: params[1] ? a.session : null }] : [], rowCount: a ? 1 : 0 };
    }
    return { rows: [], rowCount: 0 };
  },
  pool: { connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) },
}));

// ── Services the route files call directly ──
vi.mock('../../../services/eslService.js', () => ({
  checkQueueDrift: async () => ({ drift: [] }),
  eslApi: async () => '',
  isConnected: () => false,
  ccEvents: new EventEmitter(),
  cc: {},
}));
vi.mock('../../../utils/queueXml.js', () => ({
  generateCallcenterXml: async () => '<configuration/>',
  writeAndReloadXml: async () => ({ ok: true }),
}));
vi.mock('../../../services/systemHealthService.js', () => ({ makeGetSystemHealth: () => async () => ({ ok: true }) }));
vi.mock('../../../services/ttsService.js', () => ({ getTtsStatus: () => ({}) }));
vi.mock('../../../services/phonePresenceService.js', () => ({ phoneStatusOf: () => null, getPhonePresence: () => null }));
vi.mock('../../../services/socketRegistry.js', () => ({ revokeSockets: () => 0, registerIO() {} }));

// ── Controllers: every export becomes a "reached" stub (see helpers/routeStubs.js) ──
const { stub } = vi.hoisted(() => ({ stub: (rel) => async () => (await import('../helpers/routeStubs.js')).stubModule(rel) }));
vi.mock('../../../controllers/activityController.js', stub('controllers/activityController.js'));
vi.mock('../../../controllers/agentCallbacksController.js', stub('controllers/agentCallbacksController.js'));
vi.mock('../../../controllers/agentCallerHistoryController.js', stub('controllers/agentCallerHistoryController.js'));
vi.mock('../../../controllers/agentCallContextController.js', stub('controllers/agentCallContextController.js'));
vi.mock('../../../controllers/agentColleaguesController.js', stub('controllers/agentColleaguesController.js'));
vi.mock('../../../controllers/agentDeskController.js', stub('controllers/agentDeskController.js'));
vi.mock('../../../controllers/agentQualityController.js', stub('controllers/agentQualityController.js'));
vi.mock('../../../controllers/agentReportController.js', stub('controllers/agentReportController.js'));
vi.mock('../../../controllers/agentWrapupController.js', stub('controllers/agentWrapupController.js'));
vi.mock('../../../controllers/agentsController.js', stub('controllers/agentsController.js'));
vi.mock('../../../controllers/authController.js', stub('controllers/authController.js'));
vi.mock('../../../controllers/breakCodesController.js', stub('controllers/breakCodesController.js'));
vi.mock('../../../controllers/callControlController.js', stub('controllers/callControlController.js'));
vi.mock('../../../controllers/callbacksController.js', stub('controllers/callbacksController.js'));
vi.mock('../../../controllers/callsController.js', stub('controllers/callsController.js'));
vi.mock('../../../controllers/dispositionCodesController.js', stub('controllers/dispositionCodesController.js'));
vi.mock('../../../controllers/historyController.js', stub('controllers/historyController.js'));
vi.mock('../../../controllers/internalController.js', stub('controllers/internalController.js'));
vi.mock('../../../controllers/monitorController.js', stub('controllers/monitorController.js'));
vi.mock('../../../controllers/overflowController.js', stub('controllers/overflowController.js'));
vi.mock('../../../controllers/qualityController.js', stub('controllers/qualityController.js'));
vi.mock('../../../controllers/sessionsController.js', stub('controllers/sessionsController.js'));
vi.mock('../../../controllers/queuesController.js', stub('controllers/queuesController.js'));
vi.mock('../../../controllers/recordingsController.js', stub('controllers/recordingsController.js'));
vi.mock('../../../controllers/reportsController.js', stub('controllers/reportsController.js'));
vi.mock('../../../controllers/schedulesController.js', stub('controllers/schedulesController.js'));
vi.mock('../../../controllers/statsController.js', stub('controllers/statsController.js'));
vi.mock('../../../controllers/usersController.js', stub('controllers/usersController.js'));

const express = (await import('express')).default;
const { requireAuth } = await import('../../../middleware/auth.js');
const { createErrorHandler } = await import('../../../middleware/errorHandler.js');
const R = {
  authRoutes:             (await import('../../../routes/auth.js')).default,
  usersRoutes:            (await import('../../../routes/users.js')).default,
  agentsRoutes:           (await import('../../../routes/agents.js')).default,
  queuesRoutes:           (await import('../../../routes/queues.js')).default,
  callsRoutes:            (await import('../../../routes/calls.js')).default,
  statsRoutes:            (await import('../../../routes/stats.js')).default,
  reportsRoutes:          (await import('../../../routes/reports.js')).default,
  breakCodesRoutes:       (await import('../../../routes/breakCodes.js')).default,
  agentDeskRoutes:        (await import('../../../routes/agentDesk.js')).default,
  dispositionCodesRoutes: (await import('../../../routes/dispositionCodes.js')).default,
  activityRoutes:         (await import('../../../routes/activity.js')).default,
  callbacksRoutes:        (await import('../../../routes/callbacks.js')).default,
  schedulesRoutes:        (await import('../../../routes/schedules.js')).default,
  internalRoutes:         (await import('../../../routes/internal.js')).default,
  systemHealthRoutes:     (await import('../../../routes/systemHealth.js')).default,
  recordingsRoutes:       (await import('../../../routes/recordings.js')).default,
  settingsRoutes:         (await import('../../../routes/settings.js')).default,
  qualityRoutes:          (await import('../../../routes/quality.js')).default,
  securityRoutes:         (await import('../../../routes/security.js')).default,
};

// The mount sequence of server.js (checked against the file below). "inline" = a handler
// written in server.js itself; those are reproduced here as plain 200 handlers.
const MOUNTS = [
  ['get', '/api/health', 'inline'],
  ['get', '/api/health/ready', 'inline'],
  ['use', '/api/agent-desk', 'agentDeskRoutes'],
  ['use', '/internal/v1', 'internalRoutes'],
  ['use', '/api/auth', 'authRoutes'],
  ['use', '/api/recordings', 'recordingsRoutes'],
  ['use', '/api', 'requireAuth'],
  ['use', '/api/users', 'usersRoutes'],
  ['use', '/api/agents', 'agentsRoutes'],
  ['use', '/api/queues', 'queuesRoutes'],
  ['use', '/api/calls', 'callsRoutes'],
  ['use', '/api/stats', 'statsRoutes'],
  ['use', '/api/reports', 'reportsRoutes'],
  ['use', '/api/break-codes', 'breakCodesRoutes'],
  ['use', '/api/disposition-codes', 'dispositionCodesRoutes'],
  ['use', '/api/activity', 'activityRoutes'],
  ['use', '/api/callbacks', 'callbacksRoutes'],
  ['use', '/api/schedules', 'schedulesRoutes'],
  ['use', '/api/system-health', 'systemHealthRoutes'],
  ['use', '/api/settings', 'settingsRoutes'],
  ['use', '/api/quality', 'qualityRoutes'],
  ['use', '/api/security', 'securityRoutes'],
  ['get', '/api/telephony/config', 'inline'],
];

function buildApp() {
  const app = express();
  app.use(express.json());
  for (const [method, p, name] of MOUNTS) {
    if (name === 'inline') app[method](p, (_req, res) => res.status(200).json({ reached: p }));
    else if (name === 'requireAuth') app.use(p, requireAuth);
    else app.use(p, R[name]);
  }
  app.use(createErrorHandler({ env: 'test' }));
  return app;
}

// ── Identities (see routeAccessMatrix.expected.js for the columns) ──
const NOW_S = Math.floor(Date.now() / 1000);
const HOUR_AGO_S = NOW_S - 3600;
const RESET_AT = new Date((NOW_S - 60) * 1000);   // reset done one minute ago
const PERM_COLS = {
  rep: 'view_reports', cas: 'change_agent_state', mbc: 'manage_break_codes', mdi: 'manage_dispositions',
  vci: 'view_caller_id', val: 'view_activity_log', mbh: 'manage_business_hours', evc: 'evaluate_calls',
};

// 0d: every identity has an open sign-in session (the `session` column of the person row)
// and a token with its sid — except the "Old" columns (a token from before 0d, no sid).
const SID = '11111111-1111-4111-8111-111111111111';
const OPEN = () => ({ state: 'open', expiresAt: new Date(Date.now() + 3600_000).toISOString() });
function staff(id, username, role, permissions, { dbRole = role, dbPerms = permissions, deleted = false, validAfter = null, iat, sid = SID } = {}) {
  if (!deleted) {
    DB.users.set(id, { id, username, role: dbRole, permissions: dbPerms, monitor_extension: null, monitor_gateway: null,
      sessions_valid_after: validAfter, session: OPEN() });
  }
  const payload = { id, username, role, permissions };
  if (sid) payload.sid = sid;
  if (iat) payload.iat = iat;
  return jwt.sign(payload, SECRET, { expiresIn: '8h' });
}
function agentTok(agentId, { active = true, deleted = false, validAfter = null, iat, sid = SID } = {}) {
  if (!deleted) DB.agents.set(agentId, { agent_id: agentId, full_name: `Agent ${agentId}`, active, sessions_valid_after: validAfter, session: OPEN() });
  const payload = { agentId, fullName: `Agent ${agentId}`, role: 'agent' };
  if (sid) payload.sid = sid;
  if (iat) payload.iat = iat;
  return jwt.sign(payload, SECRET, { expiresIn: '12h' });
}

const TOKENS = {};
function makeIdentities() {
  TOKENS.anon = null;
  TOKENS.agent = agentTok('agent1');
  TOKENS.sup = staff(10, 'sup', 'supervisor', []);
  let id = 11;
  for (const [col, perm] of Object.entries(PERM_COLS)) TOKENS[col] = staff(id++, `sup_${col}`, 'supervisor', [perm]);
  TOKENS.admin = staff(1, 'admin', 'admin', []);
  TOKENS.supDel = staff(99, 'gone', 'supervisor', [], { deleted: true });
  TOKENS.admDem = staff(2, 'demoted', 'admin', [], { dbRole: 'supervisor', dbPerms: [] });
  TOKENS.supPerm = staff(3, 'narrowed', 'supervisor', ['view_reports'], { dbPerms: [] });
  TOKENS.admReset = staff(4, 'resetadmin', 'admin', [], { validAfter: RESET_AT, iat: HOUR_AGO_S });
  TOKENS.agInact = agentTok('agent_inactive', { active: false });
  TOKENS.agDel = agentTok('agent_deleted', { deleted: true });
  TOKENS.agReset = agentTok('agent_reset', { validAfter: RESET_AT, iat: HOUR_AGO_S });
  TOKENS.admOld = staff(5, 'oldadmin', 'admin', [], { sid: null });
  TOKENS.agOld = agentTok('agent_old', { sid: null });
}

// ── Route discovery from the real routers ──
function routesOf() {
  const out = [];
  for (const [method, p, name] of MOUNTS) {
    if (name === 'inline') { out.push(`${method.toUpperCase()} ${p}`); continue; }
    if (name === 'requireAuth') continue;
    for (const layer of R[name].stack) {
      if (!layer.route) continue;
      for (const m of Object.keys(layer.route.methods)) {
        const sub = layer.route.path === '/' ? '' : layer.route.path;
        out.push(`${m.toUpperCase()} ${p}${sub}`);
      }
    }
  }
  return out;
}

const SAMPLE = { callUuid: 'c0ffee00-0000-4000-8000-000000000001', id: '1', cid: '2', version: '1' };
const concrete = (p) => p.replace(/:(\w+)/g, (_m, k) => SAMPLE[k] ?? 'x1');

let server; let base;
beforeAll(async () => {
  makeIdentities();
  server = buildApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((r) => server.close(r)));

async function outcome(method, p, token) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + concrete(p), { method, headers, body: method === 'GET' ? undefined : '{}' });
  await res.text();
  if (res.status === 200) return 'H';
  return String(res.status);
}

async function actualMatrix() {
  const out = {};
  for (const key of Object.keys(ROUTES)) {
    const [method, p] = key.split(' ');
    out[key] = await Promise.all(COLUMNS.map((c) => outcome(method, p, TOKENS[c])));
  }
  return out;
}

describe('route-access matrix (F-1 safety net)', () => {
  it('the test mounts the app exactly like server.js', () => {
    const src = fs.readFileSync(path.resolve(import.meta.dirname, '../../../server.js'), 'utf8');
    // Every app.<method>( call, with any quote style, wherever it is in the file.
    const calls = [...src.matchAll(/\bapp\.(get|post|put|patch|delete|all|use|options|head)\(\s*(?:(['"`])([^'"`]*)\2\s*,\s*)?([^\n]*)/g)]
      .map((m) => ({ method: m[1], path: m[3] ?? null, rest: m[4] }));
    const withPath = calls.filter((c) => c.path !== null && (c.path.startsWith('/api') || c.path.startsWith('/internal')))
      .map((c) => {
        const ident = /^([A-Za-z_]\w*)\s*[),]/.exec(c.rest)?.[1];
        return [c.method, c.path, ident && ident !== 'async' ? ident : 'inline'];
      });
    expect(withPath).toEqual(MOUNTS);
    // Paths outside /api and /internal: only the metrics endpoint.
    expect(calls.filter((c) => c.path !== null && !c.path.startsWith('/api') && !c.path.startsWith('/internal'))
      .map((c) => `${c.method} ${c.path}`)).toEqual(['get /metrics']);
    // app.use without a path = global middleware: only this reviewed list (no router mounted at the root).
    expect(calls.filter((c) => c.path === null).map((c) => `${c.method} ${c.rest.split(/[\s(),]/)[0]}`)).toEqual([
      'use requestId', 'use metrics.middleware', 'use securityHeaders', 'use cors', 'use express.json',
      'use requestLogger', 'use createErrorHandler',
    ]);
  });

  it('no route file hides routes in a nested router (router.use with its own stack)', () => {
    for (const [, p, name] of MOUNTS) {
      if (name === 'inline' || name === 'requireAuth') continue;
      for (const layer of R[name].stack) {
        if (!layer.route) expect(Array.isArray(layer.handle?.stack), `${p}: nested router`).toBe(false);
      }
    }
  });

  it('every registered route has a reviewed access rule, and every rule a route', () => {
    const registered = routesOf().sort();
    expect(registered).toEqual(Object.keys(ROUTES).sort());
    for (const rule of Object.values(ROUTES)) expect(POLICIES[rule], rule).toBeTruthy();
    for (const [name, row] of Object.entries(POLICIES)) expect(row.trim().split(/\s+/).length, name).toBe(COLUMNS.length);
  });

  it('every route × identity reaches exactly the reviewed outcome', async () => {
    const actual = await actualMatrix();
    const diffs = [];
    for (const [key, rule] of Object.entries(ROUTES)) {
      const want = POLICIES[rule].trim().split(/\s+/);
      COLUMNS.forEach((c, i) => {
        if (actual[key][i] !== want[i]) diffs.push(`${key} [${c}] expected ${want[i]} (${rule}) got ${actual[key][i]}`);
      });
    }
    expect(diffs).toEqual([]);
  }, 60_000);
});
