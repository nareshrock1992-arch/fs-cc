import { Server } from 'socket.io';
import jwt         from 'jsonwebtoken';
import { ccEvents, isConnected } from './eslService.js';
import { config } from '../config/index.js';
import { checkStaff, checkAgent } from './principalService.js';
import { registerIO, revokeSockets } from './socketRegistry.js';

let io = null;

// Room joined by every socket that authenticated (agent, admin or supervisor).
export const SUBSCRIBERS = 'subscribers';

// Events broadcast to ALL connected clients (admin + agent desktops)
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

// Events also emitted to the specific agent's room so the Agent Desktop
// can subscribe to its own events without client-side filtering noise.
const AGENT_TARGETED_EVENTS = {
  'agent:status':   (p) => p.agentId,
  'agent:state':    (p) => p.agentId,
  'agent:offering': (p) => p.agentId,
  'agent:no-answer':(p) => p.agentId,
  'call:bridged':   (p) => p.agentId,
};

// F-1a: socket sign-in helpers.
const nextAuth = (socket) => { socket.authSeq = (socket.authSeq || 0) + 1; return socket.authSeq; };
/** Leave every live-event room (agent:<id>, supervisors, subscribers, …) and forget who signed in. */
function leaveLiveRooms(socket) {
  if (socket.agentId) socket.leave(`agent:${socket.agentId}`);
  socket.leave('supervisors');
  socket.leave(SUBSCRIBERS);
  for (const room of [...(socket.rooms || [])]) if (room !== socket.id) socket.leave(room);
  socket.agentId = undefined;
  socket.userId = undefined;
  socket.isSupervisor = false;
}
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
      let decoded;
      try {
        decoded = jwt.verify(token, config.jwt.secret);
      } catch {
        return socket.emit('agent:auth-failed', ...withReqId(rid));
      }
      if (decoded.role !== 'agent') return;
      const seq = nextAuth(socket);
      socket.agentId = decoded.agentId;   // so a revoke during the check finds this socket
      let result;
      try {
        result = await checkAgent(decoded);
      } catch {
        if (socket.authSeq !== seq) return;
        return socket.emit('agent:auth-error', ...withReqId(rid, { code: 'auth_unavailable' }));
      }
      if (socket.authSeq !== seq) return;   // superseded while waiting: discard
      if (!result.ok) {
        leaveLiveRooms(socket);
        return socket.emit('agent:auth-failed', ...withReqId(rid, { code: 'session_revoked' }));
      }
      const agentId = result.agent.agentId;
      socket.join(`agent:${agentId}`);
      socket.join(SUBSCRIBERS);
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
      let decoded;
      try {
        decoded = jwt.verify(token, config.jwt.secret);
      } catch {
        return socket.emit('supervisor:auth-failed', ...withReqId(rid));
      }
      if (decoded.role !== 'admin' && decoded.role !== 'supervisor') {
        return socket.emit('supervisor:auth-failed', ...withReqId(rid));
      }
      const seq = nextAuth(socket);
      socket.userId = decoded.id;   // so a revoke during the check finds this socket
      let result;
      try {
        result = await checkStaff(decoded);
      } catch {
        if (socket.authSeq !== seq) return;
        return socket.emit('supervisor:auth-error', ...withReqId(rid, { code: 'auth_unavailable' }));
      }
      if (socket.authSeq !== seq) return;   // superseded while waiting: discard
      if (!result.ok) {
        leaveLiveRooms(socket);
        return socket.emit('supervisor:auth-failed', ...withReqId(rid, { code: 'session_revoked' }));
      }
      socket.join('supervisors');
      socket.join(SUBSCRIBERS);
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

  // ── Broadcast all normalized CC events to every connected client ──────────
  BROADCAST_EVENTS.forEach((eventName) => {
    ccEvents.on(eventName, (payload) => {
      // Only authenticated sockets (agents, admins, supervisors) receive call and
      // agent events — payloads carry caller numbers. Unauthenticated sockets get
      // esl:status only.
      io.to(SUBSCRIBERS).emit(eventName, payload);

      // Also emit agent-specific events to the agent's private room
      const getAgentId = AGENT_TARGETED_EVENTS[eventName];
      if (getAgentId) {
        const agentId = getAgentId(payload);
        if (agentId) {
          io.to(`agent:${agentId}`).emit(eventName, payload);
        }
      }
    });
  });

  return io;
}

// F-1a D3: revokeSockets lives in socketRegistry.js (no Socket.IO / ESL imports for callers).
export { revokeSockets };

export function getIO() {
  if (!io) throw new Error('Socket.IO not initialized yet');
  return io;
}
