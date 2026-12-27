import React from 'react';
import { PhoneCall, PhoneOff } from 'lucide-react';
import { Button } from '../../ui/primitives.jsx';

/**
 * Phone lifecycle notices (CP3-E). Display only; the agent always makes the choice.
 */

/** Phone is back after PHONE_OFFLINE. Never sets Available on its own. */
export function PhoneRecoveredPrompt({ onAvailable }) {
  return (
    <div role="status" aria-label="Phone reconnected"
      className="flex flex-wrap items-center gap-3 rounded-lg border border-status-available/40 bg-status-available/10 px-4 py-3">
      <PhoneCall size={18} className="text-status-available shrink-0" aria-hidden="true" />
      <p className="flex-1 min-w-0 text-sm text-ink">
        <span className="font-semibold">Your browser phone is back.</span>{' '}
        You are still on break (Phone offline). Set yourself Available when you are ready to take calls.
      </p>
      <Button variant="call" size="sm" onClick={onAvailable}>Set Available</Button>
    </div>
  );
}

/** The supervisor turned the browser phone off for this agent. */
export function PhoneDisabledNotice({ inCall }) {
  return (
    <div role="alert" aria-label="Browser phone turned off"
      className="flex items-start gap-3 rounded-lg border border-status-ringing/50 bg-status-ringing/10 px-4 py-3">
      <PhoneOff size={18} className="mt-0.5 text-status-ringing shrink-0" aria-hidden="true" />
      <p className="text-sm text-ink">
        {inCall
          ? 'Your supervisor turned off the browser phone for you. It will sign out when this call ends — the call is not interrupted.'
          : 'Your supervisor turned off the browser phone for you. Use your desk phone for calls.'}
      </p>
    </div>
  );
}

/**
 * F-1a (D3): the desk session ended while a call is live. The call and the phone's own
 * controls stay; the desk signs in again after the call. Polite: it must not talk over
 * the caller's audio cues for a screen-reader user.
 */
export function SessionEndedNotice({ message }) {
  // 0d: says why and who ("Your session was ended by <name> — finish this call …").
  const lead = message || 'Your session has ended — finish this call, then sign in again.';
  return (
    <div role="status" aria-live="polite" aria-label="Session ended"
      className="flex items-start gap-3 rounded-lg border border-status-ringing/50 bg-status-ringing/10 px-4 py-3">
      <PhoneOff size={18} className="mt-0.5 text-status-ringing shrink-0" aria-hidden="true" />
      <p className="text-sm text-ink">
        {lead} Outcomes, notes and status changes cannot be saved until you sign in.
      </p>
    </div>
  );
}

/** 0d: the server could not check the sign-in (503). Not a sign-out; the desk retries. */
export function AuthUnavailableNotice() {
  return (
    <div role="status" aria-live="polite" aria-label="Sign-in check"
      className="flex items-center gap-3 rounded-lg border border-status-ringing/50 bg-status-ringing/10 px-4 py-2">
      <span className="text-sm text-ink">Can't check your sign-in — retrying. You stay signed in; calls are not affected.</span>
    </div>
  );
}
