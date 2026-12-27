import express from 'express';
import http    from 'http';
import cors    from 'cors';

import { config, assertBusinessTimezone, assertTelephonyConfig } from './config/index.js';
import { connectESL, isConnected } from './services/eslService.js';
import { requireAuth } from './middleware/auth.js';
import { warmPool, pool, query } from './db/pool.js';
import { runMigrations }   from './db/migrationRunner.js';
import { securityHeaders, JSON_BODY_LIMIT } from './middleware/securityHeaders.js';
import { requestLogger } from './middleware/requestLog.js';
import { requestId } from './middleware/requestId.js';
import { createErrorHandler } from './middleware/errorHandler.js';
import { installLogFormat, normalizeLogFormat } from './utils/logger.js';
import { createMetrics, parseAllowList } from './services/metricsService.js';
import { initSipRelay, RELAY_PATH } from './services/sipRelayService.js';
import { getTicketStore } from './services/relayTicketStore.js';
import { createPhonePresence, makeApplyPhoneOffline, setPhonePresence } from './services/phonePresenceService.js';
import { initSocket, getIO, SUBSCRIBERS } from './services/socketService.js';
import { ccEvents, cc } from './services/eslService.js';
import * as agentSession from './services/agentSessionService.js';

import authRoutes      from './routes/auth.js';
import usersRoutes     from './routes/users.js';
import agentsRoutes    from './routes/agents.js';
import queuesRoutes    from './routes/queues.js';
import callsRoutes     from './routes/calls.js';
import statsRoutes     from './routes/stats.js';
import reportsRoutes   from './routes/reports.js';
import breakCodesRoutes from './routes/breakCodes.js';
import agentDeskRoutes from './routes/agentDesk.js';
import dispositionCodesRoutes from './routes/dispositionCodes.js';
import activityRoutes  from './routes/activity.js';
import callbacksRoutes from './routes/callbacks.js';
import schedulesRoutes from './routes/schedules.js';
import internalRoutes  from './routes/internal.js';
import systemHealthRoutes from './routes/systemHealth.js';
import recordingsRoutes from './routes/recordings.js';
import settingsRoutes  from './routes/settings.js';
import qualityRoutes   from './routes/quality.js';
import securityRoutes  from './routes/security.js';
import { writeRecordingFiles } from './services/recordingFileService.js';
import { startRecordingCleanup, stopRecordingCleanup } from './services/recordingCleanup.js';
import { logRecordingStorage } from './services/recordingStorage.js';
import { attachWrapupRestore, recordSystemDisconnect } from './services/wrapupService.js';
import { startHoursWriter, stopHoursWriter } from './services/hoursFileService.js';
import { writeOverflowFiles } from './services/overflowFileService.js';
import { syncTts } from './services/ttsService.js';
import { startPositionAnnouncer } from './services/positionAnnouncer.js';
import { startSessionJobs, stopSessionJobs, isAgentSessionOpen } from './services/loginSessionService.js';

// CN-4: LOG_FORMAT=json turns every console line into one JSON object (text: unchanged).
const logFormat = normalizeLogFormat(config.observability.logFormat);
installLogFormat(logFormat);
if (config.observability.logFormat !== logFormat) {
  console.warn(`[server] LOG_FORMAT "${config.observability.logFormat}" is not text or json — using text`);
}

// CN-4: GET /metrics (Prometheus), off unless METRICS_ENABLED=true. Gauges read
// in-memory values only when scraped (no per-request DB work).
const metrics = createMetrics({
  ...config.observability.metrics,
  gauges: {
    eslConnected: () => isConnected(),
    dbPool: () => ({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }),
    socketConnections: () => getIO().engine.clientsCount,
  },
});
if (metrics.enabled) {
  const { invalid, empty } = parseAllowList(config.observability.metrics.allow);
  if (invalid.length) console.warn(`[metrics] METRICS_ALLOW: ignored ${invalid.length} invalid entr${invalid.length === 1 ? 'y' : 'ies'}: ${invalid.join(', ')}`);
  console.log(`[metrics] /metrics on (${empty ? 'no addresses' : 'allowed addresses'}${config.observability.metrics.token ? ' + token' : ''})`);
}

const app    = express();
const server = http.createServer(app);

app.disable('x-powered-by');
app.use(requestId);                   // CN-4: X-Request-Id on every response, in log lines
app.use(metrics.middleware);          // CN-4: request count + duration by route template (no-op when off)
app.use(securityHeaders);
// 0d §8: the browsers read the session end time from X-Session-Expires-At (expiry warning).
app.use(cors({ origin: config.cors.origin, exposedHeaders: ['X-Session-Expires-At'] }));
app.use(express.json({ limit: JSON_BODY_LIMIT }));
app.use(requestLogger(config.env, { logFormat }));   // recording tickets (?t=) are blanked in the log

// ── Metrics (CN-4) — 404 unless METRICS_ENABLED and an allowed address / METRICS_TOKEN ──
app.get('/metrics', metrics.handler);

// ── Health check (public) ─────────────────────────────────────────────────────
// Liveness — process is up (no dependency checks).
app.get('/api/health', (_req, res) =>
  res.json({ ok: true, ts: new Date().toISOString(), env: config.env })
);

// Readiness — verifies the critical dependency (PostgreSQL) is actually
// reachable, plus reports ESL connectivity. Returns 503 when the DB is down so
// an orchestrator/health probe does not treat a DB-less backend as healthy.
// Exposes no secrets — only boolean dependency status.
app.get('/api/health/ready', async (_req, res) => {
  try {
    await query('SELECT 1');
    res.json({ ok: true, db: true, esl: isConnected() });
  } catch {
    res.status(503).json({ ok: false, db: false, esl: isConnected() });
  }
});

// ── Agent Desktop (public login + agent-authenticated endpoints) ──────────────
app.use('/api/agent-desk', agentDeskRoutes);

// ── Internal API for fs-enrs (M4c) — X-Internal-Key, never the staff login ─────
// Business-hours schedules for IVR steps / ENS campaigns. Off (503) without
// FSCC_INTERNAL_API_KEY. Outside /api on purpose: requireAuth must not run here.
app.use('/internal/v1', internalRoutes);

// ── Admin API (requires admin JWT) ───────────────────────────────────────────
app.use('/api/auth', authRoutes);
// M5 recordings: before the global requireAuth because <audio> cannot send the token;
// stream/download use a short-lived play ticket, ticket/hold run requireAuth in the router.
app.use('/api/recordings', recordingsRoutes);
app.use('/api', requireAuth);
app.use('/api/users',   usersRoutes);
app.use('/api/agents',  agentsRoutes);
app.use('/api/queues',  queuesRoutes);
app.use('/api/calls',   callsRoutes);
app.use('/api/stats',   statsRoutes);
app.use('/api/reports', reportsRoutes);
app.use('/api/break-codes', breakCodesRoutes);
app.use('/api/disposition-codes', dispositionCodesRoutes);
app.use('/api/activity', activityRoutes);
app.use('/api/callbacks', callbacksRoutes);
app.use('/api/schedules', schedulesRoutes);
app.use('/api/system-health', systemHealthRoutes); // OPS-10, admins only, read-only
app.use('/api/settings', settingsRoutes);          // M5 recording keep period (admins)
app.use('/api/quality', qualityRoutes);            // QM1 quality scoring (forms, evaluations, report)
app.use('/api/security', securityRoutes);          // 0d PR 2a sign-in sessions (scope in the handlers)

// Customer telephony mode (CP3) — read-only, lets the admin UI show or hide the
// per-agent browser-phone setting. Admin JWT required (requireAuth above).
app.get('/api/telephony/config', (_req, res) =>
  res.json({ mode: config.telephony.mode, webrtc_available: config.telephony.mode !== 'EXTERNAL_PBX' })
);

// Queue XML export / preview routes live in routes/queues.js (BUG-005: they must be
// registered before /:queueName, otherwise preview-xml is read as a queue name).

// ── Error handler ─────────────────────────────────────────────────────────────
// Logs the request ID; 5xx bodies carry `requestId` (middleware/errorHandler.js).
app.use(createErrorHandler({ env: config.env }));

initSocket(server, config.cors.origin);

// ── Browser-phone SIP relay (CP3-C) ───────────────────────────────────────────
// Attached ONLY when the customer mode allows WebRTC. For EXTERNAL_PBX no relay
// exists: the /api/sip-relay upgrade path is not handled by anything.
const sipRelay = initSipRelay({
  server,
  config,
  ticketStore: getTicketStore(config.telephony.ticketTtlMs),
  loadAgent: async (agentId) => {
    const { rows } = await query(
      `SELECT agent_id, agent_type, webrtc_enabled, active, contact FROM agents WHERE agent_id = $1`,
      [agentId]
    );
    return rows[0] || null;
  },
  // 0d §2a.1: the ticket's desk sign-in session must still be open (a database error refuses).
  checkSession: (sid, agentId) => isAgentSessionOpen(sid, agentId),
});
if (sipRelay) console.log(`[sip-relay] enabled on ${RELAY_PATH} (mode ${config.telephony.mode})`);

// ── Wrap-up "Ready now" (M1) ──────────────────────────────────────────────────
// Puts the configured wrap_up_time back in FreeSWITCH on the agent's next call or
// status change after a "Ready now". No effect for agents who never used it.
attachWrapupRestore(ccEvents);

// ── Browser-phone presence + PHONE_OFFLINE (CP3-D) ─────────────────────────────
// Uses the relay lifecycle events and the existing ESL agent-state events. New
// Socket.IO events are sent through the existing getIO() — socketService.js is
// unchanged: 'agent:phone' to the agent's room and staff (F-1b: no longer to other agents),
// 'agent:webrtc-changed' to the agent's room only.
const PHONE_AGENT_SQL =
  `SELECT agent_id, agent_type, webrtc_enabled, active, contact, status, state FROM agents`;
let phonePresence = null;
if (sipRelay) {
  phonePresence = createPhonePresence({
    getMode: () => config.telephony.mode,
    graceMs: config.telephony.graceMs,
    relay: sipRelay,
    loadAgent: async (agentId) => (await query(`${PHONE_AGENT_SQL} WHERE agent_id = $1`, [agentId])).rows[0] || null,
    applyPhoneOffline: makeApplyPhoneOffline({ query, cc, agentSession, ccEvents }),
    onCallDisconnected: recordSystemDisconnect,   // M1: SYSTEM_DISCONNECTED outcome
    emit: (event, agentId, payload) => {
      try {
        const io = getIO();
        io.to(`agent:${agentId}`).emit(event, payload);
        if (event === 'agent:phone') io.to(SUBSCRIBERS).emit(event, payload);
      } catch { /* Socket.IO not ready */ }
    },
  });
  phonePresence.attach({ relayEvents: sipRelay.events, ccEvents });
  setPhonePresence(phonePresence);
}

// Run DB setup before binding the port so no HTTP request can reach the
// application against a partially migrated schema.
async function start() {
  try {
    // Fail fast if the business/reporting timezone is missing or invalid — a wrong
    // BUSINESS_TIMEZONE silently corrupts every business-day report, so refuse to start.
    assertBusinessTimezone();
    assertTelephonyConfig();
    await warmPool();
    await runMigrations();
  } catch (err) {
    console.error('[startup] fatal — DB setup failed:', err.message);
    process.exit(1);
  }

  server.listen(config.port, () => {
    console.log(`[server] ✓ listening on :${config.port}  env:${config.env}  cors:${config.cors.origin}`);
    connectESL();
    // M4b: hours files for FreeSWITCH (once now, then hourly; off without CC_HOURS_DIR).
    startHoursWriter();
    // Queue overflow rules for cc_overflow.lua (off without CC_HOURS_DIR).
    writeOverflowFiles().catch(() => {});
    // M5: recording notice files for cc_consent.lua + the list of recording queues.
    writeRecordingFiles().catch(() => {});
    // CN-8: say which recording storage is used; an unknown RECORDING_STORAGE is a clear error line, never a crash.
    try { logRecordingStorage(); } catch { /* never stops the start */ }
    // M5: nightly clean-up of old recordings (checks hourly, runs once a day after 02:00).
    startRecordingCleanup();
    // Typed queue announcements → wav files through Piper (off without PIPER_URL).
    syncTts().catch(() => {});
    // "You are caller number N" for queues that have it on.
    startPositionAnnouncer().catch((e) => console.error('[position] could not start:', e.message));
    // 0d: sign-in sessions — expired / idle every 10 min, ended history clean-up daily.
    startSessionJobs();
    // After a restart nothing is restored from memory: logged-in browser-phone
    // agents must re-register (with a fresh ticket) within the startup grace.
    if (phonePresence) {
      query(`${PHONE_AGENT_SQL} WHERE webrtc_enabled = true AND status IN ('Available','On Break')`)
        .then(({ rows }) => phonePresence.startupRecovery(rows))
        .catch((e) => console.error('[phone] startup recovery failed:', e.message));
    }
  });
}

// ── Graceful shutdown ─────────────────────────────────────────────────────────
// On SIGTERM/SIGINT (docker stop, orchestrator drain, Ctrl-C): stop accepting
// new connections, then close the DB pool, then exit. A watchdog forces exit if
// something hangs so the container never gets stuck. Idempotent via `shuttingDown`.
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] ${signal} received — shutting down gracefully`);
  const watchdog = setTimeout(() => {
    console.error('[server] shutdown watchdog fired — forcing exit');
    process.exit(1);
  }, 10_000);
  watchdog.unref();
  try {
    // Close browser-phone relay sessions first: open WebSockets would otherwise
    // keep server.close() waiting until the watchdog fires.
    phonePresence?.stop();
    stopHoursWriter();
    stopRecordingCleanup();
    stopSessionJobs();
    if (sipRelay) await sipRelay.close().catch((e) => console.error('[sip-relay] close error:', e.message));
    await new Promise((resolve) => server.close(resolve)); // drain in-flight HTTP
    await pool.end();                                       // close DB pool cleanly
    console.log('[server] clean shutdown complete');
    process.exit(0);
  } catch (err) {
    console.error('[server] error during shutdown:', err.message);
    process.exit(1);
  }
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));

start();
