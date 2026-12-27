import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import CurrentBreakPanel from '../components/CurrentBreakPanel.jsx';
import CallHistory from '../components/CallHistory.jsx';
import BreakHistory from '../components/BreakHistory.jsx';
import QueueCard from '../components/QueueCard.jsx';
import PerformanceCard from '../components/PerformanceCard.jsx';
import AppShell from '../shell/AppShell.jsx';
import StatusSelector from '../shell/StatusSelector.jsx';
import { buildLamps } from '../shell/ConnectionLamps.jsx';
import { Section, EmptyState } from '../ui/primitives.jsx';
import { correlate } from '../interactions/correlate.js';
import PhoneConsole from './phone/PhoneConsole.jsx';
import IncomingCallNotification from './phone/IncomingCallNotification.jsx';
import { PhoneRecoveredPrompt, PhoneDisabledNotice, SessionEndedNotice, AuthUnavailableNotice } from './phone/PhoneNotices.jsx';
import SessionExpiryBanner from './SessionExpiryBanner.jsx';
import WrapUpPanel from './WrapUpPanel.jsx';
import PhoneConnectionStatus from '../shell/PhoneConnectionStatus.jsx';
import { phonePresence, availableBlockedReason, showRecoveryPrompt, phoneHasLiveCall, PHONE } from '../features/softphone/presence.js';
import InteractionWorkspace from './InteractionWorkspace.jsx';
import CallStrip from './CallStrip.jsx';
import ColleaguesPanel from '../colleagues/ColleaguesPanel.jsx';
import CallerHistoryCard from '../callerHistory/CallerHistoryCard.jsx';
import { useCallerHistory } from '../callerHistory/useCallerHistory.js';
import { useCallContext } from './CallerContext.jsx';
import CallbacksCard from '../callbacks/CallbacksCard.jsx';
import ShortcutHelp from '../shortcuts/ShortcutHelp.jsx';
import { shortcutFor, allowedActions } from '../shortcuts/shortcuts.js';
import { startRingAlert } from '../alerts/ringAlert.js';
import RingAlertOffer from '../alerts/RingAlertOffer.jsx';
import { api } from '../api/client.js';
import { useNewEvaluationCount } from '../quality/useNewEvaluationCount.js';
import { useMediaQuery } from '../hooks/useMediaQuery.js';

import {
  CustomerPanel, QueueSummary, ActivityStrip, NotReachableBanner,
} from './ContextPanels.jsx';

/** F-1b D2 — shown on Sign out while a call rings or is live (same words as the server's 409). */
export const SIGN_OUT_BLOCKED = 'Finish the call first';

// QM1 "My evaluations": its own chunk, loaded only when the agent opens Quality.
const QualityPage = lazy(() => import('../quality/QualityPage.jsx'));

/**
 * Desk — the whole Agent Desktop layout (presentation only).
 * Dashboard.jsx owns all data, polling, socket events and status logic and passes them in;
 * `phone` is the live usePhone() object (null when the browser phone is not built in).
 */
export default function Desk({ phone, data, actions, theme, nav }) {
  const {
    agent, agentStatus, view, queues, perf, perfLoading, callState, apiOk, socketUp, eslConn,
    breakCodes, currentBreakCfg, toast, recentCalls, recentLoading, dialRequest,
    webrtcAllowed = false, serverPhone = 'none', webrtcRevoked = false, wrapUpSeconds = null,
    sessionEnded = false, authUnavailable = false, expiresAt = null, sessionEndMessage = null,
  } = data;
  const {
    setView, setToast, setDialRequest, onLogout, onStatusChange, onReturnFromBreak,
    onPhoneDisabled = () => {}, onSessionEndedIdle = () => {}, onRenewSession = null,
  } = actions;

  // Browser phone in use by THIS agent (server decides: mode, switch, internal, active).
  const usesBrowserPhone = Boolean(webrtcAllowed);
  const presence = phonePresence({ allowed: usesBrowserPhone, engine: phone?.state || null, server: serverPhone });
  const callOnPhone = Boolean(phone?.state?.call && phone.state.call.status !== 'ended');
  // F-1b D2: a call is ringing or live (browser phone incl. hold / consult / conference, or the
  // server's view of a desk-phone call) → no sign-out, and a warning before the tab closes.
  const callBusy = phoneHasLiveCall(phone?.state) || callState?.phase === 'ringing' || callState?.phase === 'talking';
  const signOutBlockedReason = callBusy ? SIGN_OUT_BLOCKED : null;
  useEffect(() => {
    if (!callBusy) return undefined;
    const warn = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [callBusy]);
  // Context panels (customer, caller history, callbacks, colleagues, queues) mount in
  // exactly one place: the right-hand aside from 1280 px, inline below the call otherwise.
  const wide = useMediaQuery('(min-width: 1280px)');

  // Supervisor turned the browser phone off: never cut a call — sign the phone out
  // only once no call is active, then hide it.
  useEffect(() => {
    if (!webrtcRevoked || callOnPhone) return;
    let done = false;
    Promise.resolve(phone?.logout?.()).catch(() => {}).finally(() => { if (!done) onPhoneDisabled(); });
    return () => { done = true; };
  }, [webrtcRevoked, callOnPhone]); // eslint-disable-line react-hooks/exhaustive-deps

  // F-1a (D3) session ended: a call in progress is never cut. While any leg is live
  // (ringing, connected, on hold, consult, conference) the phone and its own controls
  // stay; once every leg is over, Dashboard signs the phone out and shows sign-in.
  const phoneLive = phoneHasLiveCall(phone?.state || null);
  useEffect(() => {
    if (!sessionEnded || phoneLive) return;
    onSessionEndedIdle();
  }, [sessionEnded, phoneLive]); // eslint-disable-line react-hooks/exhaustive-deps

  const result = correlate({
    esl: callState,
    sip: phone?.state?.call || null,
    phoneSignedIn: phone?.state?.registration === 'registered',
  });
  // QM1 rail count: asked on desk load and when idle again; never during a call.
  const qualityCount = useNewEvaluationCount({ busy: Boolean(result.interaction) || callOnPhone });
  const railNav = nav.map((n) => (n.key === 'quality'
    ? { ...n, badge: qualityCount.count ?? 0, badgeLabel: (c) => `${c} new evaluation${c === 1 ? '' : 's'}` }
    : n));
  // Desk-phone agents (EXTERNAL_PBX, gateway, not enabled) get no phone lamp at all.
  const phoneLamp = usesBrowserPhone && presence.key !== PHONE.HIDDEN
    ? { level: presence.level, label: presence.detail }
    : null;
  const lamps = buildLamps({ apiOk, socketConnected: socketUp, eslConnected: eslConn, phone: phoneLamp });
  // Warn only when the phone really cannot take calls (signed out, failed, offline) —
  // not during a short reconnect, which the 15 s grace covers without any state change.
  const notReachable = usesBrowserPhone && agentStatus === 'Available'
    && [PHONE.SIGNED_OUT, PHONE.FAILED, PHONE.OFFLINE, PHONE.IN_USE].includes(presence.key);
  const blockedReason = usesBrowserPhone ? availableBlockedReason(presence) : null;
  const recovered = usesBrowserPhone && showRecoveryPrompt({ presence, agentStatus, breakCode: agent?.break_code });
  // Keep the console (mute, hold, end call) for a call in progress even after a
  // supervisor switched the phone off; hide it once the call is over.
  const showConsole = usesBrowserPhone && Boolean(phone) && (!webrtcRevoked || callOnPhone);

  // ── M8: keyboard shortcuts, help overlay, hidden-tab ring alert ─────────────
  const interaction = result.interaction;
  const ixStatus = interaction?.status;
  const controllable = Boolean(showConsole && interaction?.controllable);
  const ringingHere = controllable && ixStatus === 'ringing';
  const [helpOpen, setHelpOpen] = useState(false);
  // M8 part 3a: the wrap-up panel asks the Callbacks card to open its schedule form.
  const [scheduleRequest, setScheduleRequest] = useState(null);
  // Drop a request once the card has opened its form for it, so the card remounting
  // (context panels move between aside and inline at 1280 px) never re-opens it.
  const onScheduleRequestHandled = useCallback((req) => {
    setScheduleRequest((cur) => (cur && cur.at === req?.at ? null : cur));
  }, []);
  const [statusMenuRequest, setStatusMenuRequest] = useState(0);
  const closeHelp = useCallback(() => setHelpOpen(false), []);
  const shortcutCtx = useRef(null);
  shortcutCtx.current = {
    phone, ringingHere,
    inCall: controllable && (ixStatus === 'connected' || ixStatus === 'held'),
    progressing: controllable && ['dialing', 'ringing-out', 'connecting'].includes(ixStatus),
    consulting: Boolean(phone?.state?.consult && phone.state.consult.status !== 'ended' && phone?.state?.call),
    agentStatus, readyBlocked: blockedReason,
  };
  useEffect(() => {
    const onKey = async (e) => {
      const action = shortcutFor(e);
      if (!action) return;
      const ctx = shortcutCtx.current;
      if (!allowedActions(ctx)[action]) return;
      e.preventDefault();
      const p = ctx.phone;
      switch (action) {
        case 'help': setHelpOpen((o) => !o); break;
        case 'answer': p?.answer(); break;
        case 'hangup': if (ctx.ringingHere) p?.reject(); else p?.hangup(); break;
        case 'mute': p?.toggleMute(); break;
        case 'hold': p?.toggleHold(); break;
        case 'notReady': setStatusMenuRequest((n) => n + 1); break;
        case 'ready':
          try { const r = await api.setStatus('Available'); onStatusChange(r.status ?? 'Available'); }
          catch (err) { setToast(err.message || 'Failed to change status'); }
          break;
        default: break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- reads the latest state through shortcutCtx

  // A call ringing on this browser phone while the tab is in the background:
  // flash the tab title and show one notification (if the agent allowed it).
  useEffect(() => {
    if (!ringingHere) return undefined;
    return startRingAlert({ caller: interaction?.name || interaction?.number, queue: interaction?.queue });
  }, [ringingHere, interaction?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // M8 S1: loaded here (not in the panels) so the aside / inline move at 1280 px never
  // refetches, and the Customer panel badge shares the Caller history card's one request.
  const callerHistory = useCallerHistory(result.interaction);
  const callContext = useCallContext(result.interaction);

  const context = (
    <>
      <CustomerPanel interaction={result.interaction} callContext={callContext} callerHistory={callerHistory} />
      <CallerHistoryCard interaction={result.interaction} history={callerHistory} />
      <CallbacksCard interaction={result.interaction} scheduleRequest={scheduleRequest}
        onScheduleRequestHandled={onScheduleRequestHandled}
        onDial={(n) => setDialRequest({ number: n, at: Date.now() })} />
      <ColleaguesPanel phone={showConsole ? phone : null} interaction={result.interaction} />
      <QueueSummary queues={queues} />
    </>
  );

  return (
    <AppShell
      agent={agent}
      queueNames={queues.map((q) => q.name)}
      lamps={lamps}
      theme={theme}
      onLogout={onLogout}
      signOutBlockedReason={signOutBlockedReason}
      nav={railNav}
      activeView={view}
      onNavigate={setView}
      aside={wide ? context : null}
      phoneStatus={usesBrowserPhone ? <PhoneConnectionStatus presence={presence} /> : null}
      statusSelector={
        <StatusSelector
          currentStatus={agentStatus}
          breakName={agent?.break_name}
          breakCodes={breakCodes}
          onStatusChange={onStatusChange}
          onError={setToast}
          availableBlockedReason={blockedReason}
          signOutBlockedReason={signOutBlockedReason}
          openRequest={statusMenuRequest}
        />
      }
    >
      {toast && (
        <div role="alert" className="rounded-lg p-3 border border-status-error/40 bg-status-error/10 flex items-center justify-between gap-3">
          <span className="text-sm text-status-error">{toast}</span>
          <button onClick={() => setToast(null)} aria-label="Dismiss" className="text-status-error/70 hover:text-status-error">
            <X size={15} />
          </button>
        </div>
      )}

      {/* Pages without the phone console: a call ringing on this browser phone is announced
          at the top with Answer / Reject (keyboard focus on Answer). On the Workspace page the
          console and the call card already show it. */}
      {view !== 'dashboard' && (
        <IncomingCallNotification interaction={result.interaction} phone={showConsole ? phone : null} />
      )}

      <ShortcutHelp open={helpOpen} onClose={closeHelp} />
      {showConsole && presence.key === PHONE.REGISTERED && <RingAlertOffer />}
      {sessionEnded && phoneLive && <SessionEndedNotice message={sessionEndMessage} />}
      {!sessionEnded && authUnavailable && <AuthUnavailableNotice />}
      {!sessionEnded && onRenewSession && <SessionExpiryBanner expiresAt={expiresAt} onRenew={onRenewSession} />}
      {webrtcRevoked && <PhoneDisabledNotice inCall={callOnPhone} />}
      {recovered && <PhoneRecoveredPrompt onAvailable={onReturnFromBreak} />}
      {notReachable && <NotReachableBanner extension={phone?.eligibility?.extension || agent?.avaya_extension} />}

      {/* Other pages: a compact call bar keeps the call visible and controllable. */}
      {view !== 'dashboard' && result.interaction && (
        <CallStrip interaction={result.interaction} phone={phone} onOpenPhone={() => setView('dashboard')} hideRingActions={showConsole} />
      )}

      {view === 'dashboard' && (
        <div className={showConsole
          ? 'grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-[minmax(18rem,22rem)_minmax(0,1fr)] items-start'
          : 'grid grid-cols-[minmax(0,1fr)] gap-4 items-start'}>
          {/* Browser phone only for agents who use it; desk-phone agents see no dial pad. */}
          {showConsole && (
            <div className="w-full max-w-[26rem] mx-auto lg:max-w-none lg:mx-0">
              <PhoneConsole phone={phone} interaction={result.interaction} dialRequest={dialRequest} presence={presence} />
            </div>
          )}
          <div className="space-y-4 min-w-0">
            <WrapUpPanel agentStatus={agentStatus} agentState={agent?.state} wrapUpSeconds={wrapUpSeconds}
              onScheduleCallback={(p) => setScheduleRequest({ ...p, at: Date.now() })} />
            <InteractionWorkspace
              result={result}
              phone={phone}
              agentStatus={agentStatus}
              queues={queues}
              perf={perf}
              recentCalls={recentCalls}
              recentLoading={recentLoading}
              onPickNumber={(n) => setDialRequest({ number: n, at: Date.now() })}
            />
            {agentStatus === 'On Break' && agent?.break_started_at && (
              <CurrentBreakPanel
                breakName={agent.break_name}
                breakCode={agent.break_code}
                breakStartedAt={agent.break_started_at}
                maxDurationSeconds={currentBreakCfg?.max_duration_seconds}
                warnThresholdSeconds={currentBreakCfg?.warn_threshold_seconds}
                onReturn={onReturnFromBreak}
                returnBlockedReason={blockedReason}
              />
            )}
            {result.interaction && <ActivityStrip perf={perf} />}
            {/* Context panel moves here below 1280 px. */}
            {!wide && <div className="xl:hidden rounded-lg border border-panel-border bg-panel-surface">{context}</div>}
          </div>
        </div>
      )}

      {view === 'queues' && (
        <>
          <Section title="My queues" actions={<span className="text-[0.6875rem] text-ink-faint">Live · 3s refresh</span>}>
            {queues.length === 0 ? (
              <EmptyState title="No queues assigned">Ask your supervisor to add you to a queue in the Admin UI.</EmptyState>
            ) : (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(15rem,1fr))] gap-3">
                {queues.map((q) => <QueueCard key={q.name} q={q} />)}
              </div>
            )}
          </Section>
          <PerformanceCard perf={perf} loading={perfLoading} />
        </>
      )}

      {view === 'calls' && <CallHistory />}
      {view === 'breaks' && <BreakHistory breakCodes={breakCodes} />}
      {view === 'quality' && (
        <Suspense fallback={<p role="status" className="text-sm text-ink-dim p-4">Loading your evaluations…</p>}>
          <QualityPage onNewCount={qualityCount.set} />
        </Suspense>
      )}

      <p className="text-[0.6875rem] text-ink-faint text-center pt-2">
        <button type="button" className="underline-offset-2 hover:underline hover:text-ink-dim" onClick={() => setHelpOpen(true)}>Keyboard shortcuts (?)</button>
        {' · '}CC Version 1.0.0 · © Naresh — All Rights Reserved
      </p>
    </AppShell>
  );
}
