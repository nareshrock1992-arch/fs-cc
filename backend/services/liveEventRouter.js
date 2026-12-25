import { maskRow } from './callerMask.js';

// ─────────────────────────────────────────────────────────────────────────────
// F-1b P1 + D1 — who receives which live call event (backend-enforced isolation).
//
// Rooms (joined in socketService after the database check):
//   agent:<id>      one agent's own desk sockets
//   agents          every signed-in agent desk (colleague presence only)
//   subscribers     every signed-in admin / supervisor (no caller data in these events)
//   staff:full      admins + supervisors with view_caller_id → full caller numbers
//   staff:masked    supervisors without it → "•••• 4567"
//
// Agents receive ONLY:
//   • their own agent:status / agent:state / agent:offering / agent:no-answer / call:bridged;
//   • call:bridge-end and call:abandoned of a call offered to / bridged with them (server-side
//     callUuid → agents map; ring-all offers one call to several agents, so every offered agent
//     is remembered; when one answers, the others get call:bridge-end to clear their offer);
//   • (channel:hangup is NOT sent to agents: it carries the channel id, not the queue call id,
//     so it cannot be matched to an agent. Calls end on the desk via call:bridge-end /
//     call:abandoned / agent:no-answer and the 3 s poll.)
//   • queue:changed { queue } (no caller data) when a call enters or leaves a queue they serve;
//   • colleague:status { agentId, status, state } for colleague presence;
//   • esl:status.
// They never receive call:enqueued / channel:create (caller numbers) or other agents' calls.
// ─────────────────────────────────────────────────────────────────────────────

export const ROOMS = { AGENTS: 'agents', STAFF: 'subscribers', FULL: 'staff:full', MASKED: 'staff:masked' };
const agentRoom = (id) => `agent:${id}`;

// Events whose payload carries a caller number: staff get a full and a masked copy.
export const CALLER_EVENTS = new Set(['call:enqueued', 'channel:create']);
// Own events of one agent (payload.agentId).
const OWN_EVENTS = new Set(['agent:status', 'agent:state', 'agent:offering', 'agent:no-answer', 'call:bridged']);

export const MAP_TTL_MS = 6 * 60 * 60 * 1000;   // same 6 h window as Live Ops' stuck-row rule
export const MAP_MAX = 5000;
export const TIER_TTL_MS = 30_000;

/**
 * @param {{ emit:(room:string|string[], event:string, payload:any)=>void,
 *           agentsInQueue:(queue:string)=>Promise<string[]>, now?:()=>number, log?:Console }} deps
 */
export function createLiveEventRouter({ emit, agentsInQueue, now = Date.now, log = console }) {
  const callAgent = new Map();   // callUuid → { agents: Set<agentId>, at }
  const callQueue = new Map();   // callUuid → { queue, at }
  const tierCache = new Map();   // queue → { agents, at }

  function remember(map, key, value) {
    if (!key) return;
    map.delete(key);
    map.set(key, { ...value, at: now() });
    // Oldest first (Map keeps insertion order): drop expired or over-limit entries.
    for (const [k, v] of map) {
      if (map.size <= MAP_MAX && now() - v.at < MAP_TTL_MS) break;
      map.delete(k);
    }
  }
  const lookup = (map, key) => {
    const v = key ? map.get(key) : null;
    if (!v) return null;
    if (now() - v.at >= MAP_TTL_MS) { map.delete(key); return null; }
    return v;
  };

  async function queueAgents(queue) {
    const c = tierCache.get(queue);
    if (c && now() - c.at < TIER_TTL_MS) return c.agents;
    // Cache the pending lookup, so a burst of calls into one queue costs one query.
    const agents = agentsInQueue(queue);
    tierCache.set(queue, { agents, at: now() });
    agents.catch(() => { if (tierCache.get(queue)?.agents === agents) tierCache.delete(queue); });
    return agents;
  }

  /** queue:changed { queue } to the agents serving that queue; content-free. */
  async function queueChanged(queue) {
    if (!queue) return;
    let agents;
    try { agents = await queueAgents(queue); }
    catch (err) {
      log.error?.(`[socket] queue agents lookup failed (${queue}): ${err?.message}`);
      return;   // the desk's 3 s poll still refreshes the queue cards
    }
    const rooms = agents.map(agentRoom);
    if (rooms.length) emit(rooms, 'queue:changed', { queue });
  }

  function toStaff(event, payload) {
    if (CALLER_EVENTS.has(event)) {
      emit(ROOMS.FULL, event, payload);
      emit(ROOMS.MASKED, event, maskRow(payload));
    } else {
      emit(ROOMS.STAFF, event, payload);
    }
  }

  function toAgents(event, p = {}) {
    if (OWN_EVENTS.has(event)) {
      if (!p.agentId) return;
      emit(agentRoom(p.agentId), event, p);
      if (p.callUuid) {
        const cur = lookup(callAgent, p.callUuid);
        const agents = new Set(cur?.agents || []);
        if (event === 'agent:offering') {
          agents.add(p.agentId);
          remember(callAgent, p.callUuid, { agents });
        } else if (event === 'agent:no-answer') {
          agents.delete(p.agentId);
          if (agents.size) remember(callAgent, p.callUuid, { agents });
          else callAgent.delete(p.callUuid);   // nobody rings any more: no empty entry left behind
        } else if (event === 'call:bridged') {
          // Ring-all: the other agents that were offered this call stop ringing → clear their offer.
          for (const other of agents) if (other !== p.agentId) emit(agentRoom(other), 'call:bridge-end', { callUuid: p.callUuid });
          remember(callAgent, p.callUuid, { agents: new Set([p.agentId]) });
          // Answered: the call left the waiting list → the queue's agents refresh their count now.
          const q = lookup(callQueue, p.callUuid);
          if (q) queueChanged(q.queue);
        }
      }
      if (event === 'agent:status' || event === 'agent:state') {
        const slim = { agentId: p.agentId };
        if (p.status != null) slim.status = p.status;
        if (p.state != null) slim.state = p.state;
        emit(ROOMS.AGENTS, 'colleague:status', slim);
      }
      return;
    }
    switch (event) {
      case 'esl:status':
        emit(ROOMS.AGENTS, event, p);
        return;
      case 'call:enqueued':
        remember(callQueue, p.callUuid, { queue: p.queueName });
        queueChanged(p.queueName);
        return;
      case 'call:abandoned': {
        const owner = lookup(callAgent, p.callUuid);
        for (const id of owner?.agents || []) emit(agentRoom(id), event, { callUuid: p.callUuid });
        const q = lookup(callQueue, p.callUuid);
        if (q) queueChanged(q.queue);
        callAgent.delete(p.callUuid); callQueue.delete(p.callUuid);
        return;
      }
      case 'call:bridge-end': {
        const owner = lookup(callAgent, p.callUuid);
        for (const id of owner?.agents || []) emit(agentRoom(id), event, { callUuid: p.callUuid });
        const q = lookup(callQueue, p.callUuid);
        if (q) queueChanged(q.queue);
        callAgent.delete(p.callUuid); callQueue.delete(p.callUuid);
        return;
      }
      default:
        return;   // channel:create, channel:answer, channel:hangup, agent:update: never to agents
    }
  }

  return {
    route(event, payload) { toStaff(event, payload); toAgents(event, payload || {}); },
    /** A queue's tiers changed: forget the cached agent list. */
    tiersChanged(queue) { if (queue) tierCache.delete(queue); else tierCache.clear(); },
    _state: () => ({ callAgent, callQueue, tierCache }),
  };
}
