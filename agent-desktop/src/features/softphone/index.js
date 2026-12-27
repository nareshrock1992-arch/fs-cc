/**
 * Public surface of the softphone feature. Code outside features/softphone/ imports
 * only from here, never from engine/ directly.
 *
 * CP-4: provider, hook and helpers. CP-5: SoftphonePanel and stopSoftphoneIfActive().
 * Dashboard.jsx loads this lazily, and only when VITE_WEBRTC_ENABLED === 'true'.
 */
import { peekPhoneService } from './phoneSingleton';
import { phoneHasLiveCall } from './presence';

export { default as SoftphonePanel } from './ui/SoftphonePanel';
export { PhoneProvider } from './PhoneProvider';
export { usePhone } from './usePhone';
export { isWebrtcEnabled, getSoftphoneEligibility } from './adapters/configAdapter';
export { describePhoneIndicator } from './adapters/agentStateAdapter';
export { phoneHasLiveCall } from './presence';
export { finishOnlyPhone, declineRingingOffer, FINISH_ONLY_REASON, CONFERENCE_BLOCKED_REASON } from './sessionGuard';

/**
 * Log the browser phone out if it was ever started. Called on desk logout.
 * Never creates the engine, and never throws.
 */
export async function stopSoftphoneIfActive() {
  const service = peekPhoneService();
  if (!service) return;
  try {
    await service.logout();
  } catch {
    /* desk logout must continue even if the phone is already gone */
  }
}

/**
 * F-1a (D3) session ended: sign the browser phone out ONLY when no call leg is live.
 * service.logout() hangs up a live call, so it is never called while one exists — the
 * state is read again right before, in case a call arrived meanwhile.
 * @returns {Promise<'stopped'|'busy'|'none'>}
 */
export async function stopSoftphoneIfIdle() {
  const service = peekPhoneService();
  if (!service) return 'none';
  if (phoneHasLiveCall(service.store.get())) return 'busy';
  try {
    await service.logout();
  } catch {
    /* the phone is already gone */
  }
  return 'stopped';
}
