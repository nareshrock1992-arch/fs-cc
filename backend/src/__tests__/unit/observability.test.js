/**
 * CN-4 monitoring: request IDs, LOG_FORMAT=json, /metrics access + bounded route labels.
 * Run: cd backend && npx vitest run src/__tests__/unit/observability.test.js
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import pg from 'pg';
import { pickRequestId, requestId } from '../../../middleware/requestId.js';
import { requestLogger } from '../../../middleware/requestLog.js';
import { createErrorHandler } from '../../../middleware/errorHandler.js';
import { installLogFormat, uninstallLogFormat, jsonLine, runWithRequestContext, normalizeLogFormat, outsideRequestContext, currentRequestId } from '../../../utils/logger.js';
import { ContextFreeClient } from '../../../db/pool.js';
import { createMetrics, parseAllowList, createMetricsAccess } from '../../../services/metricsService.js';

const TICKET = 'Zx9-secret_TICKET_value';
const PASSWORD = 'Pa55-very-secret-password';
const BEARER = 'eyJhbGciOiJIUzI1NiJ9.secret-jwt-value.sig';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REC1 = '0b6f8c1e-1d2a-4c3b-9e8f-7a6b5c4d3e2f';
const REC2 = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

/** A small app wired like server.js (request ID → metrics → log → routes → error handler). */
async function startApp({ env = 'development', logFormat = 'text', metrics: metricsOpts = { enabled: false }, gauges } = {}) {
  const lines = [];
  const metrics = createMetrics({
    ...metricsOpts,
    gauges: gauges || { eslConnected: () => true, dbPool: () => ({ total: 4, idle: 3, waiting: 0 }), socketConnections: () => 2 },
  });
  const app = express();
  app.use(requestId);
  app.use(metrics.middleware);
  app.use(express.json());
  app.use(requestLogger(env, { logFormat, stream: { write: (l) => lines.push(l) } }));
  app.get('/metrics', metrics.handler);
  const auth = express.Router();
  auth.post('/login', (_req, res) => res.status(401).json({ error: 'Invalid credentials' }));
  app.use('/api/auth', auth);
  const rec = express.Router();
  rec.get('/:id/stream', (_req, res) => res.status(206).send('audio'));
  // A long Range stream: first chunk now, the rest never (the client aborts, like a seek).
  rec.get('/:id/long', (_req, res) => { res.writeHead(206, { 'Content-Type': 'audio/wav' }); res.write('RIFF-first-chunk'); });
  // Nothing sent before the client gives up.
  rec.get('/:id/slow', () => {});
  app.use('/api/recordings', rec);
  app.get('/api/boom', () => { throw new Error('db exploded: relation x'); });
  app.get('/api/bad', () => { const e = new Error('name is required'); e.status = 400; throw e; });
  app.get('/api/app-log', (_req, res) => { console.log('[esl] doing work'); res.json({ ok: true }); });
  app.use(createErrorHandler({ env }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((ok) => server.once('listening', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, lines, close: () => new Promise((ok) => server.close(ok)) };
}
const settle = () => new Promise((r) => setTimeout(r, 30));

describe('request ID', () => {
  it('reuses a safe incoming ID, replaces unsafe ones with a UUID', () => {
    expect(pickRequestId('abc-123_X.y')).toBe('abc-123_X.y');
    expect(pickRequestId('a'.repeat(64))).toBe('a'.repeat(64));
    expect(pickRequestId('a'.repeat(65))).toMatch(UUID_RE);
    expect(pickRequestId('id with space')).toMatch(UUID_RE);
    expect(pickRequestId('x\n{"level":"error"}')).toMatch(UUID_RE);
    expect(pickRequestId('')).toMatch(UUID_RE);
    expect(pickRequestId(undefined)).toMatch(UUID_RE);
    expect(pickRequestId(['a', 'b'])).toMatch(UUID_RE);
  });

  let app;
  beforeAll(async () => { app = await startApp(); });
  afterAll(() => app.close());
  afterEach(() => vi.restoreAllMocks());

  it('X-Request-Id on every response: new, reused, replaced', async () => {
    const fresh = await fetch(`${app.base}/api/recordings/${REC1}/stream`);
    expect(fresh.headers.get('x-request-id')).toMatch(UUID_RE);
    const notFound = await fetch(`${app.base}/nothing-here`);
    expect(notFound.status).toBe(404);
    expect(notFound.headers.get('x-request-id')).toMatch(UUID_RE);
    const reused = await fetch(`${app.base}/api/recordings/${REC1}/stream`, { headers: { 'X-Request-Id': 'lb-7f3a.01' } });
    expect(reused.headers.get('x-request-id')).toBe('lb-7f3a.01');
    const replaced = await fetch(`${app.base}/api/recordings/${REC1}/stream`, { headers: { 'X-Request-Id': 'bad id<script>' } });
    expect(replaced.headers.get('x-request-id')).toMatch(UUID_RE);
  });

  it('text request line keeps today\'s shape and ends with requestId=<id>', async () => {
    app.lines.length = 0;
    await fetch(`${app.base}/api/recordings/${REC1}/stream?t=${TICKET}`, { headers: { 'X-Request-Id': 'trace-text-1' } });
    await settle();
    const line = app.lines.join('');
    expect(line).not.toContain(TICKET);
    expect(line).toContain(`/api/recordings/${REC1}/stream?t=[redacted]`);
    expect(line.trimEnd()).toMatch(/ requestId=trace-text-1$/);
  });

  it('5xx: requestId in the JSON body and in the error log line; 4xx body unchanged', async () => {
    const errors = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => errors.push(a.join(' ')));
    const r = await fetch(`${app.base}/api/boom`, { headers: { 'X-Request-Id': 'support-42' } });
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual({ error: 'db exploded: relation x', requestId: 'support-42' });
    expect(errors.some((l) => l.includes('[api]') && l.includes('requestId=support-42'))).toBe(true);

    const bad = await fetch(`${app.base}/api/bad`);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'name is required' });
  });
});

describe('error handler in production', () => {
  let app;
  beforeAll(async () => { app = await startApp({ env: 'production' }); });
  afterAll(() => app.close());
  it('5xx hides the internal text but gives the request ID', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await fetch(`${app.base}/api/boom`);
    const body = await r.json();
    expect(body.error).toBe('Internal server error');
    expect(body.requestId).toBe(r.headers.get('x-request-id'));
    vi.restoreAllMocks();
  });
});

describe('LOG_FORMAT=json', () => {
  let app;
  const out = []; const err = [];
  beforeAll(async () => {
    app = await startApp({ env: 'production', logFormat: 'json', metrics: { enabled: true } });
    installLogFormat('json', { out: { write: (l) => out.push(l) }, err: { write: (l) => err.push(l) } });
  });
  afterAll(async () => { uninstallLogFormat(); await app.close(); });

  it('normalizeLogFormat: only text|json, default text', () => {
    expect(normalizeLogFormat('JSON')).toBe('json');
    expect(normalizeLogFormat('')).toBe('text');
    expect(normalizeLogFormat('yaml')).toBe('text');
  });

  it('request line is one JSON object with the agreed fields, ticket redacted', async () => {
    app.lines.length = 0;
    await fetch(`${app.base}/api/recordings/${REC1}/stream?t=${TICKET}&b=1`, { headers: { 'X-Request-Id': 'json-req-1' } });
    await settle();
    expect(app.lines).toHaveLength(1);
    expect(app.lines[0]).not.toContain(TICKET);
    const e = JSON.parse(app.lines[0]);
    expect(e).toMatchObject({
      level: 'info', tag: 'http', msg: 'request', requestId: 'json-req-1', method: 'GET',
      path: `/api/recordings/${REC1}/stream?t=[redacted]&b=1`, status: 206,
    });
    expect(typeof e.duration_ms).toBe('number');
    expect(Number.isNaN(Date.parse(e.time))).toBe(false);
  });

  it('app console lines become JSON with tag + request ID; tickets redacted', async () => {
    out.length = 0;
    await fetch(`${app.base}/api/app-log`, { headers: { 'X-Request-Id': 'json-app-1' } });
    const line = out.find((l) => l.includes('doing work'));
    expect(JSON.parse(line)).toMatchObject({ level: 'info', tag: 'esl', msg: 'doing work', requestId: 'json-app-1' });

    err.length = 0;
    console.warn('[rec] bad url /api/recordings/x/stream?t=%s', TICKET);
    console.error(new Error('kaput'));
    expect(err).toHaveLength(2);
    for (const l of err) expect(() => JSON.parse(l)).not.toThrow();
    expect(err[0]).not.toContain(TICKET);
    expect(JSON.parse(err[0])).toMatchObject({ level: 'warn', tag: 'rec' });
    expect(JSON.parse(err[1]).msg).toContain('kaput');
    expect(JSON.parse(err[1]).requestId).toBeUndefined();   // outside a request
  });

  it('[api] error line: requestId as a field only, not repeated in msg', async () => {
    err.length = 0;
    const r = await fetch(`${app.base}/api/boom`, { headers: { 'X-Request-Id': 'json-err-1' } });
    expect(r.status).toBe(500);
    const line = err.map((l) => JSON.parse(l)).find((e) => e.tag === 'api');
    expect(line).toMatchObject({ level: 'error', tag: 'api', requestId: 'json-err-1' });
    expect(line.msg).toContain('db exploded');
    expect(line.msg).not.toContain('requestId');
    expect(line.msg).not.toContain('json-err-1');
  });

  it('long-lived things started inside a request do not inherit its request ID', async () => {
    runWithRequestContext({ requestId: 'req-A' }, () => {
      expect(currentRequestId()).toBe('req-A');
      outsideRequestContext(() => expect(currentRequestId()).toBeUndefined());
    });
    // A new pool connection opened while request A is served runs outside A's context.
    let seen = 'not-called';
    const spy = vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(function () { seen = currentRequestId(); return Promise.resolve(); });
    try {
      await runWithRequestContext({ requestId: 'req-A' }, () => new ContextFreeClient({}).connect());
      expect(seen).toBeUndefined();
    } finally { spy.mockRestore(); }
  });

  it('jsonLine outside/inside a request context', () => {
    expect(JSON.parse(jsonLine('info', ['plain']))).toMatchObject({ level: 'info', msg: 'plain' });
    runWithRequestContext({ requestId: 'ctx-1' }, () => {
      expect(JSON.parse(jsonLine('error', ['[db] slow']))).toMatchObject({ tag: 'db', msg: 'slow', requestId: 'ctx-1' });
    });
  });

  it('login request: no password, token or body in any log line or metric', async () => {
    app.lines.length = 0; out.length = 0; err.length = 0;
    const r = await fetch(`${app.base}/api/auth/login?t=${TICKET}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${BEARER}`, Cookie: `sid=${BEARER}` },
      body: JSON.stringify({ username: 'admin-user-x', password: PASSWORD }),
    });
    expect(r.status).toBe(401);
    await settle();
    const metricsText = await (await fetch(`${app.base}/metrics`)).text();
    const everything = [...app.lines, ...out, ...err, metricsText].join('\n');
    for (const secret of [PASSWORD, BEARER, TICKET, 'admin-user-x', 'password']) {
      expect(everything).not.toContain(secret);
    }
    const e = JSON.parse(app.lines[0]);
    expect(e).toMatchObject({ method: 'POST', path: '/api/auth/login?t=[redacted]', status: 401, level: 'warn' });
    expect(Object.keys(e).sort()).toEqual(['duration_ms', 'level', 'method', 'msg', 'path', 'requestId', 'status', 'tag', 'time']);
  });
});

describe('/metrics', () => {
  it('disabled (default) → 404, like any unknown path', async () => {
    const app = await startApp();
    try {
      const r = await fetch(`${app.base}/metrics`);
      expect(r.status).toBe(404);
      expect(await r.text()).not.toContain('http_requests_total');
    } finally { await app.close(); }
  });

  it('enabled, loopback allowed by default: Prometheus text, route templates, product gauges', async () => {
    const app = await startApp({ metrics: { enabled: true } });
    try {
      await fetch(`${app.base}/api/recordings/${REC1}/stream?t=${TICKET}`);
      await fetch(`${app.base}/api/recordings/${REC2}/stream`);
      await fetch(`${app.base}/no/such/path/123`);
      const r = await fetch(`${app.base}/metrics`);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toMatch(/^text\/plain; version=0\.0\.4/);
      const text = await r.text();
      // two different recording IDs → ONE series with the template
      const series = text.split('\n').filter((l) => l.startsWith('http_requests_total{') && l.includes('/api/recordings'));
      expect(series).toEqual(['http_requests_total{method="GET",route="/api/recordings/:id/stream",status="206"} 2']);
      expect(text).not.toContain(REC1);
      expect(text).not.toContain(REC2);
      expect(text).not.toContain(TICKET);
      expect(text).toContain('http_requests_total{method="GET",route="other",status="404"} 1');
      expect(text).toMatch(/http_request_duration_seconds_bucket\{le="0\.005",method="GET",route="\/api\/recordings\/:id\/stream",status="206"\}/);
      expect(text).toContain('process_cpu_seconds_total');
      expect(text).toContain('nodejs_heap_size_used_bytes');
      expect(text).toContain('nodejs_eventloop_lag_seconds');
      expect(text).toMatch(/process_uptime_seconds \d/);
      expect(text).toContain('fscc_esl_connected 1');
      expect(text).toContain('fscc_db_pool_connections{state="total"} 4');
      expect(text).toContain('fscc_db_pool_connections{state="idle"} 3');
      expect(text).toContain('fscc_db_pool_connections{state="waiting"} 0');
      expect(text).toContain('fscc_socketio_connections 2');
    } finally { await app.close(); }
  });

  it('disallowed address without token → 404; with the right token → 200; wrong token → 404', async () => {
    const app = await startApp({ metrics: { enabled: true, allow: '10.0.0.0/8', token: 's3cr3t-scrape-token' } });
    try {
      expect((await fetch(`${app.base}/metrics`)).status).toBe(404);
      expect((await fetch(`${app.base}/metrics`, { headers: { Authorization: 'Bearer wrong' } })).status).toBe(404);
      const ok = await fetch(`${app.base}/metrics`, { headers: { Authorization: 'Bearer s3cr3t-scrape-token' } });
      expect(ok.status).toBe(200);
      expect(await ok.text()).not.toContain('s3cr3t-scrape-token');
    } finally { await app.close(); }
  });

  it('METRICS_ALLOW=none → token only; proxied requests are never allowed by address', async () => {
    const none = await startApp({ metrics: { enabled: true, allow: 'none' } });
    try {
      expect((await fetch(`${none.base}/metrics`)).status).toBe(404);
    } finally { await none.close(); }
    const def = await startApp({ metrics: { enabled: true } });
    try {
      expect((await fetch(`${def.base}/metrics`, { headers: { 'X-Forwarded-For': '203.0.113.9' } })).status).toBe(404);
      expect((await fetch(`${def.base}/metrics`, { headers: { 'X-Real-IP': '203.0.113.9' } })).status).toBe(404);
    } finally { await def.close(); }
  });

  it('allow list parsing and address checks (IPv4, IPv6, IPv4-mapped)', () => {
    const { invalid, empty } = parseAllowList('10.0.0.0/8, 192.168.1.5, fd00::/8, nonsense, 10.0.0.0/40, 1.2.3.4/');
    expect(empty).toBe(false);
    expect(invalid).toEqual(['nonsense', '10.0.0.0/40', '1.2.3.4/']);
    const may = createMetricsAccess({ allow: '10.0.0.0/8,::1' });
    const req = (remoteAddress, headers = {}) => ({ headers, socket: { remoteAddress } });
    expect(may(req('10.20.30.40'))).toBe(true);
    expect(may(req('::ffff:10.20.30.40'))).toBe(true);
    expect(may(req('::1'))).toBe(true);
    expect(may(req('192.168.1.1'))).toBe(false);
    expect(may(req('8.8.8.8'))).toBe(false);
    expect(may(req(undefined))).toBe(false);
    // Default (METRICS_ALLOW unset): loopback only — private ranges need an explicit entry or the token.
    const def = createMetricsAccess({});
    for (const a of ['127.0.0.1', '127.8.9.10', '::1', '::ffff:127.0.0.1']) expect(def(req(a))).toBe(true);
    for (const a of ['10.1.1.1', '172.16.5.5', '192.168.0.9', 'fd12::1', '172.32.0.1', '203.0.113.9']) expect(def(req(a))).toBe(false);
  });

  it('aborted Range stream (seek) is counted once with the status it sent; abort before any status → 499', async () => {
    const app = await startApp({ metrics: { enabled: true } });
    const abortAfterFirstChunk = (path) => new Promise((ok, fail) => {
      const r = http.get(`${app.base}${path}`, (res) => {
        res.once('data', () => { r.destroy(); ok(res.statusCode); });
      });
      r.on('error', () => {});
      setTimeout(() => fail(new Error('no first chunk')), 2000);
    });
    const abortBeforeAnswer = (path) => new Promise((ok) => {
      const r = http.get(`${app.base}${path}`);
      r.on('error', () => {});
      setTimeout(() => { r.destroy(); ok(); }, 50);
    });
    try {
      expect(await abortAfterFirstChunk(`/api/recordings/${REC1}/long`)).toBe(206);
      expect(await abortAfterFirstChunk(`/api/recordings/${REC2}/long`)).toBe(206);
      await abortBeforeAnswer(`/api/recordings/${REC1}/slow`);
      await new Promise((r) => setTimeout(r, 100));
      const text = await (await fetch(`${app.base}/metrics`)).text();
      const lines = text.split('\n');
      expect(lines.filter((l) => l.startsWith('http_requests_total{') && l.includes('/long'))).toEqual([
        'http_requests_total{method="GET",route="/api/recordings/:id/long",status="206"} 2',
      ]);
      expect(lines.filter((l) => l.startsWith('http_request_duration_seconds_count{') && l.includes('/long'))).toEqual([
        'http_request_duration_seconds_count{method="GET",route="/api/recordings/:id/long",status="206"} 2',
      ]);
      expect(lines.filter((l) => l.startsWith('http_requests_total{') && l.includes('/slow'))).toEqual([
        'http_requests_total{method="GET",route="/api/recordings/:id/slow",status="499"} 1',
      ]);
      // a normal request is still counted exactly once (finish + close → one count)
      await fetch(`${app.base}/api/recordings/${REC1}/stream`);
      await new Promise((r) => setTimeout(r, 50));
      const after = await (await fetch(`${app.base}/metrics`)).text();
      expect(after).toContain('http_requests_total{method="GET",route="/api/recordings/:id/stream",status="206"} 1');
    } finally { await app.close(); }
  });

  it('a gauge that throws (ESL / DB down) reads 0 and the scrape still answers 200', async () => {
    const boom = () => { throw new Error('ESL down'); };
    const app = await startApp({ metrics: { enabled: true }, gauges: { eslConnected: boom, dbPool: () => { throw new Error('DB down'); }, socketConnections: boom } });
    try {
      const r = await fetch(`${app.base}/metrics`);
      expect(r.status).toBe(200);
      const text = await r.text();
      expect(text).toContain('fscc_esl_connected 0');
      for (const st of ['total', 'idle', 'waiting']) expect(text).toContain(`fscc_db_pool_connections{state="${st}"} 0`);
      expect(text).toContain('fscc_socketio_connections 0');
      expect(text).toContain('process_cpu_seconds_total');
    } finally { await app.close(); }
  });
});
