import React, { useEffect, useMemo } from 'react';
import { PhoneProvider } from '../PhoneProvider';
import { usePhone } from '../usePhone';
import { declineRingingOffer, finishOnlyPhone } from '../sessionGuard';

/**
 * PhoneBridge — gives the Agent Desktop shell the live browser-phone object
 * (state + actions from usePhone) through a render function:
 *
 *   <PhoneBridge agent={agent}>{(phone) => <Desk phone={phone} />}</PhoneBridge>
 *
 * Lazy-loaded only when VITE_WEBRTC_ENABLED=true, so sip.js stays out of the bundle
 * otherwise. Uses the same PhoneService singleton as before; engine unchanged.
 *
 * 0d: `sessionEnded` = the desk session was ended. The phone then keeps only the call
 * already up (see sessionGuard.js) and declines a ringing offer at once (SIP 486).
 */
export default function PhoneBridge({ agent, sessionEnded = false, children }) {
  return (
    <PhoneProvider agent={agent}>
      <Inner sessionEnded={sessionEnded}>{children}</Inner>
    </PhoneProvider>
  );
}

function Inner({ sessionEnded, children }) {
  const phone = usePhone();
  const call = phone.state?.call;
  const ringingIn = Boolean(call && call.direction === 'inbound' && call.status === 'ringing-in');
  useEffect(() => {
    if (sessionEnded && ringingIn) declineRingingOffer();
  }, [sessionEnded, ringingIn, call?.id]);
  const shown = useMemo(() => (sessionEnded ? finishOnlyPhone(phone) : phone), [sessionEnded, phone]);
  return children(shown);
}
