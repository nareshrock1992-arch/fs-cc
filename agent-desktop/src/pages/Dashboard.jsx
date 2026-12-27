import { useState, useEffect, useCallback, useRef, lazy, Suspense } from 'react';
import { LayoutDashboard, PhoneCall, Coffee, ListOrdered, ClipboardCheck } from 'lucide-react';
import { api, notifyPageReload } from '../api/client.js';
import { socket, authenticateAgent, renewSocketSession } from '../api/socket.js';
import {
  isSessionEnded, isAuthUnavailable, onAuthUnavailableChange,
  getSessionExpiresAt, onSessionExpiryChange, sessionEndedMessage,
} from '../api/session.js';
import Desk               from '../workspace/Desk.jsx';

// ── Browser phone (WebRTC) ──────────────────────────────────────────────────
// CP3-E: the SERVER decides per agent (customer TELEPHONY_MODE, per-agent switch,
// internal agents only): /me.webrtc_allowed. The phone code (and sip.js) is loaded
// lazily and ONLY for an allowed agent, so EXTERNAL_PBX customers and desk-phone
// agents never load it, never request relay tickets and never connect.
// VITE_WEBRTC_ENABLED=false remains as an installation-wide kill switch.
const WEBRTC_ENABLED = import.meta.env.VITE_WEBRTC_ENABLED !== 'false';
const PhoneBridge = WEBRTC_ENABLED
  ? lazy(() => import('../features/softphone/ui/PhoneBridge.jsx'))
  : null;

const NAV = [
  { key: 'dashboard', label: 'Workspace', Icon: LayoutDashboard },
  { key: 'queues',    label: 'Queues',    Icon: ListOrdered },
  { key: 'calls',     label: 'Calls',     Icon: PhoneCall },
  { key: 'breaks',    label: 'Breaks',    Icon: Coffee },
  // QM1: own call evaluations (score + comments). The rail count comes from Desk.
  { key: 'quality',   label: 'Quality',   Icon: ClipboardCheck },
];
async function stopSoftphone() {
  if (!WEBRTC_ENABLED) return;
  try { await (await import('../features/softphone/index.js')).stopSoftphoneIfActive(); } catch {}
}
// F-1a (D3) session ended: sign the phone out only when no call leg is live.
async function stopSoftphoneIfIdle() {
  if (!WEBRTC_ENABLED) return 'none';
  try { return await (await import('../features/softphone/index.js')).stopSoftphoneIfIdle(); } catch { return 'none'; }
}

/** Fields from GET /agent-desk/me that the desk keeps on the agent object. */
function mePatch(fresh) {
  return {
    status: fresh.status, state: fresh.state,
    break_code: fresh.break_code ?? null,
    break_name: fresh.break_name ?? null,
    break_started_at: fresh.break_started_at ?? null,
    webrtc_allowed: fresh.webrtc_allowed === true,
    wrap_up_time: fresh.wrap_up_time ?? null,
  };
}

const QUEUE_INTERVAL = 3_000;
const PERF_INTERVAL  = 30_000;
// How long an offered (ringing) queue call is kept when /calls does not list it yet.
const OFFER_HOLD_MS  = 120_000;
// F-1b: a ringing card younger than this is not cleared by a Waiting / Idle that may be late.
const RING_SETTLE_MS = 1_500;

export default function Dashboard({ auth, theme }) {
  const { agent, logout, updateAgent, sessionEnded = false, finishEndedSession, endInfo = null, renewSession } = auth;
  // 0d: the server could not check the sign-in (503) — shown as "retrying", never a sign-out.
  const [authUnavailable, setAuthUnavailable] = useState(isAuthUnavailable);
  useEffect(() => onAuthUnavailableChange(setAuthUnavailable), []);
  // 0d: when the session reaches its time limit (X-Session-Expires-At / token exp).
  const [expiresAt, setExpiresAt] = useState(getSessionExpiresAt);
  useEffect(() => onSessionExpiryChange(setExpiresAt), []);

  const [queues,      setQueues]      = useState([]);
  const [perf,        setPerf]        = useState(null);
  const [perfLoading, setPerfLoading] = useState(true);
  const [eslConn,     setEslConn]     = useState(false);
  const [callState,   setCallState]   = useState(null);
  const [breakCodes,  setBreakCodes]  = useState([]);
  const [view,        setView]        = useState('dashboard'); // dashboard | calls | breaks
  const [toast,       setToast]       = useState(null);
  // Connectivity (display only): API reachability comes from the existing 3-s queue
  // poll; socket state from socket.io events; phone from PhoneBridge.
  const [apiOk,       setApiOk]       = useState(null);
  const [socketUp,    setSocketUp]    = useState(socket.connected);
  // This agent's recent calls (existing call-history API) for the Workspace list.
  const [recentCalls,   setRecentCalls]   = useState([]);
  const [recentLoading, setRecentLoading] = useState(true);
  // A number chosen from recent calls, loaded into the phone console display.
  const [dialRequest, setDialRequest] = useState(null);
  const fetchRecent = useCallback(async () => {
    try {
      const r = await api.callHistory({ limit: 12 });
      // leave out rows whose call-back number is the agent's own extension
      const rows = (r?.data || []).filter(c => (c.direction === 'outbound' ? c.dnis : c.ani) !== agent?.avaya_extension);
      setRecentCalls(rows.slice(0, 8));
    } catch { /* optional */ }
    finally { setRecentLoading(false); }
  }, []);
  useEffect(() => { fetchRecent(); }, [fetchRecent]);
  useEffect(() => { if (!callState) fetchRecent(); }, [callState, fetchRecent]);

  const agentId     = agent?.agent_id;
  const agentStatus = agent?.status || 'Logged Out';
  // Browser phone permission from the server (login response, then /me).
  const webrtcAllowed = WEBRTC_ENABLED && (agent?.webrtc_allowed ?? agent?.webrtc?.allowed) === true;
  // CP3-D server phone state ('none'|'online'|'grace'|'offline') and supervisor switch-off.
  const [serverPhone,   setServerPhone]   = useState('none');
  const [webrtcRevoked, setWebrtcRevoked] = useState(false);

  // Configured break codes (active + selectable) — source of truth for the
  // break menu, current-break thresholds, and history filters.
  const fetchBreakCodes = useCallback(async () => {
    try { setBreakCodes(await api.breakCodes()); } catch { /* keep last */ }
  }, []);
  useEffect(() => { fetchBreakCodes(); }, [fetchBreakCodes]);

  // Threshold lookup for the current break (by code) from the configured list.
  const currentBreakCfg = breakCodes.find(bc => bc.code === agent?.break_code) || null;

  // ── Queue stats polling ───────────────────────────────────────────────────
  const fetchQueues = useCallback(async () => {
    if (isSessionEnded()) return; // F-1a: nothing to ask once the session ended
    try { setQueues(await api.queues()); setApiOk(true); } catch { setApiOk(false); }
  }, []);

  // Socket connectivity for the "Live" lamp (separate listeners; the business
  // event handlers below are unchanged).
  useEffect(() => {
    const up = () => setSocketUp(true);
    const down = () => setSocketUp(false);
    socket.on('connect', up);
    socket.on('disconnect', down);
    setSocketUp(socket.connected);
    return () => { socket.off('connect', up); socket.off('disconnect', down); };
  }, []);

  useEffect(() => {
    fetchQueues();
    const id = setInterval(fetchQueues, QUEUE_INTERVAL);
    return () => clearInterval(id);
  }, [fetchQueues]);

  // ── Performance polling ───────────────────────────────────────────────────
  const fetchPerf = useCallback(async () => {
    if (isSessionEnded()) return;
    try { setPerf(await api.performance()); }
    catch {}
    finally { setPerfLoading(false); }
  }, []);

  useEffect(() => {
    fetchPerf();
    const id = setInterval(fetchPerf, PERF_INTERVAL);
    return () => clearInterval(id);
  }, [fetchPerf]);

  // ── Active call polling (fallback) ────────────────────────────────────────
  const fetchCalls = useCallback(async () => {
    if (isSessionEnded()) return;
    try {
      const calls  = await api.calls();
      const active = calls.find(c => !c.end_time);
      if (active) {
        setCallState(prev => {
          if (prev?.phase === 'talking' && prev.callUuid === active.call_uuid) return prev;
          return {
            phase:     active.agent_answer_time ? 'talking' : 'ringing',
            callUuid:  active.call_uuid,
            ani:       active.ani,
            caller_name: active.caller_name,
            queueName: active.queue_name,
            dnis:      active.dnis,
            startedAt: active.agent_answer_time || active.queue_enter_time || active.start_time,
          };
        });
      } else {
        // calls.agent_id is only set once a call is answered, so a call that is still
        // RINGING for this agent is not in /calls. Keep a ringing state that came from the
        // agent:offering event (for up to OFFER_HOLD_MS); end events below clear it.
        setCallState(prev =>
          prev?.phase === 'ringing' && prev.offeredAt && Date.now() - prev.offeredAt < OFFER_HOLD_MS
            ? prev : null);
      }
    } catch {}
  }, []);

  // Fill in number / caller name / queue for an offered call from the existing
  // agent-scoped call-detail API (the agent_history row is written before the event).
  const enrichOffer = useCallback(async (callUuid) => {
    try {
      const d = await api.callDetail(callUuid);
      setCallState(prev => prev?.callUuid === callUuid
        ? { ...prev, ani: prev.ani || d.ani, caller_name: prev.caller_name || d.caller_name, queueName: prev.queueName || d.queue_name, dnis: prev.dnis || d.dnis }
        : prev);
    } catch { /* optional enrichment */ }
  }, []);

  useEffect(() => {
    fetchCalls();
    const id = setInterval(fetchCalls, QUEUE_INTERVAL);
    return () => clearInterval(id);
  }, [fetchCalls]);

  // ── Authoritative status sync on mount ───────────────────────────────────
  // localStorage agent_info is written at login time and can be stale (e.g.
  // status='Logged Out') while the DB/FreeSWITCH already have status='Available'.
  // A single GET /api/agent-desk/me at mount corrects the snapshot without
  // polling. Failure is silent — the existing localStorage value is preserved.
  useEffect(() => {
    let mounted = true;
    api.me()
      .then(fresh => {
        if (mounted) { updateAgent(mePatch(fresh)); setServerPhone(fresh.phone_status || 'none'); }
      })
      .catch(err => console.warn('[agent-desktop] mount status sync failed — keeping existing status:', err.message));
    return () => { mounted = false; };
  }, [updateAgent]);

  // ── Socket.IO real-time events ────────────────────────────────────────────
  useEffect(() => {
    // Re-sync ESL status and agent status on every socket connect/reconnect.
    // The backend emits esl:status immediately on connection (socketService.js),
    // but that event can be missed if the Socket.IO transport drops during the
    // FreeSWITCH restart window. This REST call guarantees the UI reflects the
    // authoritative backend state regardless of event delivery timing.
    const onConnect = async () => {
      try {
        const { connected } = await api.eslStatus();
        setEslConn(connected);
      } catch { /* ignore — esl:status socket event is the primary path */ }
      // Re-sync agent status from DB on reconnect — guards against stale
      // localStorage after a backend restart that doesn't emit agent:status.
      try {
        const fresh = await api.me();
        updateAgent(mePatch(fresh)); setServerPhone(fresh.phone_status || "none");
      } catch { /* ignore — mount sync or next agent:status event will correct */ }
    };

    const onEslStatus   = ({ connected }) => setEslConn(connected);
    // F-1b: the server sends a content-free queue:changed { queue } for queues this agent
    // serves (no caller data, never call:enqueued). Refresh the cards; the 3 s poll stays.
    const onQueueUpdate = () => fetchQueues();
    // Display-only: an offered (ringing) call is cleared when the caller abandons; then the
    // existing poll re-syncs. (F-1b: agents no longer get channel:hangup — its channel id never
    // matched the call id; the end of a call arrives as call:bridge-end / call:abandoned.)
    const clearOffer = (uuid) =>
      setCallState(prev => (uuid && prev?.phase === 'ringing' && prev.callUuid === uuid ? null : prev));
    const onAbandoned   = ({ callUuid } = {}) => { clearOffer(callUuid); fetchQueues(); };

    // F-1b: FreeSWITCH events are handled in parallel on the server, so a Waiting / Idle from
    // the PREVIOUS ring can arrive just after a NEW offer — before or after the new ring's own
    // Receiving. Such a Waiting cannot be told apart from a real one, so one that arrives less
    // than RING_SETTLE_MS after the offer is ignored; a later one clears a ringing card that
    // missed its end event. A real early end still clears through its own end event
    // (call:bridge-end, call:abandoned, agent:no-answer) or the OFFER_HOLD_MS fallback.
    const clearStaleRing = () => setCallState(prev =>
      (prev?.phase === 'ringing' && Date.now() - (prev.offeredAt || 0) >= RING_SETTLE_MS) ? null : prev);

    const onAgentOffering = ({ callUuid, agentId: evtAgent }) => {
      if (evtAgent !== agentId) return;
      setCallState(prev =>
        prev?.callUuid === callUuid ? prev
          : { phase: 'ringing', callUuid, ani: null, queueName: null, startedAt: new Date().toISOString(), offeredAt: Date.now() }
      );
      enrichOffer(callUuid);
      fetchCalls();
    };

    const onCallBridged = ({ callUuid, agentId: evtAgent }) => {
      if (evtAgent !== agentId) return;
      setCallState(prev =>
        prev?.callUuid === callUuid
          ? { ...prev, phase: 'talking', startedAt: prev.startedAt || new Date().toISOString() }
          : prev
      );
      fetchCalls();
    };

    const onCallEnd = ({ callUuid }) => {
      setCallState(prev => prev?.callUuid === callUuid ? null : prev);
      setTimeout(fetchPerf, 2000);
    };

    const onAgentNoAnswer = ({ callUuid, agentId: evtAgent }) => {
      if (evtAgent !== agentId) return;
      setCallState(prev => prev?.callUuid === callUuid ? null : prev);
      setTimeout(fetchPerf, 2000);
    };

    const onAgentStatus = ({ agentId: evtAgent, status }) => {
      if (evtAgent !== agentId) return;
      // Guard: only apply status when the event carries a real value.
      // agent-status-change payloads can have status: null if the FreeSWITCH
      // header is absent; spreading null onto agent.status then causes
      // `null || 'Logged Out'` to display incorrectly.
      if (status != null) updateAgent({ status });
    };

    const onAgentState = ({ agentId: evtAgent, status, state }) => {
      if (evtAgent !== agentId) return;
      // agent-state-change events report state transitions (Waiting → Receiving →
      // In a queue call) but do NOT always include CC-Agent-Status.  When the
      // header is absent modesl returns null, and spreading { status: null } onto
      // prev.agent overwrites a valid 'Available' with null, which then renders as
      // 'Logged Out' via `agent?.status || 'Logged Out'`.
      // Fix: include each field in the patch only when the event actually provides
      // a value — identical logic to the Admin UI's `status ?? a.status` guard.
      updateAgent({
        ...(status != null && { status }),
        ...(state  != null && { state  }),
      });
      // F-1b: back to Waiting / Idle means no call is ringing here any more (another agent took
      // it, the caller left, or the ring ended) — clear a ringing card that missed its end event.
      if (state === 'Waiting' || state === 'Idle') clearStaleRing();
    };

    socket.on('connect',         onConnect);
    // If socket is already connected when this effect runs (e.g. initial mount
    // after the connection was established), fetch current status immediately —
    // the server's connect-time esl:status emit may have arrived before this
    // listener was registered.
    if (socket.connected) onConnect();
    socket.on('esl:status',      onEslStatus);
    socket.on('agent:offering',  onAgentOffering);
    socket.on('call:bridged',    onCallBridged);
    socket.on('call:bridge-end', onCallEnd);
    socket.on('agent:no-answer', onAgentNoAnswer);
    socket.on('agent:status',    onAgentStatus);
    socket.on('agent:state',     onAgentState);
    socket.on('queue:changed',   onQueueUpdate);
    socket.on('call:abandoned',  onAbandoned);
    // CP3-D phone presence (browser phone connectivity, separate from agent status).
    const onAgentPhone = ({ agentId: evtAgent, phone } = {}) => {
      if (evtAgent === agentId && phone) setServerPhone(phone);
    };
    const onWebrtcChanged = ({ agentId: evtAgent, allowed } = {}) => {
      if (evtAgent !== agentId) return;
      if (allowed) { setWebrtcRevoked(false); updateAgent({ webrtc_allowed: true }); }
      else setWebrtcRevoked(true); // Desk signs the phone out once no call is active
    };
    socket.on('agent:phone',          onAgentPhone);
    socket.on('agent:webrtc-changed', onWebrtcChanged);

    return () => {
      socket.off('connect',         onConnect);
      socket.off('esl:status',      onEslStatus);
      socket.off('agent:offering',  onAgentOffering);
      socket.off('call:bridged',    onCallBridged);
      socket.off('call:bridge-end', onCallEnd);
      socket.off('agent:no-answer', onAgentNoAnswer);
      socket.off('agent:status',    onAgentStatus);
      socket.off('agent:state',     onAgentState);
      socket.off('queue:changed',   onQueueUpdate);
      socket.off('call:abandoned',  onAbandoned);
      socket.off('agent:phone',          onAgentPhone);
      socket.off('agent:webrtc-changed', onWebrtcChanged);
    };
  }, [agentId, fetchQueues, fetchCalls, fetchPerf, updateAgent, enrichOffer]);

  // Pull authoritative status + break fields from the backend (single source of
  // truth for the break timer — never trusts a client clock).
  const syncMe = useCallback(async () => {
    try {
      const fresh = await api.me();
      updateAgent(mePatch(fresh));
    } catch { /* keep existing */ }
  }, [updateAgent]);

  // Browser refresh: tell the backend the page is reloading, so the time needed to
  // sign the phone in again is not counted as a lost phone (CP3-E). Desk-phone
  // agents send nothing.
  useEffect(() => {
    if (!webrtcAllowed) return undefined;
    const onPageHide = () => notifyPageReload();
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, [webrtcAllowed]);

  const onPhoneDisabled = useCallback(() => {
    setWebrtcRevoked(false);
    setServerPhone('none');
    updateAgent({ webrtc_allowed: false });
  }, [updateAgent]);

  // F-1a (D3) / 0d: the server ended the session. Called by Desk when no call leg is live
  // on the browser phone (a desk-phone agent: at once). Signs the phone out WITHOUT asking
  // the server for a status: with the ended session that request is refused (401), so the
  // desk sends none. 0d (D-S4): when the agent's LAST open desk session ends, the SERVER
  // sets the agent Logged Out in mod_callcenter (a bridged call continues); with another
  // desk still open nothing changes there. Then the sign-in page shows the message (who
  // ended it / time limit / idle / signed out elsewhere). A call that is live is never
  // touched: 'busy' → nothing happens now, Desk calls again when the call is over.
  const finishing = useRef(false);
  const retry = useRef(null);
  const onSessionEndedIdle = useCallback(async () => {
    if (finishing.current) return;
    finishing.current = true;
    try {
      const r = await stopSoftphoneIfIdle();
      if (r === 'busy') {
        // A call arrived in the meantime (or this view has no phone object): look again
        // in a moment. Local check only — no request goes to the server.
        clearTimeout(retry.current);
        retry.current = setTimeout(() => onSessionEndedIdle(), 1000);
        return;
      }
      finishEndedSession?.();
    } finally {
      finishing.current = false;
    }
  }, [finishEndedSession]);
  useEffect(() => () => clearTimeout(retry.current), []);

  // F-1b D2 / 0d: ask the server FIRST (POST /agent-desk/logout ends THIS desk session;
  // on the last one it also sets Logged Out). During a call it refuses (409
  // call_in_progress) and the phone and the call stay up. Other failures (offline, ended
  // session) sign out as before. A backend without the endpoint (404): the old way.
  async function handleLogout() {
    try { await api.logout(); } catch (err) {
      if (err?.code === 'call_in_progress') { setToast(err.message); return; }
      if (err?.status === 404) {
        try { await api.setStatus('Logged Out'); } catch (e2) {
          if (e2?.code === 'call_in_progress') { setToast(e2.message); return; }
        }
      }
    }
    await stopSoftphone();
    logout();
  }

  // 0d Renew: sign in again in place before the time limit (same agent id + PIN, the
  // current token sent along). No reload: the desk and the browser phone stay up — the
  // server moves the phone's relay to the new session, so the phone is NOT reconnected.
  // Only the token is replaced; the socket opens a fresh connection for the new session.
  const renewInPlace = useCallback(async (pin) => {
    const data = await api.renewLogin(agentId, pin);
    if (!data?.token) throw new Error('Sign-in failed. Please try again.');
    renewSession?.(data.token);
    authenticateAgent(data.token);
    renewSocketSession();
  }, [agentId, renewSession]);

  async function handleStatusChange(newStatus) {
    updateAgent({ status: newStatus });
    if (newStatus === 'Logged Out') { stopSoftphone(); setTimeout(logout, 500); return; }
    await syncMe();          // reconcile break_code/break_name/break_started_at
  }

  // Return-to-Available from the current-break panel. Sends NO break code.
  async function handleReturnFromBreak() {
    try {
      await api.setStatus('Available');
      await syncMe();
    } catch (err) {
      setToast(err.message || 'Failed to return to Available');
    }
  }

  // Presentation lives in workspace/Desk.jsx; this component keeps data and behaviour.
  const deskData = {
    agent, agentStatus, view, queues, perf, perfLoading, callState, apiOk, socketUp, eslConn,
    breakCodes, currentBreakCfg, toast, recentCalls, recentLoading, dialRequest,
    webrtcAllowed, serverPhone, webrtcRevoked, wrapUpSeconds: agent?.wrap_up_time ?? null,
    sessionEnded, authUnavailable, expiresAt,
    sessionEndMessage: sessionEnded ? sessionEndedMessage(endInfo, { inCall: true }) : null,
  };
  const deskActions = {
    setView, setToast, setDialRequest,
    onLogout: handleLogout, onStatusChange: handleStatusChange, onReturnFromBreak: handleReturnFromBreak,
    onPhoneDisabled, onSessionEndedIdle, onRenewSession: renewInPlace,
  };
  const renderDesk = (phone) => <Desk phone={phone} data={deskData} actions={deskActions} theme={theme} nav={NAV} />;

  if (!PhoneBridge || !webrtcAllowed) return renderDesk(null);
  return (
    <Suspense fallback={renderDesk(null)}>
      <PhoneBridge agent={agent} sessionEnded={sessionEnded}>{renderDesk}</PhoneBridge>
    </Suspense>
  );
}
