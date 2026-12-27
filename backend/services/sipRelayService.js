/**
 * Secure SIP WebSocket relay for the FS-CC browser phone (CP3-C).
 *
 *   Browser (SIP.js) ──WS "sip"──► FS-CC /api/sip-relay ──WS "sip"──► FreeSWITCH ws/wss binding
 *
 * - Signalling only. RTP/SRTP media still flows browser ↔ FreeSWITCH directly.
 * - SIP digest authentication stays end-to-end between browser and FreeSWITCH;
 *   the relay never sees or stores the SIP password.
 * - Frames are forwarded unchanged (no rewriting, no re-framing); browser frames
 *   are validated and must carry the ticket-bound extension (sipFrame.js).
 * - One upstream connection per browser connection; one relay session per agent.
 * - Never logs frames, SDP, ticket values or Authorization headers.
 *
 * Not attached at all when TELEPHONY_MODE=EXTERNAL_PBX (see server.js).
 */
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { checkOutboundFrame, parseSipFrame, isKeepAlive, registerExpires, buildLocalResponse } from './sipFrame.js';
import { ticketHint } from './relayTicketStore.js';
import { effectiveWebrtc, modeAllowsWebrtc } from '../utils/telephony.js';

export const RELAY_PATH = '/api/sip-relay';

export const DEFAULTS = Object.freeze({
  maxPayload: 64 * 1024,
  maxConnections: 500,
  upgradesPerIpPerMin: 20,
  framesPerSec: 30,
  frameBurst: 60,
  pendingMaxFrames: 20,
  pingIntervalMs: 20_000,
  pongTimeoutMs: 10_000,
  heartbeatTickMs: 5_000,
  upstreamTimeoutMs: 10_000,
  authFailMax: 5,
  authFailWindowMs: 5 * 60_000,
  shutdownGraceMs: 5_000,
  maxDialogs: 64,          // calls remembered per phone connection
  dialogLingerMs: 32_000,  // keep a call after BYE/CANCEL for late responses (SIP Timer B/F)
  endedCapMs: 4 * 3600_000,   // 0d §2a.2: an ended sign-in session keeps its relay at most this long for a call
  endedCloseDelayMs: 2_000,   // 0d: after the last call of an ended session, let the final 200 OK through
  parkMs: 60_000,             // 0d: calls of a relay session whose connection dropped, kept for a reconnect
});

// Close codes sent to the browser (4xxx = application specific).
export const CLOSE = {
  NORMAL: 1000, GOING_AWAY: 1001, UNSUPPORTED: 1003, POLICY: 1008, TOO_BIG: 1009, UPSTREAM_ERROR: 1011,
  BAD_FRAME: 4400, FORBIDDEN: 4403, REPLACED: 4409, AUTH_LIMIT: 4429, UPSTREAM_CLOSED: 4502, UPSTREAM_FAILED: 4504,
  IN_USE_ENDED: 4423,   // 0d: the phone is still finishing a call of an ended desk sign-in (another desk must wait)
};
export const IN_USE_ENDED_REASON = 'phone in use by an ended desk until its call ends';

/** 0d: the To header carries a tag, so the request is inside an established dialog. */
function hasToTag(p) {
  return /;\s*tag\s*=/i.test(p.headers?.to?.[0] || '');
}

/**
 * True when FreeSWITCH refused the phone's credentials: 403, or a new 401/407 challenge to a
 * REGISTER that already carried them. A challenge marked `stale=true` only means the one-time
 * sign-in code (nonce) expired — the password was right and the phone simply retries — so it
 * never counts towards the lock.
 */
export function isCredentialRefusal(p, hadAuth) {
  if (p.status === 403) return true;
  if ((p.status !== 401 && p.status !== 407) || !hadAuth) return false;
  const challenges = [...(p.headers?.['www-authenticate'] || []), ...(p.headers?.['proxy-authenticate'] || [])];
  return !challenges.some((c) => /(^|[\s,])stale\s*=\s*"?true"?/i.test(c));
}

function rejectUpgrade(socket, status, text) {
  if (!socket.writable) return socket.destroy();
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function clientIp(req) {
  // Behind nginx the immediate peer is the proxy; X-Real-IP is set by FS-CP nginx.
  const real = req.headers['x-real-ip'];
  return (typeof real === 'string' && real.trim()) || req.socket?.remoteAddress || 'unknown';
}

/**
 * @param {object} opts
 * @param {import('node:http').Server} [opts.server] attach to this server's 'upgrade' event
 * @param {object} opts.telephony config.telephony
 * @param {string[]} opts.allowedOrigins config.cors.origin
 * @param {{ consume(t:string): any }} opts.ticketStore
 * @param {(agentId:string) => Promise<object|null>} opts.loadAgent
 * @param {(sid:string, agentId:string) => Promise<boolean>} [opts.checkSession] 0d §2a.1: the
 *        ticket's desk sign-in session is still open (re-checked at every upgrade; error = closed)
 * @param {object} [opts.limits] overrides of DEFAULTS
 * @param {object} [opts.logger] { info, warn, error }
 * @param {() => number} [opts.now]
 */
export function createSipRelay({
  server, telephony, allowedOrigins, ticketStore, loadAgent, checkSession = null,
  limits = {}, logger = console, now = Date.now,
}) {
  const L = { ...DEFAULTS, ...limits };
  const events = new EventEmitter();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: L.maxPayload,
    perMessageDeflate: false,
    handleProtocols: (protocols) => (protocols.has('sip') ? 'sip' : false),
  });
  const origins = new Set((allowedOrigins || []).map((o) => o.replace(/\/$/, '')));
  const sessions = new Map();      // connId -> session
  const byAgent = new Map();       // agentId -> session
  const upgradeHits = new Map();   // ip -> timestamps
  const authFails = new Map();     // agentId -> timestamps
  const renamed = new Map();       // 0d Renew: old sid -> { sid, at } for upgrades still in flight
  const parked = new Map();        // 0d: `${agentId}|${sid}` -> calls of a dropped connection (see park)
  let accepting = true;
  let pending = 0;                 // upgrades between consume and session registration

  let tlsOptions = {};
  if (telephony.relayCaFile) tlsOptions.ca = readFileSync(telephony.relayCaFile);
  if (telephony.relayTlsInsecure) tlsOptions.rejectUnauthorized = false;

  const log = (lvl, msg, s) => logger[lvl](`[sip-relay] ${msg}${s ? ` conn=${s.id} agent=${s.agentId} ext=${s.extension} ip=${s.ip}` : ''}`);

  function recent(map, key, windowMs) {
    const cutoff = now() - windowMs;
    const list = (map.get(key) || []).filter((t) => t > cutoff);
    if (list.length) map.set(key, list); else map.delete(key);
    return list;
  }

  function authBlocked(agentId) {
    return recent(authFails, agentId, L.authFailWindowMs).length >= L.authFailMax;
  }

  /** Lock state for the ticket service: locked, and ms until the oldest counted failure ages out. */
  function authLock(agentId) {
    const list = recent(authFails, agentId, L.authFailWindowMs);
    if (list.length < L.authFailMax) return { locked: false, retryAfterMs: 0 };
    // Unlocks when enough failures leave the window: the (n - max + 1)-th oldest one decides.
    const decisive = list[list.length - L.authFailMax];
    return { locked: true, retryAfterMs: Math.max(1000, decisive + L.authFailWindowMs - now()) };
  }

  // ── Upgrade (synchronous checks only, so the 101 is written immediately) ──────
  function handleUpgrade(req, socket, head) {
    let url;
    try { url = new URL(req.url, 'http://relay.local'); } catch { return false; }
    if (url.pathname !== RELAY_PATH) return false; // not ours (e.g. Socket.IO)

    const ip = clientIp(req);
    if (!accepting) { rejectUpgrade(socket, 503, 'Service Unavailable'); return true; }
    if (sessions.size + pending >= L.maxConnections) {
      log('warn', `rejected: connection cap reached (ip=${ip})`);
      rejectUpgrade(socket, 503, 'Service Unavailable'); return true;
    }
    const hits = recent(upgradeHits, ip, 60_000);
    if (hits.length >= L.upgradesPerIpPerMin) {
      log('warn', `rejected: upgrade rate limit (ip=${ip})`);
      rejectUpgrade(socket, 429, 'Too Many Requests'); return true;
    }
    upgradeHits.set(ip, [...hits, now()]);

    const origin = (req.headers.origin || '').replace(/\/$/, '');
    if (!origin || !origins.has(origin)) {
      log('warn', `rejected: origin not allowed (ip=${ip})`);
      rejectUpgrade(socket, 403, 'Forbidden'); return true;
    }
    const protos = String(req.headers['sec-websocket-protocol'] || '').split(',').map((p) => p.trim());
    if (!protos.includes('sip')) {
      log('warn', `rejected: missing "sip" subprotocol (ip=${ip})`);
      rejectUpgrade(socket, 400, 'Bad Request'); return true;
    }
    const ticket = url.searchParams.get('ticket');
    const binding = ticketStore.consume(ticket);
    if (!binding) {
      log('warn', `rejected: invalid, expired or reused ${ticketHint(ticket)} (ip=${ip})`);
      rejectUpgrade(socket, 401, 'Unauthorized'); return true;
    }
    if (authBlocked(binding.agentId)) {
      log('warn', `rejected: SIP auth failure limit for agent=${binding.agentId} (ip=${ip})`);
      rejectUpgrade(socket, 429, 'Too Many Requests'); return true;
    }

    pending++;
    wss.handleUpgrade(req, socket, head, (ws) => {
      pending--;
      onBrowserConnected(ws, binding, ip).catch((err) => {
        log('error', `session setup failed: ${err.message}`);
        try { ws.close(CLOSE.UPSTREAM_ERROR, 'relay error'); } catch { /* ignore */ }
      });
    });
    return true;
  }

  const parkKey = (agentId, sid) => `${agentId}|${sid}`;

  /**
   * 0d: the connection of a session with live calls dropped (browser closed / not responding,
   * phone-server leg lost). Its live calls, answered set and ended state are kept for parkMs,
   * keyed by agent + sid: a reconnect of the same sign-in inherits them, and while the record
   * exists hasLiveDialog() stays true and endSession(sid) waits for it (no instant close, own
   * sign-out still refused). Not used for the relay's own closes (ended session, replaced,
   * refused, shutdown).
   */
  function park(s) {
    if (!s.sid || liveDialogs(s) === 0) return;
    const key = parkKey(s.agentId, s.sid);
    const prev = parked.get(key);
    if (prev) clearTimeout(prev.timer);
    const dialogs = new Map();
    for (const [callId, t] of s.dialogs) if (!t) dialogs.set(callId, null);
    const rec = {
      agentId: s.agentId, sid: s.sid, dialogs,
      confirmed: new Set([...s.confirmed].filter((c) => dialogs.has(c))),
      challenged: new Set([...s.challenged].filter((c) => dialogs.has(c))),
      ended: s.ended, endedAt: s.endedAt, timer: null,
    };
    rec.timer = setTimeout(() => { if (parked.get(key) === rec) parked.delete(key); }, L.parkMs);
    rec.timer.unref?.();
    parked.set(key, rec);
  }
  function takeParked(agentId, sid) {
    const key = parkKey(agentId, sid);
    const rec = parked.get(key);
    if (!rec) return null;
    clearTimeout(rec.timer);
    parked.delete(key);
    return rec;
  }
  const parkedLive = (agentId) => [...parked.values()].some((r) => r.agentId === agentId && r.dialogs.size > 0);

  function closeSession(s, code, reason, { park: keep = false } = {}) {
    if (s.closed) return;
    if (keep) park(s);
    s.closed = true;
    for (const t of s.dialogs.values()) if (t) clearTimeout(t);
    s.dialogs.clear();
    if (s.capTimer) clearTimeout(s.capTimer);
    s.capTimer = null;
    if (s.idleTimer) clearTimeout(s.idleTimer);
    sessions.delete(s.id);
    if (byAgent.get(s.agentId) === s) byAgent.delete(s.agentId);
    const safeReason = String(reason || '').slice(0, 100);
    for (const w of [s.browser, s.upstream]) {
      if (!w) continue;
      try {
        if (w.readyState === WebSocket.OPEN) w.close(w === s.browser ? code : CLOSE.NORMAL, w === s.browser ? safeReason : '');
        else if (w.readyState === WebSocket.CONNECTING) w.terminate();
      } catch { /* ignore */ }
    }
    if (s.registered) events.emit('unregistered', { agentId: s.agentId, extension: s.extension, reason: 'session closed' });
    log('info', `closed code=${code} reason="${safeReason}" up=${s.framesUp} down=${s.framesDown}`, s);
    events.emit('session-close', { agentId: s.agentId, extension: s.extension, code, reason: safeReason });
  }

  async function onBrowserConnected(browser, binding, ip) {
    const s = {
      id: randomBytes(6).toString('hex'), agentId: binding.agentId, extension: binding.extension, ip,
      // 'reconnect' = the phone engine's own transport reconnect (same page); 'connect' = a new
      // phone sign-in (page load / refresh, "Sign in to phone"): its old calls are gone with the page.
      reconnect: binding.kind === 'reconnect',
      sid: currentSid(binding.sid ?? null), ended: false, endedAt: 0, closeWhenIdle: false, capTimer: null, idleTimer: null,   // 0d §2a.1-3
      confirmed: new Set(),   // Call-IDs whose INVITE got a 2xx (a later failed re-INVITE does not end them)
      challenged: new Set(),  // Call-IDs whose (unconfirmed) INVITE was last answered 401/407 (auth retry allowed)
      browser, upstream: null, queue: [], queuedBytes: 0, closed: false, registered: false,
      tokens: L.frameBurst, lastRefill: now(), framesUp: 0, framesDown: 0, lastRegisterHadAuth: false,
      dialogs: new Map(),   // Call-IDs of calls that belong to this phone (see trackDialog)
      alive: { browser: { pingAt: 0, waiting: false }, upstream: { pingAt: 0, waiting: false } },
    };
    sessions.set(s.id, s);

    browser.on('message', (data, isBinary) => onBrowserFrame(s, data, isBinary));
    browser.on('pong', () => { s.alive.browser.waiting = false; });
    browser.on('close', () => closeSession(s, CLOSE.NORMAL, 'browser closed', { park: true }));
    browser.on('error', (err) => {
      const tooBig = /max payload/i.test(err.message);
      closeSession(s, tooBig ? CLOSE.TOO_BIG : CLOSE.POLICY, tooBig ? 'frame too large' : 'browser error', { park: !tooBig });
    });

    // Server-side re-authorisation on every new connection (never trust the client).
    const agent = await loadAgent(s.agentId);
    if (s.closed) return;
    const eff = effectiveWebrtc(agent, telephony.mode);
    if (!eff.allowed || eff.extension !== s.extension) {
      log('warn', `rejected after handshake: ${eff.allowed ? 'extension changed' : eff.reason}`, s);
      return closeSession(s, CLOSE.FORBIDDEN, 'browser phone not allowed');
    }
    // 0d §2a.1: the desk sign-in session of the ticket must still be open (fail closed).
    // The check uses the session's current sid: a Renew during the await moves s.sid, so the
    // answer for the old sid is stale and the new one is checked (bounded, B7).
    if (checkSession) {
      let open = false;
      let failed = false;
      for (let i = 0; i < 3; i++) {
        const checked = s.sid;
        failed = false;
        try { open = Boolean(checked) && await checkSession(checked, s.agentId); } catch { open = false; failed = true; }
        if (s.closed) return;
        s.sid = currentSid(s.sid);
        if (s.sid === checked) break;
        open = false;
      }
      // A sign-in that ended while its connection was down may reconnect only to finish the
      // calls it parked (never on a database error: fail closed).
      const rec = s.reconnect ? parked.get(parkKey(s.agentId, s.sid)) : null;
      if (!open && !failed && rec?.ended && rec.dialogs.size > 0) { open = true; s.ended = true; s.endedAt = rec.endedAt; }
      if (!open) {
        log('warn', 'rejected after handshake: sign-in session not open', s);
        return closeSession(s, CLOSE.FORBIDDEN, 'sign-in session ended');
      }
    }
    if (s.ended && !(s.reconnect && parked.get(parkKey(s.agentId, s.sid))?.dialogs.size)) return closeSession(s, CLOSE.FORBIDDEN, 'sign-in session ended');

    // One relay session per agent: the newest connection wins — except (0d, B6a) while the
    // current one belongs to an ENDED desk sign-in that is still finishing a call: another
    // sign-in must not take the phone away mid-call, so it is refused until the call ends.
    const old = byAgent.get(s.agentId);
    if (old && old !== s && !old.closed && old.ended && liveDialogs(old) > 0 && old.sid !== s.sid) {
      log('warn', 'rejected: phone still in a call of an ended desk sign-in', s);
      return closeSession(s, CLOSE.IN_USE_ENDED, IN_USE_ENDED_REASON);
    }
    // B6b: the same sign-in reconnecting (network blip, ticket kind 'reconnect') keeps its calls
    // and its ended state — from the still-open old session or, when the old connection dropped
    // first (the usual blip), from the parked record. A 'connect' (page refresh: the browser's
    // calls died with the page) inherits nothing and drops the parked record, so a dead call
    // never blocks sign-out, holds an ended relay to the cap, or refuses another desk (4423).
    const rec = takeParked(s.agentId, s.sid);
    if (s.reconnect) {
      if (old && old !== s && !old.closed && old.sid && old.sid === s.sid) inheritCalls(s, old);
      if (rec) inheritCalls(s, rec);
    }
    // Register the new session first, so listeners of the old session's
    // 'session-close' (phone presence, CP3-D) see that a newer session exists.
    byAgent.set(s.agentId, s);
    if (old && old !== s) closeSession(old, CLOSE.REPLACED, 'replaced by a new connection');
    if (s.ended && liveDialogs(s) === 0) return closeSession(s, CLOSE.FORBIDDEN, 'sign-in session ended');

    log('info', 'browser connected', s);
    events.emit('session-open', { agentId: s.agentId, extension: s.extension });
    openUpstream(s);
  }

  /** 0d Renew: the newest sid for `sid` (moveSession while an upgrade was in flight). */
  function currentSid(sid) {
    for (let i = 0; sid && renamed.has(sid) && i < 8; i++) sid = renamed.get(sid).sid;
    return sid;
  }

  /** B6b: copy the live calls, confirmed set and ended state of the replaced session (or parked record). */
  function inheritCalls(s, old) {
    for (const [callId, t] of old.dialogs) if (!t && !s.dialogs.has(callId)) s.dialogs.set(callId, null);
    for (const c of old.confirmed) if (s.dialogs.has(c)) s.confirmed.add(c);
    for (const c of old.challenged) if (s.dialogs.has(c)) s.challenged.add(c);
    if (old.ended || s.ended) {
      s.ended = true;
      s.endedAt = old.endedAt || s.endedAt || now();
      if (liveDialogs(s) > 0 && !s.capTimer) {
        s.closeWhenIdle = true;
        const left = Math.max(0, s.endedAt + L.endedCapMs - now());
        s.capTimer = setTimeout(() => closeSession(s, CLOSE.FORBIDDEN, 'sign-in session ended (time limit)'), left);
        s.capTimer.unref?.();
      }
    }
  }

  function openUpstream(s) {
    let up;
    try {
      up = new WebSocket(telephony.relayUpstreamUrl, 'sip', {
        handshakeTimeout: L.upstreamTimeoutMs,
        maxPayload: L.maxPayload,
        perMessageDeflate: false,
        ...tlsOptions,
      });
    } catch (err) {
      log('error', `upstream config error: ${err.message}`, s);
      return closeSession(s, CLOSE.UPSTREAM_FAILED, 'phone server unavailable');
    }
    s.upstream = up;
    up.on('open', () => {
      if (s.closed) return up.close();
      if (up.protocol !== 'sip') {
        log('error', 'upstream did not accept the "sip" subprotocol', s);
        return closeSession(s, CLOSE.UPSTREAM_FAILED, 'phone server protocol error');
      }
      log('info', 'upstream connected', s);
      for (const text of s.queue) up.send(text);
      s.queue = []; s.queuedBytes = 0;
    });
    up.on('message', (data, isBinary) => onUpstreamFrame(s, data, isBinary));
    up.on('pong', () => { s.alive.upstream.waiting = false; });
    up.on('unexpected-response', (_req, res) => {
      log('error', `upstream handshake refused (HTTP ${res.statusCode})`, s);
      closeSession(s, CLOSE.UPSTREAM_FAILED, 'phone server unavailable', { park: true });
    });
    up.on('error', (err) => {
      log('error', `upstream error: ${err.code || err.message}`, s);
      closeSession(s, CLOSE.UPSTREAM_FAILED, 'phone server unavailable', { park: true });
    });
    up.on('close', () => closeSession(s, CLOSE.UPSTREAM_CLOSED, 'phone server closed the connection', { park: true }));
  }

  function takeToken(s) {
    const t = now();
    s.tokens = Math.min(L.frameBurst, s.tokens + ((t - s.lastRefill) / 1000) * L.framesPerSec);
    s.lastRefill = t;
    if (s.tokens < 1) return false;
    s.tokens -= 1;
    return true;
  }

  function onBrowserFrame(s, data, isBinary) {
    if (s.closed) return;
    if (isBinary) return closeSession(s, CLOSE.UNSUPPORTED, 'binary frames not allowed');
    if (!takeToken(s)) {
      log('warn', 'frame rate limit exceeded', s);
      return closeSession(s, CLOSE.POLICY, 'too many messages');
    }
    const text = data.toString('utf8');
    const verdict = checkOutboundFrame(text, s.extension, (callId) => s.dialogs.has(callId));
    if (!verdict.allow) {
      log('warn', `blocked frame: ${verdict.reason}`, s);
      return closeSession(s, verdict.code, verdict.reason);
    }
    // 0d §2a.3: an ended sign-in session may only finish its existing calls — no new call,
    // no REGISTER refresh. Answered locally; the call in progress is not touched.
    // REGISTER gets 503 (B1): the phone engine treats 401/403/407 as a sign-in failure and
    // would hang the call up. INVITE passes only as a true in-dialog re-INVITE of a live call
    // or as the 401/407 auth retry of this phone's own not-yet-answered call; else 403.
    let authRetry = false;
    if (s.ended && verdict.parsed?.kind === 'request') {
      const p = verdict.parsed;
      const callId = p.headers['call-id']?.[0];
      let refuse = null;
      if (p.method === 'REGISTER') refuse = [503, 'Service Unavailable'];
      else if (p.method === 'INVITE') {
        const live = s.dialogs.has(callId) && !s.dialogs.get(callId);
        authRetry = !hasToTag(p) && s.dialogs.has(callId) && s.challenged.has(callId) && !s.confirmed.has(callId)
          && Boolean(p.headers.authorization || p.headers['proxy-authorization']);
        if (!((live && hasToTag(p)) || authRetry)) refuse = [403, 'Forbidden'];
      }
      if (refuse) {
        log('info', `refused ${p.method} on an ended sign-in session (${refuse[0]})`, s);
        try { if (s.browser.readyState === WebSocket.OPEN) s.browser.send(buildLocalResponse(p, refuse[0], refuse[1])); } catch { /* ignore */ }
        return;
      }
    }
    // A call this phone starts (passed the identity check above) belongs to it.
    if (verdict.parsed?.kind === 'request') trackDialog(s, verdict.parsed, { authRetry });
    else if (verdict.parsed?.kind === 'response') trackInviteResponse(s, verdict.parsed, { fromUpstream: false });
    if (verdict.parsed?.kind === 'request' && verdict.parsed.method === 'REGISTER') {
      s.lastRegisterHadAuth = Boolean(verdict.parsed.headers.authorization);
    }
    s.framesUp++;
    const up = s.upstream;
    if (up && up.readyState === WebSocket.OPEN) return up.send(text);
    // Upstream still connecting (or agent check pending): queue in order, bounded.
    s.queuedBytes += Buffer.byteLength(text);
    if (s.queue.length >= L.pendingMaxFrames || s.queuedBytes > L.maxPayload) {
      return closeSession(s, CLOSE.POLICY, 'too many messages before the phone server was ready');
    }
    s.queue.push(text);
  }

  function onUpstreamFrame(s, data, isBinary) {
    if (s.closed) return;
    if (isBinary) return closeSession(s, CLOSE.UPSTREAM_ERROR, 'unexpected binary frame from phone server');
    const text = data.toString('utf8');
    if (!isKeepAlive(text)) {
      const p = parseSipFrame(text);
      if (p.ok && p.kind === 'response' && p.cseqMethod === 'REGISTER') trackRegister(s, p);
      // A call FreeSWITCH sends to this phone belongs to it.
      if (p.ok && p.kind === 'request') trackDialog(s, p);
      else if (p.ok && p.kind === 'response') trackInviteResponse(s, p, { fromUpstream: true });
    }
    s.framesDown++;
    if (s.browser.readyState === WebSocket.OPEN) s.browser.send(text);
  }

  /**
   * Remember the calls (Call-IDs) that belong to this phone, so its in-dialog
   * requests (BYE, re-INVITE, UPDATE, INFO, REFER…) are allowed even though, on a
   * call FreeSWITCH sent to it, neither From nor To carries the extension.
   * Only INVITEs create entries: from FreeSWITCH (inbound calls) or from this phone
   * after the identity check. A BYE or CANCEL lets the entry go after a short delay
   * (late responses/retransmissions); the list is bounded and dies with the session.
   */
  function trackDialog(s, p, { authRetry = false } = {}) {
    const callId = p.headers['call-id']?.[0];
    if (!callId) return;
    if (p.method === 'INVITE') {
      if (s.dialogs.has(callId)) {
        // A new INVITE of a call that was failing (e.g. after a 407 challenge) is live again.
        // 0d (B1): on an ended session only this phone's own auth retry may do that — a
        // lingering or finished call is never revived.
        const t = s.dialogs.get(callId);
        if (t && (!s.ended || authRetry)) {
          clearTimeout(t); s.dialogs.set(callId, null); s.challenged.delete(callId);
          if (s.idleTimer) { clearTimeout(s.idleTimer); s.idleTimer = null; }
        }
        return;
      }
      if (s.dialogs.size >= L.maxDialogs) {
        const [oldest, timer] = s.dialogs.entries().next().value;
        if (timer) clearTimeout(timer);
        s.dialogs.delete(oldest);
      }
      s.dialogs.set(callId, null);
    } else if ((p.method === 'BYE' || p.method === 'CANCEL') && s.dialogs.has(callId) && !s.dialogs.get(callId)) {
      lingerDialog(s, callId);
    }
  }

  function lingerDialog(s, callId) {
    const t = setTimeout(() => s.dialogs.delete(callId), L.dialogLingerMs);
    t.unref?.();
    s.dialogs.set(callId, t);
    maybeCloseEnded(s);
  }

  /**
   * 0d §2a.2: a call that never came up (final 3xx-6xx to its first INVITE, either
   * direction — e.g. the ended desk declining a ringing offer with 486) is over, so it no
   * longer counts as a live call. A failed re-INVITE of a confirmed call changes nothing.
   */
  function trackInviteResponse(s, p, { fromUpstream = false } = {}) {
    if (p.cseqMethod !== 'INVITE') return;
    const callId = p.headers['call-id']?.[0];
    if (!callId || !s.dialogs.has(callId)) return;
    if (p.status >= 200 && p.status < 300) { s.confirmed.add(callId); s.challenged.delete(callId); return; }
    if (p.status >= 300 && !s.confirmed.has(callId) && !s.dialogs.get(callId)) {
      // Only FreeSWITCH's challenge to this phone's own INVITE allows the ended-session auth
      // retry; the browser answering 401/407 itself never does.
      if ((p.status === 401 || p.status === 407) && fromUpstream) s.challenged.add(callId); else s.challenged.delete(callId);
      lingerDialog(s, callId);
    }
  }

  /** Calls of this phone still up (not ended by BYE / CANCEL / a final failure). */
  function liveDialogs(s) {
    let n = 0;
    for (const t of s.dialogs.values()) if (!t) n++;
    return n;
  }

  /** 0d: an ended session whose last call just ended closes shortly after. */
  function maybeCloseEnded(s) {
    if (!s.closeWhenIdle || s.closed || s.idleTimer || liveDialogs(s) > 0) return;
    s.idleTimer = setTimeout(() => {
      s.idleTimer = null;
      if (liveDialogs(s) === 0) closeSession(s, CLOSE.FORBIDDEN, 'sign-in session ended');
    }, L.endedCloseDelayMs);
    s.idleTimer.unref?.();
  }

  /**
   * 0d §2a.1-2: the desk sign-in session `sid` ended. Only the relay session of that sid is
   * touched (ending desk A never closes desk B's phone). No live call → closed at once;
   * otherwise it keeps finishing its calls (in-dialog only) and closes after the last one,
   * at the latest after endedCapMs. Never sends a hang-up.
   * @returns {'none'|'closed'|'deferred'}
   */
  function endSession(sid, { capMs = L.endedCapMs } = {}) {
    if (!sid) return 'none';
    let result = 'none';
    for (const s of [...sessions.values()]) {
      if (s.sid !== sid || s.closed) continue;
      if (!s.ended) s.endedAt = now();
      s.ended = true;
      if (liveDialogs(s) === 0) { closeSession(s, CLOSE.FORBIDDEN, 'sign-in session ended'); if (result === 'none') result = 'closed'; continue; }
      s.closeWhenIdle = true;
      if (!s.capTimer) {
        s.capTimer = setTimeout(() => closeSession(s, CLOSE.FORBIDDEN, 'sign-in session ended (time limit)'), capMs);
        s.capTimer.unref?.();
      }
      log('info', `sign-in session ended; phone kept for ${liveDialogs(s)} call(s)`, s);
      result = 'deferred';
    }
    // A dropped connection of this sid with calls: wait for its reconnect (or the record's expiry).
    for (const rec of parked.values()) {
      if (rec.sid !== sid || rec.dialogs.size === 0) continue;
      if (!rec.ended) { rec.ended = true; rec.endedAt = now(); }
      result = 'deferred';
    }
    return result;
  }

  function trackRegister(s, p) {
    if (p.status >= 200 && p.status < 300) {
      const exp = registerExpires(p);
      if (exp === 0) {
        if (s.registered) { s.registered = false; events.emit('unregistered', { agentId: s.agentId, extension: s.extension, reason: 'unregister' }); }
      } else if (!s.registered) {
        s.registered = true;
        events.emit('registered', { agentId: s.agentId, extension: s.extension });
      }
      // The password was accepted: earlier refusals were not a guessing attempt.
      authFails.delete(s.agentId);
      return;
    }
    if (!isCredentialRefusal(p, s.lastRegisterHadAuth)) return;
    const list = recent(authFails, s.agentId, L.authFailWindowMs);
    list.push(now());
    authFails.set(s.agentId, list);
    if (list.length >= L.authFailMax) {
      log('warn', 'SIP registration failed too often; closing', s);
      // Let the browser see the final 401/403 first, then close.
      setImmediate(() => closeSession(s, CLOSE.AUTH_LIMIT, 'too many failed phone sign-ins'));
    }
  }

  // ── Heartbeat ───────────────────────────────────────────────────────────────
  function heartbeat() {
    const t = now();
    for (const s of sessions.values()) {
      for (const [leg, w] of [['browser', s.browser], ['upstream', s.upstream]]) {
        if (!w || w.readyState !== WebSocket.OPEN) continue;
        const a = s.alive[leg];
        if (a.waiting && t - a.pingAt > L.pongTimeoutMs) {
          log('warn', `${leg} heartbeat timeout`, s);
          try { w.terminate(); } catch { /* ignore */ }
          closeSession(s, leg === 'browser' ? CLOSE.GOING_AWAY : CLOSE.UPSTREAM_CLOSED, `${leg} not responding`, { park: true });
          break;
        }
        if (!a.waiting && t - a.pingAt >= L.pingIntervalMs) {
          a.waiting = true; a.pingAt = t;
          try { w.ping(); } catch { /* ignore */ }
        }
      }
    }
  }
  const hbTimer = setInterval(heartbeat, L.heartbeatTickMs);
  hbTimer.unref?.();

  // ── Shutdown ────────────────────────────────────────────────────────────────
  async function close() {
    accepting = false;
    clearInterval(hbTimer);
    if (server) server.off('upgrade', upgradeListener);
    const all = [...sessions.values()];
    for (const s of all) closeSession(s, CLOSE.GOING_AWAY, 'server shutting down');
    for (const rec of parked.values()) clearTimeout(rec.timer);
    parked.clear();
    const deadline = now() + L.shutdownGraceMs;
    const sockets = all.flatMap((s) => [s.browser, s.upstream]).filter(Boolean);
    while (sockets.some((w) => w.readyState !== WebSocket.CLOSED) && now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    for (const w of sockets) if (w.readyState !== WebSocket.CLOSED) w.terminate();
    await new Promise((r) => wss.close(() => r()));
    log('info', `stopped (${all.length} session(s) closed)`);
  }

  function upgradeListener(req, socket, head) {
    try { handleUpgrade(req, socket, head); } catch (err) {
      logger.error(`[sip-relay] upgrade error: ${err.message}`);
      socket.destroy();
    }
  }
  if (server) server.on('upgrade', upgradeListener);

  return {
    events,
    upgradeListener,
    handleUpgrade,
    close,
    heartbeat,
    stats: () => ({ sessions: sessions.size, agents: byAgent.size, accepting }),
    hasSession: (agentId) => byAgent.has(agentId),
    /** 0d §2a.2: the agent's phone carries a call now (the relay's own dialogs). */
    hasLiveDialog: (agentId) => { const s = byAgent.get(agentId); return Boolean(s && !s.closed && liveDialogs(s) > 0) || parkedLive(agentId); },
    /** sid of the agent's current relay session (newest wins), or null. */
    sessionSid: (agentId) => byAgent.get(agentId)?.sid ?? null,
    /**
     * 0d §8 Renew: the desk signed in again in place — its open relay session now belongs to
     * the new sid. Nothing is closed or re-sent; live dialogs are untouched. An already ended
     * session is not revived. @returns {number} sessions moved
     */
    moveSession: (fromSid, toSid) => {
      if (!fromSid || !toSid || fromSid === toSid) return 0;
      // Remember the move briefly: an upgrade whose ticket was consumed just before the
      // Renew is not in `sessions` yet and resolves its sid through this map (B7).
      const cutoff = now() - 120_000;
      for (const [k, v] of renamed) if (v.at < cutoff) renamed.delete(k);
      renamed.set(fromSid, { sid: toSid, at: now() });
      let n = 0;
      for (const s of sessions.values()) if (s.sid === fromSid && !s.closed && !s.ended) { s.sid = toSid; n++; }
      for (const [key, rec] of [...parked]) {
        if (rec.sid !== fromSid || rec.ended) continue;
        parked.delete(key);
        rec.sid = toSid;
        parked.set(parkKey(rec.agentId, toSid), rec);
      }
      return n;
    },
    endSession,
    authLock,
    closeAgent: (agentId, reason = 'closed by server') => {
      const s = byAgent.get(agentId);
      if (s) closeSession(s, CLOSE.FORBIDDEN, reason);
      return Boolean(s);
    },
  };
}

/**
 * Attach the relay to the HTTP server only when the customer mode allows WebRTC.
 * Returns null (and attaches nothing) for EXTERNAL_PBX.
 */
let shared = null;
/** The running relay (null when the mode has no browser phone), for the ticket service. */
export function getSipRelay() { return shared; }

export function initSipRelay({ server, config, ticketStore, loadAgent, checkSession, logger }) {
  if (!modeAllowsWebrtc(config.telephony?.mode)) { shared = null; return null; }
  shared = createSipRelay({
    server,
    telephony: config.telephony,
    allowedOrigins: config.cors.origin,
    ticketStore,
    loadAgent,
    checkSession,
    logger,
    limits: { maxConnections: config.telephony.relayMaxConnections || DEFAULTS.maxConnections },
  });
  return shared;
}
