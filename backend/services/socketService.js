import { Server } from 'socket.io';
import { ccEvents, isConnected } from './eslService.js';
import { config } from '../config/index.js';
import { checkStaff, checkAgent } from './principalService.js';
import { registerIO, revokeSockets } from './socketRegistry.js';
import { query } from '../db/pool.js';
import { canSeeCallerId } from './callerMask.js';
import { createLiveEventRouter, ROOMS } from './liveEventRouter.js';
import { tierEvents } from './liveTiers.js';
import { getSipRelay } from './sipRelayService.js';
import { endLapsed, verifyToken, EXPIRED_RESULT } from '../middleware/auth.js';

let io = null;
let router = null;

// 0d: socket sign-ins check the session like an API request (no touch: a socket is not activity).
function sessionCheckOpts(agent) {
  const opts = { idleMinutes: config.sessions?.idleMinutes };
  if (agent) opts.hasLiveCall = (agentId) => Boolean(getSipRelay()?.hasLiveDialog?.(agentId));
  return opts;
}

/** Agent ids tiered in a queue (for the content-free queue:changed ping). */
async function agentsInQueue(queueName) {
  const { rows } = await query(
    `SELECT a.agent_id FROM agent_tiers t
       JOIN queues q ON q.id = t.queue_id
       JOIN agents a ON a.id = t.agent_id
      WHERE q.name = $1 AND a.active = true`, [queueName]);
  return rows.map((r) => r.agent_id);
}

// Room joined by every signed-in admin / supervisor socket. F-1b: agents no longer join it
// (they get only their own call events — see liveEventRouter.js).
export const SUBSCRIBERS = ROOMS.STAFF;
export { ROOMS };

// Live events routed by liveEventRouter.js (F-1b): staff get all (caller numbers full or masked),
// agents only their own. Adding one here fails liveEventRouter.test.js until it is reviewed.
const BROADCAST_EVENTS = [
  'esl:status',
  'agent:status',
  'agent:state',
  'agent:update',
  'queue:update',
  'call:enqueued',
  'call:abandoned',
  'call:bridged',
  'call:bridge-end',
  'channel:create',
  'channel:answer',
  'channel:hangup',
  'agent:offering',
  'agent:no-answer',
];


// F-1a: socket sign-in helpers.
const nextAuth = (socket) => { socket.authSeq = (socket.authSeq || 0) + 1; return socket.authSeq; };
/** Leave every live-event room (agent:<id>, supervisors, subscribers, …) and forget who signed in. */
function leaveLiveRooms(socket) {
  if (socket.agentId) socket.leave(`agent:${socket.agentId}`);
  if (socket.sid) socket.leave(`session:${socket.sid}`);   // 0d
  socket.leave('supervisors');
  socket.leave(SUBSCRIBERS);
  socket.leave(ROOMS.AGENTS); socket.leave(ROOMS.FULL); socket.leave(ROOMS.MASKED);   // F-1b rooms
  for (const room of [...(socket.rooms || [])]) if (room !== socket.id) socket.leave(room);
  socket.agentId = undefined;
  socket.userId = undefined;
  socket.sid = undefined;
  socket.isSupervisor = false;
}
/** 0d §8: the refusal carries the reason (ended, signed_out, expired, idle, revoked, no_session). */
const refusal = (result) => ({ code: 'session_revoked', ...(result?.reason ? { reason: result.reason } : {}),
  ...(result?.endedBy ? { endedBy: result.endedBy } : {}) });
const cleanReqId = (v) => ((typeof v === 'string' && v.length <= 64) || (Number.isSafeInteger(v)) ? v : undefined);
/** Emit arguments: the payload plus reqId when the client sent one; no payload at all when both are empty (old replies). */
function withReqId(reqId, payload) {
  if (reqId === undefined) return payload === undefined ? [] : [payload];
  return [{ ...(payload || {}), reqId }];
}

export function initSocket(httpServer, corsOrigin) {
  io = new Server(httpServer, {
    cors: {
      origin: corsOrigin,
      methods: ['GET', 'POST']
    },
    path: process.env.SOCKET_PATH || '/socket.io',
  });
  registerIO(io);

  io.on('connection', (socket) => {
    console.log(`[socket] client connected: ${socket.id}`);

    // Send current ESL status immediately
    socket.emit('esl:status', { connected: isConnected() });

    // Allow clients to request current ESL status at any time (e.g. after
    // mounting a component that missed the connect-time broadcast).
    socket.on('esl:get-status', () => {
      socket.emit('esl:status', { connected: isConnected() });
    });

    // ── Agent Desktop authentication ──────────────────────────────────────────
    // Agent Desktop clients authenticate after connecting by sending their JWT.
    // On success the socket joins room agent:{agentId} and agent-specific events
    // are also emitted there, so the Agent Desktop only needs to listen to its room.
    // F-1a D3: the database decides (deleted, deactivated or PIN-reset agents are refused).
    // Replies echo the client's optional reqId. A refusal is '*:auth-failed'
    // {code:'session_revoked'}; a database error is '*:auth-error' {code:'auth_unavailable'}
    // (try again — the session has not ended). Only the newest sign-in attempt counts:
    // a newer authenticate, client:deauthenticate or revokeSockets discards an answer
    // still waiting for the database.
    socket.on('agent:authenticate', async ({ token, reqId } = {}) => {
      if (!token) return;
      const rid = cleanReqId(reqId);
      const v = verifyToken(token, config.jwt.secret);   // 0d §2a.12: HS256 pinned
      if (!v) return socket.emit('agent:auth-failed', ...withReqId(rid));
      if (v.expired) {   // 0d B2: past the session maximum → the row is ended, refusal says expired
        if (v.expired.role !== 'agent') return;
        nextAuth(socket);
        endLapsed(EXPIRED_RESULT, { kind: 'agent', agentId: v.expired.agentId, sid: v.expired.sid });
        leaveLiveRooms(socket);
        return socket.emit('agent:auth-failed', ...withReqId(rid, refusal(EXPIRED_RESULT)));
      }
      const { decoded } = v;
      if (decoded.role !== 'agent') return;
      const seq = nextAuth(socket);
      socket.agentId = decoded.agentId;   // so a revoke during the check finds this socket
      socket.sid = decoded.sid;           // 0d §2a.12: also a session end during the check
      let result;
      try {
        result = await checkAgent(decoded, undefined, sessionCheckOpts(true));
      } catch {
        if (socket.authSeq !== seq) return;
        return socket.emit('agent:auth-error', ...withReqId(rid, { code: 'auth_unavailable' }));
      }
      if (socket.authSeq !== seq) return;   // superseded while waiting: discard
      if (!result.ok) {
        endLapsed(result, { kind: 'agent', agentId: decoded.agentId, sid: decoded.sid });   // §8 Expiry / idle
        leaveLiveRooms(socket);
        return socket.emit('agent:auth-failed', ...withReqId(rid, refusal(result)));
      }
      const agentId = result.agent.agentId;
      socket.join(`session:${decoded.sid}`);   // 0d §2.4
      socket.join(`agent:${agentId}`);
      socket.join(ROOMS.AGENTS);   // F-1b: colleague presence only — never `subscribers`
      socket.agentId = agentId;
      socket.emit('agent:authenticated', ...withReqId(rid, { agentId }));
      console.log(`[socket] agent ${agentId} joined room agent:${agentId}`);
    });

    // ── Supervisor / admin authentication (pre-queue monitor) ──────────────────
    // Supervisor dashboards connect without auth today and receive the global
    // BROADCAST_EVENTS. Pre-queue caller data must NOT ride that global channel,
    // so a supervisor explicitly authenticates here (same JWT convention as the
    // agent path) and joins the private `supervisors` room; pre-queue events are
    // emitted ONLY to that room. Admin and supervisor are the roles that already
    // access Live Operations. This is additive — it changes no existing event.
    // F-1a D3: the role is read from the database, not from the token (same reply rules as above).
    socket.on('supervisor:authenticate', async ({ token, reqId } = {}) => {
      const rid = cleanReqId(reqId);
      if (!token) return socket.emit('supervisor:auth-failed', ...withReqId(rid));
      const v = verifyToken(token, config.jwt.secret);   // 0d §2a.12: HS256 pinned
      if (!v) return socket.emit('supervisor:auth-failed', ...withReqId(rid));
      if (v.expired) {   // 0d B2
        if (v.expired.role !== 'admin' && v.expired.role !== 'supervisor') return socket.emit('supervisor:auth-failed', ...withReqId(rid));
        nextAuth(socket);
        endLapsed(EXPIRED_RESULT, { kind: 'staff', userId: v.expired.id, sid: v.expired.sid });
        leaveLiveRooms(socket);
        return socket.emit('supervisor:auth-failed', ...withReqId(rid, refusal(EXPIRED_RESULT)));
      }
      const { decoded } = v;
      if (decoded.role !== 'admin' && decoded.role !== 'supervisor') {
        return socket.emit('supervisor:auth-failed', ...withReqId(rid));
      }
      const seq = nextAuth(socket);
      socket.userId = decoded.id;   // so a revoke during the check finds this socket
      socket.sid = decoded.sid;     // 0d §2a.12: also a session end during the check
      let result;
      try {
        result = await checkStaff(decoded, undefined, sessionCheckOpts(false));
      } catch {
        if (socket.authSeq !== seq) return;
        return socket.emit('supervisor:auth-error', ...withReqId(rid, { code: 'auth_unavailable' }));
      }
      if (socket.authSeq !== seq) return;   // superseded while waiting: discard
      if (!result.ok) {
        endLapsed(result, { kind: 'staff', userId: decoded.id, sid: decoded.sid });
        leaveLiveRooms(socket);
        return socket.emit('supervisor:auth-failed', ...withReqId(rid, refusal(result)));
      }
      socket.join(`session:${decoded.sid}`);   // 0d §2.4
      socket.join('supervisors');
      socket.join(SUBSCRIBERS);
      // F-1b D1: full caller numbers only for admins and view_caller_id (live from the database).
      // Leave the other staff room first, so a re-authentication after a permission change can
      // never leave this socket in both rooms (full and masked copies at once).
      const full = canSeeCallerId(result.user);
      socket.leave(full ? ROOMS.MASKED : ROOMS.FULL);
      socket.join(full ? ROOMS.FULL : ROOMS.MASKED);
      socket.isSupervisor = true;
      socket.userId = result.user.id;
      socket.emit('supervisor:authenticated', ...withReqId(rid, { role: result.user.role }));
      console.log(`[socket] supervisor (${result.user.role}) joined room supervisors`);
    });

    // SEC-5: on logout the client asks to leave every live-event room, so the
    // open connection stops receiving caller data until someone signs in again.
    socket.on('client:deauthenticate', () => {
      nextAuth(socket);   // a sign-in still waiting for the database no longer counts
      leaveLiveRooms(socket);
      socket.emit('client:deauthenticated');
    });

    socket.on('disconnect', () => {
      console.log(`[socket] client disconnected: ${socket.id}`);
    });
  });

  // ── Pre-queue monitor events → authorized supervisors ONLY ────────────────
  // Deliberately NOT added to BROADCAST_EVENTS. Payloads are already masked at
  // the source (preQueueStore.publicView), so no raw caller identifier is sent.
  ccEvents.on('prequeue:update', (payload) => {
    io.to('supervisors').emit('prequeue:update', payload);
  });
  ccEvents.on('prequeue:remove', (payload) => {
    io.to('supervisors').emit('prequeue:remove', payload);
  });

  // ── Live call events: F-1b isolation (liveEventRouter.js) ─────────────────
  // Staff get every event (caller numbers full or masked by permission); agents get only
  // their own call events, content-free queue:changed and slim colleague:status.
  router = createLiveEventRouter({
    emit: (room, event, payload) => io.to(room).emit(event, payload),
    agentsInQueue,
  });
  BROADCAST_EVENTS.forEach((eventName) => {
    ccEvents.on(eventName, (payload) => router.route(eventName, payload));
  });
  tierEvents.removeAllListeners('changed');
  tierEvents.on('changed', (queue) => router.tiersChanged(queue));

  return io;
}

// F-1a D3: revokeSockets lives in socketRegistry.js (no Socket.IO / ESL imports for callers).
export { revokeSockets };

export function getIO() {
  if (!io) throw new Error('Socket.IO not initialized yet');
  return io;
}
