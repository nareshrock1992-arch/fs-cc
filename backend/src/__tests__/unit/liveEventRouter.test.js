// F-1b P1 + D1 — backend isolation of live call events (liveEventRouter.js).
import { describe, it, expect, beforeEach } from 'vitest';
import { createLiveEventRouter, ROOMS, MAP_TTL_MS, MAP_MAX, TIER_TTL_MS, CALLER_EVENTS } from '../../../services/liveEventRouter.js';

const RAW = '+919812345678';
// Reviewed 2026-12-23 (F-1b): none of these carries a caller number except CALLER_EVENTS.
const REVIEWED_EVENTS = ['agent:no-answer', 'agent:offering', 'agent:state', 'agent:status', 'agent:update', 'call:abandoned',
  'call:bridge-end', 'call:bridged', 'call:enqueued', 'channel:answer', 'channel:create', 'channel:hangup', 'esl:status', 'queue:update'];
const NAME = 'Priya Sharma';

function setup({ tiers = { sales: ['1001', '1002'], support: ['1003'] }, failTiers = false } = {}) {
  const sent = [];
  let t = 1_000_000;
  const lookups = [];
  const router = createLiveEventRouter({
    emit: (room, event, payload) => {
      for (const r of [].concat(room)) sent.push({ room: r, event, payload: JSON.parse(JSON.stringify(payload ?? null)) });
    },
    agentsInQueue: async (q) => { lookups.push(q); if (failTiers) throw new Error('db down'); return tiers[q] || []; },
    now: () => t,
    log: { error() {} },
  });
  const flush = () => new Promise((r) => setTimeout(r, 0));
  return { router, sent, flush, lookups, advance: (ms) => { t += ms; } };
}
const to = (sent, room) => sent.filter((s) => s.room === room);
const blob = (msgs) => JSON.stringify(msgs);
const digits = (s) => s.replace(/\D/g, '');

// A full call lifecycle for agent 1001 with a caller number and name everywhere it can appear.
async function callFor1001(h, uuid = 'call-A') {
  const { router, flush } = h;
  const chan = `chan-${uuid}`;   // real life: the channel id (calls.vdn) differs from the queue call id
  router.route('channel:create', { uuid: chan, ani: RAW, dnis: '5000', cid_name: NAME });
  router.route('call:enqueued', { callUuid: uuid, queueName: 'sales', ani: RAW, dnis: '5000', callerName: NAME });
  router.route('agent:offering', { agentId: '1001', callUuid: uuid, queue: 'sales' });
  router.route('agent:state', { agentId: '1001', state: 'Receiving' });
  router.route('call:bridged', { agentId: '1001', callUuid: uuid, queue: 'sales' });
  router.route('agent:state', { agentId: '1001', state: 'In a queue call' });
  router.route('channel:answer', { uuid: chan, ani: RAW });
  router.route('call:bridge-end', { callUuid: uuid, agentId: undefined, ani: RAW });
  router.route('channel:hangup', { uuid: chan, cause: 'NORMAL_CLEARING', ani: RAW, cid_name: NAME });
  router.route('agent:status', { agentId: '1001', status: 'Available' });
  await flush();
}

describe('F-1b agent isolation (deep scan V1–V3)', () => {
  let h;
  beforeEach(() => { h = setup(); });

  it('V1: agent 1002 (same queue) never receives agent 1001\'s caller number, name or call id', async () => {
    await callFor1001(h);
    const b = to(h.sent, 'agent:1002');
    expect(blob(b)).not.toContain(digits(RAW));
    expect(blob(b)).not.toContain('5678');
    expect(blob(b)).not.toContain(NAME);
    expect(blob(b)).not.toContain('call-A');
    expect(blob(b)).not.toContain('chan-call-A');
    // and nothing went to the room every desk is in, except slim presence
    const all = to(h.sent, ROOMS.AGENTS);
    expect(all.every((m) => m.event === 'colleague:status')).toBe(true);
    expect(blob(all)).not.toContain('5678');
    expect(all.every((m) => Object.keys(m.payload).every((k) => ['agentId', 'status', 'state'].includes(k)))).toBe(true);
  });

  it('V2: agents get no caller number at all — not even their own call (they read it from their phone)', async () => {
    await callFor1001(h);
    const own = to(h.sent, 'agent:1001');
    expect(blob(own)).not.toContain(digits(RAW).slice(-4));
    expect(blob(own)).not.toContain(NAME);
    expect(own.map((m) => m.event)).toEqual(expect.arrayContaining(['agent:offering', 'call:bridged', 'call:bridge-end', 'agent:status']));
    expect(own.some((m) => m.event === 'channel:hangup')).toBe(false);   // channel id ≠ queue call id
  });

  it('V3: channel:create and call:enqueued never reach any agent room', async () => {
    await callFor1001(h);
    const agentMsgs = h.sent.filter((m) => m.room.startsWith('agent'));
    expect(agentMsgs.some((m) => m.event === 'channel:create' || m.event === 'call:enqueued' || m.event === 'channel:answer')).toBe(false);
  });

  it('queue:changed carries only the queue name and goes only to agents tiered in that queue', async () => {
    await callFor1001(h);
    const pings = h.sent.filter((m) => m.event === 'queue:changed');
    expect(pings.length).toBeGreaterThan(0);
    expect(new Set(pings.map((m) => m.room))).toEqual(new Set(['agent:1001', 'agent:1002']));
    expect(pings.every((m) => JSON.stringify(m.payload) === '{"queue":"sales"}')).toBe(true);
    expect(to(h.sent, 'agent:1003')).toEqual([]);   // support only
  });

  it('two agents, two calls: each gets only their own bridge-end', async () => {
    const { router, flush } = h;
    router.route('agent:offering', { agentId: '1001', callUuid: 'A' });
    router.route('call:bridged', { agentId: '1001', callUuid: 'A' });
    router.route('agent:offering', { agentId: '1003', callUuid: 'B' });
    router.route('call:bridged', { agentId: '1003', callUuid: 'B' });
    router.route('call:bridge-end', { callUuid: 'B' });
    router.route('call:bridge-end', { callUuid: 'A' });
    await flush();
    expect(to(h.sent, 'agent:1001').map((m) => m.event)).toEqual(['agent:offering', 'call:bridged', 'call:bridge-end']);
    expect(to(h.sent, 'agent:1003').map((m) => m.event)).toEqual(['agent:offering', 'call:bridged', 'call:bridge-end']);
    expect(to(h.sent, 'agent:1001').at(-1).payload).toEqual({ callUuid: 'A' });
  });

  it('ring-all: every offered agent is cleared — abandon reaches all; an answer clears the others', async () => {
    const { router, flush } = h;
    router.route('agent:offering', { agentId: '1001', callUuid: 'R1' });
    router.route('agent:offering', { agentId: '1002', callUuid: 'R1' });
    router.route('call:abandoned', { callUuid: 'R1' });
    router.route('agent:offering', { agentId: '1001', callUuid: 'R2' });
    router.route('agent:offering', { agentId: '1002', callUuid: 'R2' });
    router.route('call:bridged', { agentId: '1002', callUuid: 'R2' });
    router.route('call:bridge-end', { callUuid: 'R2' });
    await flush();
    const ev = (id) => to(h.sent, `agent:${id}`).filter((m) => m.event !== 'queue:changed').map((m) => `${m.event}:${m.payload.callUuid}`);
    expect(ev('1001')).toEqual(['agent:offering:R1', 'call:abandoned:R1', 'agent:offering:R2', 'call:bridge-end:R2']);
    expect(ev('1002')).toEqual(['agent:offering:R1', 'call:abandoned:R1', 'agent:offering:R2', 'call:bridged:R2', 'call:bridge-end:R2']);
  });

  it('sequential: no-answer removes the first agent; the second agent gets the end', async () => {
    const { router, flush } = h;
    router.route('agent:offering', { agentId: '1001', callUuid: 'S' });
    router.route('agent:no-answer', { agentId: '1001', callUuid: 'S' });
    router.route('agent:offering', { agentId: '1002', callUuid: 'S' });
    router.route('call:bridged', { agentId: '1002', callUuid: 'S' });
    router.route('call:bridge-end', { callUuid: 'S' });
    await flush();
    expect(to(h.sent, 'agent:1001').map((m) => m.event)).toEqual(['agent:offering', 'agent:no-answer']);
    expect(to(h.sent, 'agent:1002').filter((m) => m.event !== 'queue:changed').map((m) => m.event)).toEqual(['agent:offering', 'call:bridged', 'call:bridge-end']);
  });

  it('missed call: the offered agent gets agent:no-answer; nobody else gets anything of the call', async () => {
    const { router, flush } = h;
    router.route('call:enqueued', { callUuid: 'M', queueName: 'sales', ani: RAW });
    router.route('agent:offering', { agentId: '1001', callUuid: 'M' });
    router.route('agent:no-answer', { agentId: '1001', callUuid: 'M' });
    router.route('call:abandoned', { callUuid: 'M', queueName: 'sales', ani: RAW });
    await flush();
    const own = to(h.sent, 'agent:1001').map((m) => m.event);
    expect(own).toEqual(expect.arrayContaining(['agent:offering', 'agent:no-answer']));
    expect(own).not.toContain('call:abandoned');   // already cleared by its own no-answer; no longer on the call
    expect(to(h.sent, 'agent:1002').every((m) => m.event === 'queue:changed')).toBe(true);
    expect(blob(h.sent.filter((m) => m.room.startsWith('agent')))).not.toContain('5678');
  });

  it('channel:hangup (normal or ghost) goes to no agent', async () => {
    h.router.route('call:bridged', { agentId: '1001', callUuid: 'G' });
    h.router.route('channel:hangup', { uuid: 'G', cause: 'NORMAL_CLEARING' });
    h.router.route('channel:hangup', { ghost: true, count: 2 });
    await h.flush();
    expect(to(h.sent, 'agent:1001').map((m) => m.event)).toEqual(['call:bridged']);
    expect(h.sent.filter((m) => m.event === 'channel:hangup').every((m) => m.room === ROOMS.STAFF)).toBe(true);
  });

  it('esl:status goes to agents too; events without agentId go to no agent room', () => {
    h.router.route('esl:status', { connected: false });
    h.router.route('agent:state', { state: 'Idle' });
    expect(to(h.sent, ROOMS.AGENTS).map((m) => m.event)).toEqual(['esl:status']);
  });
});

describe('F-1b staff masking (D1)', () => {
  it('caller events: staff:full gets the number, staff:masked gets "•••• 5678" and no name', () => {
    const h = setup();
    h.router.route('call:enqueued', { callUuid: 'x', queueName: 'sales', ani: RAW, callerName: NAME });
    h.router.route('channel:create', { uuid: 'x', ani: RAW, cid_name: NAME });
    const full = to(h.sent, ROOMS.FULL); const masked = to(h.sent, ROOMS.MASKED);
    expect(full.map((m) => m.payload.ani)).toEqual([RAW, RAW]);
    expect(masked.map((m) => m.payload.ani)).toEqual(['•••• 5678', '•••• 5678']);
    expect(blob(masked)).not.toContain(digits(RAW).slice(0, 6));
    expect(masked[0].payload.callerName).toBe(NAME);   // plan: text names stay; only number-like names are masked
    h.router.route('channel:create', { uuid: 'y', ani: RAW, cid_name: RAW });
    expect(to(h.sent, ROOMS.MASKED).at(-1).payload.cid_name).toBe('•••• 5678');
    expect(to(h.sent, ROOMS.STAFF).filter((m) => m.event === 'call:enqueued')).toEqual([]);
  });
  it('other events go once to subscribers unchanged', () => {
    const h = setup();
    h.router.route('agent:status', { agentId: '1001', status: 'Available' });
    expect(to(h.sent, ROOMS.STAFF)).toEqual([{ room: ROOMS.STAFF, event: 'agent:status', payload: { agentId: '1001', status: 'Available' } }]);
  });
});

describe('F-1b router bounds', () => {
  it('call → agent map forgets calls after the 6 h window', async () => {
    const h = setup();
    h.router.route('call:bridged', { agentId: '1001', callUuid: 'old' });
    h.advance(MAP_TTL_MS);
    h.router.route('call:bridge-end', { callUuid: 'old' });
    await h.flush();
    expect(to(h.sent, 'agent:1001').map((m) => m.event)).toEqual(['call:bridged']);
  });
  it('the map never grows past MAP_MAX', () => {
    const h = setup();
    for (let i = 0; i < MAP_MAX + 50; i++) h.router.route('call:bridged', { agentId: '1001', callUuid: `c${i}` });
    expect(h.router._state().callAgent.size).toBe(MAP_MAX);
  });
  it('queue agent lists are cached for TIER_TTL_MS; a failed lookup sends nothing and does not throw', async () => {
    const h = setup();
    h.router.route('call:enqueued', { callUuid: 'a', queueName: 'sales' });
    h.router.route('call:enqueued', { callUuid: 'b', queueName: 'sales' });
    await h.flush();
    expect(h.lookups).toEqual(['sales']);
    h.advance(TIER_TTL_MS);
    h.router.route('call:enqueued', { callUuid: 'c', queueName: 'sales' });
    await h.flush();
    expect(h.lookups).toEqual(['sales', 'sales']);
    const f = setup({ failTiers: true });
    f.router.route('call:enqueued', { callUuid: 'a', queueName: 'sales' });
    await f.flush();
    expect(f.sent.filter((m) => m.event === 'queue:changed')).toEqual([]);
  });
});

describe('F-1b tier changes', () => {
  it('tiersChanged(queue) drops the cached agent list, so the next call asks again', async () => {
    const h = setup();
    h.router.route('call:enqueued', { callUuid: 'a', queueName: 'sales' });
    await h.flush();
    h.router.tiersChanged('sales');
    h.router.route('call:enqueued', { callUuid: 'b', queueName: 'sales' });
    await h.flush();
    expect(h.lookups).toEqual(['sales', 'sales']);
  });
  it('the queues controller signals add / remove / delete (liveTiers)', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(path.resolve(import.meta.dirname, '../../../controllers/queuesController.js'), 'utf8');
    for (const fn of ['addTier', 'removeTier', 'deleteQueue']) {
      const body = src.slice(src.indexOf(`export async function ${fn}`));
      expect(body.slice(0, body.indexOf('\n}\n')), fn).toContain('tiersChanged(queueName)');
    }
  });
});

describe('F-1b colleague:status stays slim', () => {
  it('only agentId / status / state reach other desks, whatever the status event carries', () => {
    const h = setup();
    h.router.route('agent:state', { agentId: '1001', state: 'In a queue call', status: 'Available', callUuid: 'secret-call', ani: '+971501234567' });
    const c = to(h.sent, ROOMS.AGENTS);
    expect(c).toEqual([{ room: ROOMS.AGENTS, event: 'colleague:status', payload: { agentId: '1001', status: 'Available', state: 'In a queue call' } }]);
  });
});

describe('F-1b pinned event inventory', () => {
  it('only call:enqueued and channel:create carry caller numbers; socketService broadcasts exactly the reviewed list', async () => {
    expect([...CALLER_EVENTS].sort()).toEqual(['call:enqueued', 'channel:create']);
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(path.resolve(import.meta.dirname, '../../../services/socketService.js'), 'utf8');
    const list = src.slice(src.indexOf('const BROADCAST_EVENTS = ['), src.indexOf('];', src.indexOf('const BROADCAST_EVENTS = [')));
    const events = [...list.matchAll(/'([a-z:-]+)'/g)].map((m) => m[1]).sort();
    // A new event here must be reviewed: does it carry caller data? (then add it to CALLER_EVENTS)
    expect(events).toEqual(REVIEWED_EVENTS);
  });
});

describe('F-1b follow-ups', () => {
  it('answering a call refreshes the waiting count of that queue at once (queue:changed on call:bridged)', async () => {
    const h = setup();
    h.router.route('call:enqueued', { callUuid: 'q1', queueName: 'sales', ani: RAW });
    h.router.route('agent:offering', { agentId: '1001', callUuid: 'q1' });
    await h.flush();
    h.sent.length = 0;
    h.router.route('call:bridged', { agentId: '1001', callUuid: 'q1' });
    await h.flush();
    const pings = h.sent.filter((m) => m.event === 'queue:changed');
    expect(pings.map((m) => m.room).sort()).toEqual(['agent:1001', 'agent:1002']);
    expect(pings.every((m) => JSON.stringify(m.payload) === '{"queue":"sales"}')).toBe(true);
    expect(to(h.sent, 'agent:1003')).toEqual([]);                        // other queue: nothing
  });
  it('an unknown call answered → no queue:changed (nothing guessed)', async () => {
    const h = setup();
    h.router.route('call:bridged', { agentId: '1001', callUuid: 'nobody-knows' });
    await h.flush();
    expect(h.sent.filter((m) => m.event === 'queue:changed')).toEqual([]);
  });
  it('the last no-answer removes the call entry (no empty entry kept); a later abandon still pings the queue', async () => {
    const h = setup();
    h.router.route('call:enqueued', { callUuid: 'q2', queueName: 'sales', ani: RAW });
    h.router.route('agent:offering', { agentId: '1001', callUuid: 'q2' });
    h.router.route('agent:no-answer', { agentId: '1001', callUuid: 'q2' });
    expect(h.router._state().callAgent.has('q2')).toBe(false);
    await h.flush(); h.sent.length = 0;
    h.router.route('call:abandoned', { callUuid: 'q2' });
    await h.flush();
    expect(to(h.sent, 'agent:1001').map((m) => m.event)).toEqual(['queue:changed']);
  });
});
