/**
 * 0d (D-S2, D-S6): browser phone after the desk session ended — keep only the current
 * call, refuse new calls, decline a ringing offer at once with SIP 486.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Invitation, SessionState } from 'sip.js';

const ctl = vi.hoisted(() => ({ phone: null, service: null }));
vi.mock('../usePhone', () => ({ usePhone: () => ctl.phone }));
vi.mock('../PhoneProvider', () => ({ PhoneProvider: ({ children }) => children }));
vi.mock('../phoneSingleton', () => ({ peekPhoneService: () => ctl.service }));

const { finishOnlyPhone, declineRingingOffer, FINISH_ONLY_REASON, CONFERENCE_BLOCKED_REASON } = await import('../sessionGuard');
const { default: PhoneBridge } = await import('../ui/PhoneBridge');
const { ticketErrorMessage, isFatalTicketError } = await import('../adapters/authAdapter');
const { phonePresence, availableBlockedReason, PHONE } = await import('../presence');

function fakeInvitation(state = SessionState.Initial) {
  const inv = Object.create(Invitation.prototype);
  Object.defineProperty(inv, 'state', { value: state });
  inv.reject = vi.fn(async () => {});
  return inv;
}
function fakeService(call, session) {
  return { store: { get: () => ({ call }) }, session, ringtone: { stop: vi.fn() }, reject: vi.fn(async () => {}) };
}
function makePhone(call) {
  const p = { state: { call, account: { extension: '1000' }, registration: 'registered' } };
  for (const m of ['answer', 'reject', 'hangup', 'toggleMute', 'toggleHold', 'sendDtmf', 'transfer', 'dial', 'startConsult', 'login', 'logout', 'mergeConference', 'completeConsult', 'cancelConsult', 'swapCalls']) p[m] = vi.fn();
  return p;
}
const ringingIn = { id: 'i1', direction: 'inbound', status: 'ringing-in' };
const active = { id: 'i2', direction: 'inbound', status: 'active' };

let host; let root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); ctl.phone = null; ctl.service = null; });

describe('declineRingingOffer', () => {
  it('ringing inbound offer → SIP 486 (Busy Here), ringtone stopped', async () => {
    const inv = fakeInvitation();
    const svc = fakeService(ringingIn, inv);
    expect(await declineRingingOffer(svc)).toBe('declined');
    expect(inv.reject).toHaveBeenCalledWith({ statusCode: 486 });
    expect(svc.ringtone.stop).toHaveBeenCalled();
    expect(svc.reject).not.toHaveBeenCalled();
  });

  it('an answered call or an outbound call is never touched', async () => {
    const inv = fakeInvitation(SessionState.Established);
    expect(await declineRingingOffer(fakeService(active, inv))).toBe('none');
    expect(await declineRingingOffer(fakeService({ id: 'o', direction: 'outbound', status: 'ringing-out' }, inv))).toBe('none');
    expect(inv.reject).not.toHaveBeenCalled();
  });

  it('unknown engine shape → public reject (603) as a fallback', async () => {
    const svc = fakeService(ringingIn, {});
    await declineRingingOffer(svc);
    expect(svc.reject).toHaveBeenCalledTimes(1);
  });
});

describe('finishOnlyPhone — keep this call only', () => {
  it('hang up, hold, mute, DTMF and transfer of the call pass through; dial, consult, sign-in refused', async () => {
    const phone = makePhone(active);
    const f = finishOnlyPhone(phone);
    f.hangup(); f.toggleHold(); f.toggleMute(); f.sendDtmf('1'); f.transfer('1002');
    expect(phone.hangup).toHaveBeenCalled();
    expect(phone.toggleHold).toHaveBeenCalled();
    expect(phone.toggleMute).toHaveBeenCalled();
    expect(phone.sendDtmf).toHaveBeenCalledWith('1');
    expect(phone.transfer).toHaveBeenCalledWith('1002');
    expect(await f.dial('0501234567')).toEqual({ ok: false, error: FINISH_ONLY_REASON });
    expect(await f.startConsult('1002')).toMatchObject({ ok: false });
    expect(await f.login('pw')).toMatchObject({ ok: false });
    expect(phone.dial).not.toHaveBeenCalled();
    expect(phone.startConsult).not.toHaveBeenCalled();
    expect(phone.login).not.toHaveBeenCalled();
    expect(f.finishOnly).toBe(true);
  });
});

describe('finishOnlyPhone — conference needs a NEW call (room dial) → refused', () => {
  it('mergeConference refused with a plain reason; consult completion (in-dialog REFER) still allowed', async () => {
    const phone = makePhone(active);
    const f = finishOnlyPhone(phone);
    expect(await f.mergeConference()).toEqual({ ok: false, error: CONFERENCE_BLOCKED_REASON });
    expect(phone.mergeConference).not.toHaveBeenCalled();
    f.completeConsult(); f.cancelConsult(); f.swapCalls();
    expect(phone.completeConsult).toHaveBeenCalled();
    expect(phone.cancelConsult).toHaveBeenCalled();
    expect(phone.swapCalls).toHaveBeenCalled();
    expect(f.conferenceBlockedReason).toBe(CONFERENCE_BLOCKED_REASON);
  });
});

describe('PhoneBridge with an ended session', () => {
  it('a new ringing offer is declined at once with 486; the desk gets the finish-only phone', () => {
    const inv = fakeInvitation();
    ctl.service = fakeService(ringingIn, inv);
    ctl.phone = makePhone(ringingIn);
    let seen;
    act(() => root.render(createElement(PhoneBridge, { agent: {}, sessionEnded: true }, (p) => { seen = p; return null; })));
    expect(inv.reject).toHaveBeenCalledWith({ statusCode: 486 });
    expect(seen.finishOnly).toBe(true);
    expect(ctl.phone.answer).not.toHaveBeenCalled();
  });

  it('session open: nothing is declined, the phone is passed unchanged', () => {
    const inv = fakeInvitation();
    ctl.service = fakeService(ringingIn, inv);
    ctl.phone = makePhone(ringingIn);
    let seen;
    act(() => root.render(createElement(PhoneBridge, { agent: {} }, (p) => { seen = p; return null; })));
    expect(inv.reject).not.toHaveBeenCalled();
    expect(seen).toBe(ctl.phone);
  });

  it('call in progress at the end: kept (no reject, no hangup)', () => {
    const inv = fakeInvitation(SessionState.Established);
    ctl.service = fakeService(active, inv);
    ctl.phone = makePhone(active);
    act(() => root.render(createElement(PhoneBridge, { agent: {}, sessionEnded: true }, () => null)));
    expect(inv.reject).not.toHaveBeenCalled();
    expect(ctl.phone.hangup).not.toHaveBeenCalled();
    expect(ctl.phone.logout).not.toHaveBeenCalled();
  });
});

describe('reconnect after the end', () => {
  it('the client refusal (no request sent) is fatal for the reconnect loop, with a plain message', () => {
    const err = Object.assign(new Error('x'), { status: 401, code: 'session_ended' });
    expect(isFatalTicketError(err)).toBe(true);
    expect(ticketErrorMessage(err)).toMatch(/cannot reconnect until you sign in again/);
  });
});

describe('presence — relay 4423 (phone in use on an ended desk)', () => {
  it('presence: "Phone in use on another desk", and Available is blocked with the reason', () => {
    const p = phonePresence({ allowed: true, engine: { account: { extension: '1000' }, connection: 'disconnected', registration: 'unregistered', relayInUse: true }, server: 'online' });
    expect(p.key).toBe(PHONE.IN_USE);
    expect(p.label).toBe('Phone in use on another desk');
    expect(availableBlockedReason(p)).toMatch(/in use on another desk/);
  });
});
