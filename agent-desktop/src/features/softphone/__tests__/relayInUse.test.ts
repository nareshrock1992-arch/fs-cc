// fs-cc 0d: relay close code 4423 — the agent's other, ended desk is still finishing a call on
// the phone. Plain message, account kept, not a password failure, no tight retry loop (one
// slow retry after 30 s), "Reconnect phone" retries now. Fake SIP client, fake timers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../engine/src/audio/devices', () => ({
  audioConstraints: () => ({ audio: true }), describeMediaError: String, isSinkSupported: () => false,
  listAudioDevices: async () => ({ inputs: [], outputs: [] }), onDeviceChange: () => undefined,
  requestMicrophonePermission: async () => undefined,
}));
vi.mock('../engine/src/audio/remote-audio', () => ({ RemoteAudio: class { attach() {} detach() {} } }));
vi.mock('../engine/src/audio/ringtone', () => ({ Ringtone: class { stop() {} startRingback() {} startIncoming() {} } }));

type Events = { onConnected(): void; onDisconnected(e?: Error): void; onRegistered(): void };
const clients: FakeClient[] = [];
class FakeClient {
  events: Events;
  reconnects: (string | undefined)[] = [];
  connected = true;
  stop = vi.fn(async () => undefined);
  constructor(_c: unknown, _creds: unknown, events: Events) { this.events = events; clients.push(this); }
  async start() { this.events.onConnected(); }
  async reconnect(url?: string) { this.reconnects.push(url); }
  isConnected() { return this.connected; }
  async register() { this.events.onRegistered(); }
}
vi.mock('../engine/src/sip/sip-client', () => ({ SipClient: FakeClient }));
vi.mock('../engine/src/sip/call-session', () => ({
  applyHoldMedia: () => undefined, applyMute: () => undefined, remoteStreamOf: () => undefined,
  sendDtmf: async () => undefined, sendHoldReInvite: async () => undefined, switchMicrophone: async () => undefined,
}));

const { PhoneService, RELAY_IN_USE_MESSAGE } = await import('../engine/src/services/phone-service');

const BASE = { extension: '1000', domain: 'pbx.example', password: 'test-only', wssUrl: 'wss://cc.example/api/sip-relay?ticket=FIRST' };
const IN_USE = new Error('WebSocket closed wss://cc.example/api/sip-relay?ticket=X (code: 4423)');

async function signedIn() {
  const provider = vi.fn(async () => 'wss://cc.example/api/sip-relay?ticket=NEW');
  const svc = new PhoneService({ registerExpires: 300, iceGatheringTimeoutMs: 1000, iceServers: [] } as never);
  await svc.login({ ...BASE, ticketProvider: provider });
  const client = clients[clients.length - 1];
  client.connected = false;
  return { svc, client, provider };
}

beforeEach(() => { clients.length = 0; vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('relay 4423 — phone in use on an ended desk', () => {
  it('plain message, account kept, not a credential failure, no fast retries', async () => {
    const { svc, client, provider } = await signedIn();
    client.events.onDisconnected(IN_USE);
    const st = svc.store.get();
    expect(st.error).toBe(RELAY_IN_USE_MESSAGE);
    expect(st.error).toBe('Your phone is in use on another desk that is finishing a call. Try Reconnect phone when that call has ended.');
    expect(st.relayInUse).toBe(true);
    expect(st.account).toBeDefined();          // not signed out, no password asked again
    expect(st.registration).not.toBe('failed'); // not "wrong password"
    expect(client.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(provider).not.toHaveBeenCalled();   // no tight loop
  });

  it('one slow retry after 30 s; refused again → waits another 30 s', async () => {
    const { client, provider } = await signedIn();
    client.events.onDisconnected(IN_USE);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(client.reconnects).toHaveLength(1);
    client.events.onDisconnected(IN_USE);       // still in use
    await vi.advanceTimersByTimeAsync(29_000);
    expect(provider).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(provider).toHaveBeenCalledTimes(2);
  });

  it('Reconnect phone retries now; a later success clears the notice', async () => {
    const { svc, client, provider } = await signedIn();
    client.events.onDisconnected(IN_USE);
    svc.reconnectNow();
    await vi.advanceTimersByTimeAsync(10);
    expect(provider).toHaveBeenCalledTimes(1);
    // connected: the message stays until REGISTER succeeds
    client.connected = true;
    client.events.onConnected();
    await vi.advanceTimersByTimeAsync(10);
    expect(svc.store.get().relayInUse).toBeUndefined();
    expect(svc.store.get().error).toBeUndefined();
    expect(svc.store.get().registration).toBe('registered');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(provider).toHaveBeenCalledTimes(1);  // the slow-retry timer was cleared
  });

  it('sign out of the phone stops the slow retry', async () => {
    const { svc, client, provider } = await signedIn();
    client.events.onDisconnected(IN_USE);
    await svc.logout();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(provider).not.toHaveBeenCalled();
    expect(svc.store.get().relayInUse).toBeUndefined();
  });

});
