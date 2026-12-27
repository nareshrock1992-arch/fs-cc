/**
 * 0d (D-S2, D-S6): the browser phone after the desk session was ended.
 *
 * The phone keeps ONLY the call that is already up: hang up, hold, mute, DTMF and a
 * blind transfer (REFER) of that call — all in-dialog requests the relay still lets
 * through. Everything that would start a NEW call (a new INVITE from the ended phone, which
 * the relay refuses) is refused here, with the reason: dialling, a consult call, a
 * conference (it moves both legs into a room and then DIALS the room — if that dial is
 * refused the customer is left alone in the room), answering, and signing in again.
 * Completing a consult already up (REFER with Replaces) is in-dialog and stays allowed. A new ringing
 * offer is declined at once with SIP 486 (Busy Here), so mod_callcenter counts it as a
 * reject (not a no-answer) and the caller keeps their place in the queue.
 *
 * The engine (engine/, verbatim copy of FS-WebRTC) is NOT changed: its public reject()
 * answers 603. To answer 486 this module uses the engine's current Invitation, and
 * falls back to the public reject() (603, also a reject) if that shape ever changes.
 */
import { Invitation, SessionState } from 'sip.js';
import { peekPhoneService } from './phoneSingleton';

export const FINISH_ONLY_REASON = 'Your session has ended. You can finish this call, but not start a new one.';
export const CONFERENCE_BLOCKED_REASON = 'Your session has ended. A conference is not possible now — you can transfer this call or finish it.';

const refused = async () => ({ ok: false, error: FINISH_ONLY_REASON });

/**
 * The usePhone() object reduced to "finish this call only".
 * @param {object|null} phone  usePhone() result
 */
export function finishOnlyPhone(phone) {
  if (!phone) return phone;
  return {
    ...phone,
    finishOnly: true,
    finishOnlyReason: FINISH_ONLY_REASON,
    conferenceBlockedReason: CONFERENCE_BLOCKED_REASON,
    login: refused,
    dial: refused,
    startConsult: refused,
    mergeConference: async () => ({ ok: false, error: CONFERENCE_BLOCKED_REASON }),
    answer: async () => { await declineRingingOffer(); },
  };
}

/**
 * Decline a call ringing on the browser phone with SIP 486. No-op when nothing rings.
 * @returns {Promise<'declined'|'none'>}
 */
export async function declineRingingOffer(service = peekPhoneService()) {
  if (!service) return 'none';
  const call = service.store?.get?.()?.call;
  if (!call || call.direction !== 'inbound' || call.status !== 'ringing-in') return 'none';
  const invitation = service.session; // engine internal: the current SIP session
  if (invitation instanceof Invitation && invitation.state === SessionState.Initial) {
    service.pendingEndReason = 'Declined — your session has ended';
    try { service.ringtone?.stop?.(); } catch { /* ringtone already stopped */ }
    await invitation.reject({ statusCode: 486 }).catch(() => undefined);
    return 'declined';
  }
  await service.reject?.(); // fallback: 603 Decline, still a reject
  return 'declined';
}
