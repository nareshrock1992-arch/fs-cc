// CN-4 — Prometheus metrics on GET /metrics (prom-client).
//
// Off unless METRICS_ENABLED=true: then the route answers like any unknown path
// (404) and nothing is collected. When on, it is served only to a source address in
// METRICS_ALLOW (CIDR list, default loopback only) or to a caller that
// sends "Authorization: Bearer <METRICS_TOKEN>"; everyone else gets the same 404.
// A request that came through a proxy (X-Forwarded-For / X-Real-IP / Forwarded) is
// never let in by address — behind nginx every caller would look "private" — only
// by token. nginx must not proxy /metrics (docs/OBSERVABILITY.md).
//
// Route labels are Express route templates ("/api/recordings/:id/stream"), never raw
// paths; anything without a template is "other", and the number of distinct route
// labels is capped, so the series count stays bounded. No per-request DB work: the
// product gauges read in-memory values only when Prometheus scrapes.

import client from 'prom-client';
import net from 'node:net';
import { createHash, timingSafeEqual } from 'node:crypto';

// Loopback only. A Prometheus server on another host / container is allowed by adding
// its address to METRICS_ALLOW or — recommended across hosts — by METRICS_TOKEN.
export const DEFAULT_METRICS_ALLOW = '127.0.0.0/8,::1/128';
const CLIENT_CLOSED = '499';   // nginx's "client closed request": aborted before any status was sent
const MAX_ROUTE_LABELS = 300;

/** "10.0.0.0/8, ::1" → { list: BlockList, invalid: [...] }. "none" → empty list. */
export function parseAllowList(value) {
  const list = new net.BlockList();
  const invalid = [];
  const raw = (value == null ? DEFAULT_METRICS_ALLOW : String(value)).trim();
  if (raw.toLowerCase() === 'none') return { list, invalid, empty: true };
  let count = 0;
  for (const entry of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [addr, bits, extra] = entry.split('/');
    const type = net.isIP(addr);
    const max = type === 4 ? 32 : 128;
    const prefix = bits === undefined ? max : Number(bits);
    if (!type || extra !== undefined || !Number.isInteger(prefix) || prefix < 0 || prefix > max || (bits !== undefined && !/^\d+$/.test(bits))) {
      invalid.push(entry);
      continue;
    }
    list.addSubnet(addr, prefix, type === 4 ? 'ipv4' : 'ipv6');
    count += 1;
  }
  return { list, invalid, empty: count === 0 };
}

/** "::ffff:10.1.2.3" → "10.1.2.3" so IPv4 ranges match on dual-stack sockets. */
function normalizeAddress(addr) {
  if (typeof addr !== 'string') return null;
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(addr);
  return m ? m[1] : addr;
}

const digest = (s) => createHash('sha256').update(String(s)).digest();

/** Returns (req) => boolean: may this request read /metrics? */
export function createMetricsAccess({ allow, token } = {}) {
  const { list, empty } = parseAllowList(allow);
  const tokenDigest = token ? digest(token) : null;
  return (req) => {
    if (tokenDigest) {
      const m = /^Bearer\s+(.+)$/i.exec(req.headers?.authorization || '');
      if (m && timingSafeEqual(digest(m[1].trim()), tokenDigest)) return true;
    }
    if (empty) return false;
    const h = req.headers || {};
    if (h['x-forwarded-for'] || h['x-real-ip'] || h.forwarded) return false;
    const addr = normalizeAddress(req.socket?.remoteAddress);
    const type = addr && net.isIP(addr);
    if (!type) return false;
    try { return list.check(addr, type === 4 ? 'ipv4' : 'ipv6'); } catch { return false; }
  };
}

/** Express route template for a finished request, or "other". */
export function routeTemplate(req) {
  const p = req.route?.path;
  if (typeof p !== 'string') return 'other';
  return `${req.baseUrl || ''}${p}` || 'other';
}

/**
 * createMetrics({ enabled, allow, token, gauges }) → { enabled, middleware, handler }.
 * gauges: { eslConnected(): boolean, dbPool(): {total,idle,waiting}, socketConnections(): number }
 */
export function createMetrics({ enabled = false, allow, token, gauges = {} } = {}) {
  if (!enabled) {
    return {
      enabled: false,
      middleware: (_req, _res, next) => next(),
      handler: (_req, _res, next) => next(),   // → the normal 404
    };
  }

  const register = new client.Registry();
  client.collectDefaultMetrics({ register });   // CPU, memory, event loop lag, GC, handles, start time

  const requests = new client.Counter({
    name: 'http_requests_total',
    help: 'HTTP requests answered, by method, route template and status code',
    labelNames: ['method', 'route', 'status'],
    registers: [register],
  });
  const duration = new client.Histogram({
    name: 'http_request_duration_seconds',
    help: 'HTTP request duration in seconds, by method, route template and status code',
    labelNames: ['method', 'route', 'status'],
    registers: [register],
  });

  const safe = (fn, fallback) => { try { const v = fn(); return v ?? fallback; } catch { return fallback; } };
  new client.Gauge({
    name: 'process_uptime_seconds', help: 'Seconds since this backend process started', registers: [register],
    collect() { this.set(process.uptime()); },
  });
  new client.Gauge({
    name: 'fscc_esl_connected', help: '1 when the backend is connected to FreeSWITCH (ESL), else 0', registers: [register],
    collect() { this.set(safe(() => (gauges.eslConnected?.() ? 1 : 0), 0)); },
  });
  new client.Gauge({
    name: 'fscc_db_pool_connections', help: 'PostgreSQL pool: total and idle connections, and queries waiting for one',
    labelNames: ['state'], registers: [register],
    collect() {
      const p = safe(() => gauges.dbPool?.(), {}) || {};
      this.set({ state: 'total' }, Number(p.total) || 0);
      this.set({ state: 'idle' }, Number(p.idle) || 0);
      this.set({ state: 'waiting' }, Number(p.waiting) || 0);
    },
  });
  new client.Gauge({
    name: 'fscc_socketio_connections', help: 'Open Socket.IO connections (admin pages and agent desktops)', registers: [register],
    collect() { this.set(Number(safe(() => gauges.socketConnections?.(), 0)) || 0); },
  });

  const seenRoutes = new Set();
  const boundedRoute = (route) => {
    if (seenRoutes.has(route)) return route;
    if (seenRoutes.size >= MAX_ROUTE_LABELS) return 'other';
    seenRoutes.add(route);
    return route;
  };

  // Counted exactly once: when the response finishes, or when the connection closes
  // first (client abort — a recording player cancels its Range stream on every seek).
  // An aborted request keeps the status it already sent (206 for a stream); if no
  // status was sent yet it is labelled 499. Stream durations include playback time.
  const middleware = (req, res, next) => {
    const start = process.hrtime.bigint();
    let done = false;
    const record = () => {
      if (done) return;
      done = true;
      res.off('finish', record);
      res.off('close', record);
      const status = res.headersSent ? String(res.statusCode) : CLIENT_CLOSED;
      const labels = { method: req.method, route: boundedRoute(routeTemplate(req)), status };
      requests.inc(labels);
      duration.observe(labels, Number(process.hrtime.bigint() - start) / 1e9);
    };
    res.on('finish', record);
    res.on('close', record);
    next();
  };

  const mayRead = createMetricsAccess({ allow, token });
  const handler = async (req, res, next) => {
    if (!mayRead(req)) return next();   // → the normal 404, nothing revealed
    try {
      res.set('Content-Type', register.contentType);
      res.set('Cache-Control', 'no-store');
      res.end(await register.metrics());
    } catch (err) {
      next(err);
    }
  };

  return { enabled: true, middleware, handler, register };
}
