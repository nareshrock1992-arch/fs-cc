/**
 * F-1a (D3): stopSoftphoneIfIdle() signs the browser phone out only when no call leg
 * is live. PhoneService.logout() hangs up a live call, so it must never run then.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../engine/src/services/store';

let fake = null;
vi.mock('../phoneSingleton', () => ({ peekPhoneService: () => fake }));
vi.mock('../ui/SoftphonePanel', () => ({ default: () => null }));

const { stopSoftphoneIfIdle, phoneHasLiveCall } = await import('../index.js');

function service(state) {
  return { store: new Store({ connection: 'connected', registration: 'registered', ...state }), logout: vi.fn(async () => {}), hangup: vi.fn() };
}
const call = (status, extra = {}) => ({ id: 's1', direction: 'inbound', remoteIdentity: 'x', status, muted: false, held: false, ...extra });

beforeEach(() => { fake = null; });

describe('stopSoftphoneIfIdle', () => {
  it('no phone created → none', async () => {
    expect(await stopSoftphoneIfIdle()).toBe('none');
  });

  it('idle phone → logout (unregister)', async () => {
    fake = service({});
    expect(await stopSoftphoneIfIdle()).toBe('stopped');
    expect(fake.logout).toHaveBeenCalledTimes(1);
  });

  it('ended call left in state → stopped', async () => {
    fake = service({ call: call('ended') });
    expect(await stopSoftphoneIfIdle()).toBe('stopped');
  });

  it.each([
    ['ringing', { call: call('ringing-in') }],
    ['connecting', { call: call('connecting') }],
    ['connected', { call: call('active') }],
    ['held', { call: call('active', { held: true }) }],
    ['outbound dialing', { call: call('dialing') }],
    ['consult', { consult: { id: 'c', target: '1002', status: 'active', held: false, completing: false } }],
    ['conference', { conference: { room: '3001', status: 'merging' } }],
  ])('%s → busy, logout and hangup never called', async (_n, state) => {
    fake = service(state);
    expect(await stopSoftphoneIfIdle()).toBe('busy');
    expect(fake.logout).not.toHaveBeenCalled();
    expect(fake.hangup).not.toHaveBeenCalled();
  });

  it('phoneHasLiveCall(null) is false', () => {
    expect(phoneHasLiveCall(null)).toBe(false);
  });
});
