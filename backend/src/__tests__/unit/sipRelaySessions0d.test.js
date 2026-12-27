/**
 * 0d §2a.1-3 / §8 Relay — the browser-phone relay is tied to the desk sign-in session.
 * Real ws servers on 127.0.0.1 (fake browser, relay, fake FreeSWITCH) as in sipRelay.test.js.
 *   - the ticket carries the sid; the upgrade re-checks that the session is open (fail closed)
 *   - close by sid: ending desk A never closes desk B's phone
 *   - an ended session keeps only its calls: in-dialog requests pass; new INVITE / REGISTER → 403 locally
 *   - closed at once without a call, after the last call ends, at the latest after the cap
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { createSipRelay, CLOSE, RELAY_PATH, IN_USE_ENDED_REASON } from '../../../services/sipRelayService.js';
import { createTicketStore } from '../../../services/relayTicketStore.js';
import { sipRequest } from '../helpers/sipMessages.js';
import { SID, SID_B } from '../helpers/sessions.js';

const ORIGIN = 'https://cc.example';
const ALICE = { agent_id: 'alice', agent_type: 'internal', webrtc_enabled: true, active: true, contact: '{sip_cid_type=pid}user/1001@pbx.example' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(10); }
  throw new Error('timed out waiting for condition');
}
const resp = (status, reason, method, callId, toTag = true) => [`SIP/2.0 ${status} ${reason}`, 'Via: SIP/2.0/WSS abc.invalid;branch=z9hG4bK123',
  'From: <sip:5000@pbx.example>;tag=f1', `To: <sip:1001@pbx.example>${toTag ? ';tag=t1' : ''}`, `Call-ID: ${callId}`, `CSeq: 1 ${method}`, 'Content-Length: 0'].join('\r\n') + '\r\n\r\n';

let fsw, fsConns, httpServer, relay, store, port, open, checkFails, checkHook;

async function setup(limits = {}) {
  fsConns = [];
  open = new Set([SID, SID_B]);
  checkFails = false;
  checkHook = null;
  fsw = new WebSocketServer({ port: 0, host: '127.0.0.1', handleProtocols: (p) => (p.has('sip') ? 'sip' : false) });
  fsw.on('connection', (ws) => { const c = { ws, frames: [] }; ws.on('message', (d) => c.frames.push(d.toString('utf8'))); fsConns.push(c); });
  await new Promise((r) => fsw.on('listening', r));
  store = createTicketStore({ ttlMs: 30_000 });
  httpServer = http.createServer((_q, s) => s.end('ok'));
  relay = createSipRelay({
    server: httpServer,
    telephony: { mode: 'HYBRID', relayUpstreamUrl: `ws://127.0.0.1:${fsw.address().port}` },
    allowedOrigins: [ORIGIN], ticketStore: store,
    loadAgent: async (id) => (id === 'alice' ? ALICE : null),
    checkSession: async (sid, agentId) => { if (checkHook) { const h = checkHook; checkHook = null; await h(sid); } if (checkFails) throw new Error('db down'); return agentId === 'alice' && open.has(sid); },
    logger: { info() {}, warn() {}, error() {} },
    limits: { endedCloseDelayMs: 50, ...limits },
  });
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
  port = httpServer.address().port;
}
async function teardown() {
  await relay?.close();
  await new Promise((r) => httpServer.close(() => r()));
  await new Promise((r) => fsw.close(() => r()));
}
function connect(sid, kind = 'connect') {
  const { ticket } = store.issue({ agentId: 'alice', extension: '1001', sid, kind });
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${RELAY_PATH}?ticket=${encodeURIComponent(ticket)}`, ['sip'], { origin: ORIGIN });
    const r = { ws, frames: [], closeCode: null, closeReason: null };
    ws.on('message', (d) => r.frames.push(d.toString('utf8')));
    ws.on('close', (code, reason) => { r.closeCode = code; r.closeReason = reason.toString(); });
    ws.on('open', () => resolve(r));
    ws.on('error', () => resolve(r));
  });
}
async function pair(sid = SID, kind = 'connect') {
  const before = fsConns.length;
  const b = await connect(sid, kind);
  await waitFor(() => fsConns.length > before && fsConns.at(-1).ws.readyState === WebSocket.OPEN);
  await waitFor(() => relay.sessionSid('alice') === sid);
  return { b, f: fsConns.at(-1) };
}

describe('relay tied to the desk sign-in session (0d)', () => {
  beforeEach(async () => { await setup(); });
  afterEach(async () => { await teardown(); });

  it('the upgrade re-checks the session: ended → closed 4403; database error → closed (fail closed); open → phone works', async () => {
    open.delete(SID);
    const a = await connect(SID);
    await waitFor(() => a.closeCode !== null);
    expect([a.closeCode, a.closeReason]).toEqual([CLOSE.FORBIDDEN, 'sign-in session ended']);
    checkFails = true;
    const b = await connect(SID_B);
    await waitFor(() => b.closeCode !== null);
    expect(b.closeCode).toBe(CLOSE.FORBIDDEN);
    checkFails = false;
    const { b: c } = await pair(SID_B);
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
    expect(fsConns).toHaveLength(1);                     // no upstream for the refused ones
  });

  it('close by sid: ending desk A never closes desk B\'s phone (newest wins: B replaced A)', async () => {
    const { b: a } = await pair(SID);
    const { b } = await pair(SID_B);
    await waitFor(() => a.closeCode !== null);
    expect(a.closeCode).toBe(CLOSE.REPLACED);
    expect(relay.endSession(SID)).toBe('none');
    await sleep(80);
    expect(b.ws.readyState).toBe(WebSocket.OPEN);
    expect(relay.endSession(SID_B)).toBe('closed');
    await waitFor(() => b.closeCode !== null);
    expect([b.closeCode, b.closeReason]).toEqual([CLOSE.FORBIDDEN, 'sign-in session ended']);
  });

  it('no call → closed at once', async () => {
    const { b } = await pair(SID);
    expect(relay.hasLiveDialog('alice')).toBe(false);
    expect(relay.endSession(SID)).toBe('closed');
    await waitFor(() => b.closeCode === CLOSE.FORBIDDEN);
  });

  it('a call up (inbound from FreeSWITCH) keeps the relay until the BYE; meanwhile a new INVITE gets 403 and a REGISTER 503 locally', async () => {
    const { b, f } = await pair(SID);
    f.ws.send(sipRequest('INVITE', { from: '5000', to: '1001', callId: 'in-1' }));
    await waitFor(() => b.frames.length === 1);
    b.ws.send(resp(200, 'OK', 'INVITE', 'in-1'));
    await waitFor(() => f.frames.length === 1);
    expect(relay.hasLiveDialog('alice')).toBe(true);
    expect(relay.endSession(SID)).toBe('deferred');

    // in-dialog re-INVITE (hold) and INFO pass
    b.ws.send(sipRequest('INVITE', { from: '1001', to: '5000', toTag: true, callId: 'in-1', cseq: 3 }));
    b.ws.send(sipRequest('INFO', { from: '1001', to: '5000', toTag: true, callId: 'in-1', cseq: 4 }));
    await waitFor(() => f.frames.length === 3);
    // a new call and a REGISTER refresh are answered 403 by the relay and never reach FreeSWITCH
    b.ws.send(sipRequest('INVITE', { from: '1001', to: '2000', callId: 'out-2' }));
    b.ws.send(sipRequest('REGISTER', { auth: '1001', callId: 'reg-1' }));
    await waitFor(() => b.frames.length === 3);
    expect(b.frames.slice(1).map((x) => x.split('\r\n')[0])).toEqual(['SIP/2.0 403 Forbidden', 'SIP/2.0 503 Service Unavailable']);
    expect(b.frames[1]).toMatch(/Call-ID: out-2/);
    expect(b.frames[2]).toMatch(/CSeq: 2 REGISTER/);
    expect(f.frames).toHaveLength(3);
    await sleep(120);
    expect(b.ws.readyState).toBe(WebSocket.OPEN);         // the call is never cut

    // the call ends → the relay closes shortly after
    b.ws.send(sipRequest('BYE', { from: '1001', to: '5000', toTag: true, callId: 'in-1', cseq: 5 }));
    await waitFor(() => f.frames.length === 4);
    await waitFor(() => b.closeCode !== null, 1000);
    expect(b.closeCode).toBe(CLOSE.FORBIDDEN);
  });

  it('a ringing offer declined by the ended desk (486) no longer counts as a call → closed', async () => {
    const { b, f } = await pair(SID);
    f.ws.send(sipRequest('INVITE', { from: '5000', to: '1001', callId: 'ring-1' }));
    await waitFor(() => b.frames.length === 1);
    expect(relay.endSession(SID)).toBe('deferred');
    b.ws.send(resp(486, 'Busy Here', 'INVITE', 'ring-1'));
    await waitFor(() => f.frames.length === 1);
    await waitFor(() => b.closeCode !== null, 1000);
    expect(relay.hasLiveDialog('alice')).toBe(false);
  });

  it('a failed re-INVITE (491) of a call that is up does not end it', async () => {
    const { b, f } = await pair(SID);
    f.ws.send(sipRequest('INVITE', { from: '5000', to: '1001', callId: 'in-9' }));
    await waitFor(() => b.frames.length === 1);
    b.ws.send(resp(200, 'OK', 'INVITE', 'in-9'));
    f.ws.send(resp(491, 'Request Pending', 'INVITE', 'in-9'));
    await waitFor(() => b.frames.length === 2);
    expect(relay.hasLiveDialog('alice')).toBe(true);
  });
});

describe('hard cap for a call on an ended session', () => {
  beforeEach(async () => { await setup({ endedCapMs: 150 }); });
  afterEach(async () => { await teardown(); });

  it('closes after endedCapMs even if the call never ends', async () => {
    const { b, f } = await pair(SID);
    f.ws.send(sipRequest('INVITE', { from: '5000', to: '1001', callId: 'long-1' }));
    await waitFor(() => b.frames.length === 1);
    expect(relay.endSession(SID)).toBe('deferred');
    await waitFor(() => b.closeCode !== null, 1500);
    expect(b.closeReason).toMatch(/time limit/);
  });
});

describe('fix round: §8 Renew moves the relay session to the new sid', () => {
  beforeEach(async () => { await setup(); });
  afterEach(async () => { await teardown(); });

  it('the phone keeps running with its call; the old sid no longer reaches it, the new one does', async () => {
    const { b, f } = await pair(SID);
    f.ws.send(sipRequest('INVITE', { from: '5000', to: '1001', callId: 'in-r' }));
    await waitFor(() => b.frames.length === 1);
    expect(relay.moveSession(SID, SID_B)).toBe(1);
    expect(relay.sessionSid('alice')).toBe(SID_B);
    expect(relay.hasLiveDialog('alice')).toBe(true);
    expect(relay.endSession(SID)).toBe('none');               // ending the renewed (old) sid touches nothing
    b.ws.send(sipRequest('REGISTER', { auth: '1001', callId: 'reg-r' }));   // not an ended session: forwarded
    await waitFor(() => f.frames.length === 1);
    expect(b.ws.readyState).toBe(WebSocket.OPEN);
    expect(relay.endSession(SID_B)).toBe('deferred');          // the new sid owns it now
  });

  it('an already ended session is not revived by a move', async () => {
    const { b } = await pair(SID);
    const { f } = { f: fsConns.at(-1) };
    f.ws.send(sipRequest('INVITE', { from: '5000', to: '1001', callId: 'in-e' }));
    await waitFor(() => b.frames.length === 1);
    relay.endSession(SID);
    expect(relay.moveSession(SID, SID_B)).toBe(0);
  });
});

describe('fix round 2: ended session — REGISTER 503, INVITE only in-dialog or own auth retry (B1)', () => {
  beforeEach(async () => { await setup(); });
  afterEach(async () => { await teardown(); });

  it('REGISTER → 503 (never 401/403/407: the engine would hang up); no-tag INVITE and a finished call → 403, never revived; own 407 retry passes', async () => {
    const { b, f } = await pair(SID);
    f.ws.send(sipRequest('INVITE', { from: '5000', to: '1001', callId: 'in-1' }));
    await waitFor(() => b.frames.length === 1);
    b.ws.send(resp(200, 'OK', 'INVITE', 'in-1'));
    b.ws.send(sipRequest('INVITE', { from: '1001', to: '2000', callId: 'out-1' }));   // consult call, challenged
    await waitFor(() => f.frames.length === 2);
    f.ws.send(resp(407, 'Proxy Authentication Required', 'INVITE', 'out-1', false));
    await waitFor(() => b.frames.length === 2);
    expect(relay.endSession(SID)).toBe('deferred');

    b.ws.send(sipRequest('REGISTER', { auth: '1001', callId: 'reg-1' }));
    await waitFor(() => b.frames.length === 3);
    expect(b.frames[2].split('\r\n')[0]).toBe('SIP/2.0 503 Service Unavailable');
    // an INVITE with the live call's Call-ID but no To tag is not an in-dialog re-INVITE
    b.ws.send(sipRequest('INVITE', { from: '1001', to: '5000', callId: 'in-1', cseq: 7 }));
    await waitFor(() => b.frames.length === 4);
    expect(b.frames[3].split('\r\n')[0]).toBe('SIP/2.0 403 Forbidden');
    // the phone's own 407 retry of its not-yet-answered call passes
    b.ws.send(sipRequest('INVITE', { from: '1001', to: '2000', callId: 'out-1', cseq: 3,
      extra: ['Proxy-Authorization: Digest username="1001", realm="pbx.example", nonce="n", uri="sip:2000@pbx.example", response="r"'] }));
    await waitFor(() => f.frames.length === 3);
    expect(f.frames[2]).toMatch(/Call-ID: out-1/);
    // in-1 ends; a re-INVITE of the finished call is refused and does not revive it
    b.ws.send(sipRequest('BYE', { from: '1001', to: '5000', toTag: true, callId: 'in-1', cseq: 8 }));
    await waitFor(() => f.frames.length === 4);
    b.ws.send(sipRequest('INVITE', { from: '1001', to: '5000', toTag: true, callId: 'in-1', cseq: 9 }));
    await waitFor(() => b.frames.length === 5);
    expect(b.frames[4].split('\r\n')[0]).toBe('SIP/2.0 403 Forbidden');
    expect(f.frames).toHaveLength(4);
    expect(b.ws.readyState).toBe(WebSocket.OPEN);          // out-1 is still up
    f.ws.send(resp(486, 'Busy Here', 'INVITE', 'out-1'));   // last call fails → closed
    await waitFor(() => b.closeCode !== null, 1000);
    expect(b.closeCode).toBe(CLOSE.FORBIDDEN);
  });
});

describe('fix round 2: newest wins, with ended sessions and reconnects (B6)', () => {
  beforeEach(async () => { await setup(); });
  afterEach(async () => { await teardown(); });

  async function liveCall(b, f, callId) {
    f.ws.send(sipRequest('INVITE', { from: '5000', to: '1001', callId }));
    await waitFor(() => b.frames.some((x) => x.includes(`Call-ID: ${callId}`)));
    b.ws.send(resp(200, 'OK', 'INVITE', callId));
    await waitFor(() => f.frames.some((x) => x.includes(`Call-ID: ${callId}`)));
  }

  it('(a) an ended session finishing a call is not replaced by another sign-in: the new one is refused 4423', async () => {
    const { b: a, f } = await pair(SID);
    await liveCall(a, f, 'in-a');
    expect(relay.endSession(SID)).toBe('deferred');
    const other = await connect(SID_B);
    await waitFor(() => other.closeCode !== null);
    expect([other.closeCode, other.closeReason]).toEqual([CLOSE.IN_USE_ENDED, IN_USE_ENDED_REASON]);
    expect(a.ws.readyState).toBe(WebSocket.OPEN);
    expect(relay.sessionSid('alice')).toBe(SID);
    expect(relay.hasLiveDialog('alice')).toBe(true);
    // after the call the phone is free again
    a.ws.send(sipRequest('BYE', { from: '1001', to: '5000', toTag: true, callId: 'in-a', cseq: 5 }));
    await waitFor(() => a.closeCode !== null, 1000);
    const { b: later } = await pair(SID_B);
    expect(later.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('(b) the same sign-in reconnecting keeps its live call (and its ended state)', async () => {
    const { b: a, f } = await pair(SID);
    await liveCall(a, f, 'in-b');
    const { b: again } = await pair(SID, 'reconnect');   // network blip: the engine reconnects, same sid
    await waitFor(() => a.closeCode !== null);
    expect(a.closeCode).toBe(CLOSE.REPLACED);
    expect(relay.hasLiveDialog('alice')).toBe(true);
    expect(relay.endSession(SID)).toBe('deferred');  // old code: no calls → 'closed'
    // the ended state survives a further reconnect of the same sid
    const { b: third } = await pair(SID, 'reconnect');
    await waitFor(() => again.closeCode !== null);
    third.ws.send(sipRequest('REGISTER', { auth: '1001', callId: 'reg-b' }));
    await waitFor(() => third.frames.length === 1);
    expect(third.frames[0].split('\r\n')[0]).toBe('SIP/2.0 503 Service Unavailable');
    expect(third.ws.readyState).toBe(WebSocket.OPEN);
  });
});

describe('fix round 2: an upgrade racing a Renew checks the current sid (B7)', () => {
  beforeEach(async () => { await setup(); });
  afterEach(async () => { await teardown(); });

  it('Renew during the session check → the new sid is checked and the phone stays up', async () => {
    const { b: a } = await pair(SID);
    checkHook = async () => { relay.moveSession(SID, SID_B); open.delete(SID); };
    const b = await connect(SID);                    // reconnect with a ticket of the old sid
    await waitFor(() => relay.sessionSid('alice') === SID_B && fsConns.length === 2);
    expect(b.closeCode).toBe(null);
    await waitFor(() => a.closeCode !== null);
    expect(a.closeCode).toBe(CLOSE.REPLACED);
  });

  it('a ticket consumed just before the Renew resolves to the new sid', async () => {
    relay.moveSession(SID, SID_B);                   // no session moved yet (upgrade in flight)
    open.delete(SID);
    const b = await connect(SID);
    await waitFor(() => relay.sessionSid('alice') === SID_B && fsConns.length === 1);
    expect(b.closeCode).toBe(null);
  });
});

describe('fix round 3: a dropped connection parks its calls for the same sign-in', () => {
  beforeEach(async () => { await setup({ parkMs: 400 }); });
  afterEach(async () => { await teardown(); });

  async function liveCall(b, f, callId) {
    f.ws.send(sipRequest('INVITE', { from: '5000', to: '1001', callId }));
    await waitFor(() => b.frames.some((x) => x.includes(`Call-ID: ${callId}`)));
    b.ws.send(resp(200, 'OK', 'INVITE', callId));
    await waitFor(() => f.frames.some((x) => x.includes(`Call-ID: ${callId}`)));
  }

  it('browser socket closes first, then reconnects, then the session ends → the relay stays while the call lives', async () => {
    const { b: a, f } = await pair(SID);
    await liveCall(a, f, 'in-p');
    a.ws.close();
    await waitFor(() => relay.sessionSid('alice') === null);
    expect(relay.hasLiveDialog('alice')).toBe(true);           // the gap: own sign-out still sees the call (409)
    const { b } = await pair(SID, 'reconnect');                 // the engine's reconnect, same sign-in
    expect(relay.hasLiveDialog('alice')).toBe(true);
    expect(relay.endSession(SID)).toBe('deferred');             // old code: inherited nothing → 'closed'
    await sleep(80);
    expect(b.ws.readyState).toBe(WebSocket.OPEN);
    b.ws.send(sipRequest('BYE', { from: '1001', to: '5000', toTag: true, callId: 'in-p', cseq: 5 }));
    await waitFor(() => b.closeCode !== null, 1000);
    expect(b.closeCode).toBe(CLOSE.FORBIDDEN);
  });

  it('the session ends during the gap → deferred; the reconnect may only finish the call (REGISTER 503); the record expires', async () => {
    const { b: a, f } = await pair(SID);
    await liveCall(a, f, 'in-q');
    a.ws.close();
    await waitFor(() => relay.sessionSid('alice') === null);
    expect(relay.endSession(SID)).toBe('deferred');
    open.delete(SID);                                           // the row is ended now
    const b = await connect(SID, 'reconnect');                  // a reconnect ticket from before the end (in flight)
    await waitFor(() => relay.sessionSid('alice') === SID);
    b.ws.send(sipRequest('REGISTER', { auth: '1001', callId: 'reg-q' }));
    await waitFor(() => b.frames.length === 1);
    expect(b.frames[0].split('\r\n')[0]).toBe('SIP/2.0 503 Service Unavailable');
    b.ws.send(sipRequest('BYE', { from: '1001', to: '5000', toTag: true, callId: 'in-q', cseq: 6 }));
    await waitFor(() => b.closeCode !== null, 1000);
    // without a reconnect the record goes after parkMs
    const { b: c, f: f2 } = await (open.add(SID_B), pair(SID_B));
    await liveCall(c, f2, 'in-r');
    c.ws.close();
    await waitFor(() => relay.sessionSid('alice') === null);
    expect(relay.hasLiveDialog('alice')).toBe(true);
    await sleep(500);
    expect(relay.hasLiveDialog('alice')).toBe(false);
    // an ended sign-in without parked calls is still refused at the upgrade
    open.delete(SID_B);
    const d = await connect(SID_B);
    await waitFor(() => d.closeCode !== null);
    expect(d.closeCode).toBe(CLOSE.FORBIDDEN);
  });
});

describe('fix round 3: only FreeSWITCH\'s challenge allows the ended-session auth retry', () => {
  beforeEach(async () => { await setup(); });
  afterEach(async () => { await teardown(); });

  it('the browser answering 401/407 itself never makes a later INVITE of that Call-ID pass', async () => {
    const { b, f } = await pair(SID);
    f.ws.send(sipRequest('INVITE', { from: '5000', to: '1001', callId: 'in-1' }));
    await waitFor(() => b.frames.length === 1);
    b.ws.send(resp(200, 'OK', 'INVITE', 'in-1'));
    f.ws.send(sipRequest('INVITE', { from: '5000', to: '1001', callId: 'in-x' }));
    await waitFor(() => b.frames.length === 2);
    expect(relay.endSession(SID)).toBe('deferred');
    b.ws.send(resp(407, 'Proxy Authentication Required', 'INVITE', 'in-x', false));   // the browser's own answer
    await waitFor(() => f.frames.length === 2);
    b.ws.send(sipRequest('INVITE', { from: '1001', to: '5000', callId: 'in-x', cseq: 3,
      extra: ['Proxy-Authorization: Digest username="1001", realm="pbx.example", nonce="n", uri="sip:5000@pbx.example", response="r"'] }));
    await waitFor(() => b.frames.length === 3);
    expect(b.frames[2].split('\r\n')[0]).toBe('SIP/2.0 403 Forbidden');
    expect(f.frames).toHaveLength(2);
  });
});

describe('fix round 4: only the engine\'s reconnect inherits calls; a page refresh (connect) starts clean', () => {
  beforeEach(async () => { await setup({ parkMs: 5_000 }); });
  afterEach(async () => { await teardown(); });

  async function liveCall(b, f, callId) {
    f.ws.send(sipRequest('INVITE', { from: '5000', to: '1001', callId }));
    await waitFor(() => b.frames.some((x) => x.includes(`Call-ID: ${callId}`)));
    b.ws.send(resp(200, 'OK', 'INVITE', callId));
    await waitFor(() => f.frames.some((x) => x.includes(`Call-ID: ${callId}`)));
  }

  it('refresh after a drop (connect ticket): the parked call is dropped → no live call, sign-out allowed, an end closes at once', async () => {
    const { b: a, f } = await pair(SID);
    await liveCall(a, f, 'in-dead');
    a.ws.close();
    await waitFor(() => relay.sessionSid('alice') === null);
    expect(relay.hasLiveDialog('alice')).toBe(true);           // parked during the gap
    const { b } = await pair(SID, 'connect');                   // the page was reloaded
    expect(relay.hasLiveDialog('alice')).toBe(false);          // own sign-out is no longer 409
    expect(relay.endSession(SID)).toBe('closed');
    await waitFor(() => b.closeCode !== null);
    // and another desk is not blocked with 4423 afterwards
    const { b: other } = await pair(SID_B);
    expect(other.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('refresh while the old connection is still open (connect ticket): nothing inherited from it either', async () => {
    const { b: a, f } = await pair(SID);
    await liveCall(a, f, 'in-dead2');
    const { b } = await pair(SID, 'connect');
    await waitFor(() => a.closeCode !== null);
    expect(a.closeCode).toBe(CLOSE.REPLACED);
    expect(relay.hasLiveDialog('alice')).toBe(false);
    expect(relay.endSession(SID)).toBe('closed');
    await waitFor(() => b.closeCode !== null);
  });

  it('blip (reconnect ticket): the parked call is inherited and keeps the relay after a session end', async () => {
    const { b: a, f } = await pair(SID);
    await liveCall(a, f, 'in-live');
    a.ws.close();
    await waitFor(() => relay.sessionSid('alice') === null);
    const { b } = await pair(SID, 'reconnect');
    expect(relay.hasLiveDialog('alice')).toBe(true);
    expect(relay.endSession(SID)).toBe('deferred');
    await sleep(60);
    expect(b.ws.readyState).toBe(WebSocket.OPEN);
  });
});
