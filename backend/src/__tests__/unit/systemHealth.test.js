/**
 * OPS-10 — System health: parsers, every check's green / amber / red path, the time
 * limit (FreeSWITCH that never answers → red row, page still answers), the cache,
 * admin-only access, the internal-key route, and that no secret leaves the module.
 *
 * Run: cd backend && npx vitest run src/__tests__/unit/systemHealth.test.js
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  parseFsStatus, parseGateways, gatewayOk, parseMeminfo, parseNetDev, cpuPercent, certInfo,
  duration, hostPort, runChecks, makeGetSystemHealth, withTimeout, _resetCache, ttsPendingRow,
} from '../../../services/systemHealthService.js';

const FS_STATUS = `UP 0 years, 6 days, 2 hours, 3 minutes, 4 seconds, 5 milliseconds, 6 microseconds
FreeSWITCH (Version 1.10.12 -release 64bit) is ready
1432 session(s) since startup
14 session(s) - peak 31, last 5min 20
0 session(s) per Sec out of max 30, peak 4, last 5min 1
1000 session(s) max
min idle cpu 0.00/97.33
Current Stack Size/Max 240K/8192K`;

const GW_XML = `<?xml version="1.0"?><gateways>
<gateway><name>airtel</name><profile>external</profile><state>REGED</state><status>UP</status></gateway>
<gateway><name>backup</name><profile>external</profile><state>NOREG</state><status>UP</status></gateway>
</gateways>`;

// A real self-signed certificate is created per run (no fixtures with keys in the repo).
import { generateKeyPairSync, createSign } from 'node:crypto';

const SECRET_ESL = 'S3cret-esl-pw-123';
const SECRET_JWT = 'jwt-secret-abcdefghijklmnopqrstuvwxyz';
const baseConfig = () => ({
  esl: { password: SECRET_ESL },
  jwt: { secret: SECRET_JWT },
  fs: { confPath: '/etc/freeswitch' },
  piper: { url: 'http://piper:5000' },
  telephony: { mode: 'WEBRTC' },
});

function deps(over = {}) {
  return {
    config: baseConfig(),
    query: vi.fn(async (sql) => {
      if (/schema_migrations/.test(sql)) return { rows: [{ n: 43, size: 52428800 }] };
      if (/FROM agents/.test(sql)) return { rows: [
        { agent_id: 'a1', name: 'Ravi K', active: true }, { agent_id: 'a2', name: 'Mia', active: true }, { agent_id: 'a3', name: 'Off', active: true },
      ] };
      return { rows: [{ '?column?': 1 }] };
    }),
    eslApi: vi.fn(async (cmd) => (cmd === 'status' ? FS_STATUS : cmd.startsWith('sofia xmlstatus gateway') ? GW_XML : '')),
    isConnected: () => true,
    checkQueueDrift: vi.fn(async () => ({ checked: 4, eslConnected: true, drift: [] })),
    getPhonePresence: () => ({}),
    phoneStatusOf: (a) => ({ a1: 'online', a2: 'online', a3: 'none' }[a.agent_id]),
    fetchUrl: vi.fn(async () => ({ ok: true, status: 200 })),
    readFile: vi.fn(async () => { throw new Error('ENOENT'); }),
    env: {},
    ...over,
  };
}
const byId = (r, id) => r.checks.find((c) => c.id === id);

describe('parsers', () => {
  it('reads FreeSWITCH status', () => {
    const s = parseFsStatus(FS_STATUS);
    expect(s).toMatchObject({ version: '1.10.12', ready: true, calls: 14, peak: 31, maxCalls: 1000, callsPerSec: 0, idleCpu: 97.33 });
    expect(s.uptimeSec).toBe(((6 * 24 + 2) * 60 + 3) * 60 + 4);
    expect(parseFsStatus('-ERR no reply')).toBeNull();
  });
  it('reads gateways; NOREG + UP counts as ready, FAIL_WAIT does not', () => {
    const g = parseGateways(GW_XML);
    expect(g).toEqual([{ name: 'airtel', state: 'REGED', status: 'UP' }, { name: 'backup', state: 'NOREG', status: 'UP' }]);
    expect(g.every(gatewayOk)).toBe(true);
    expect(gatewayOk({ state: 'FAIL_WAIT', status: 'DOWN' })).toBe(false);
    expect(gatewayOk({ state: 'NOREG', status: 'DOWN' })).toBe(false);
    expect(gatewayOk({ state: 'REGED', status: 'DOWN' })).toBe(false);
  });
  it('reads meminfo and net/dev, skipping lo and docker bridges', () => {
    expect(parseMeminfo('MemTotal:       16000000 kB\nMemFree: 1 kB\nMemAvailable:    6000000 kB\n')).toEqual({ total: 16000000 * 1024, available: 6000000 * 1024 });
    expect(parseMeminfo('nothing')).toBeNull();
    const dev = `Inter-|   Receive |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 999 1 0 0 0 0 0 0 999 1 0 0 0 0 0 0
  eth0: 1000 10 0 0 0 0 0 0 2000 20 0 0 0 0 0 0
docker0: 5 1 0 0 0 0 0 0 5 1 0 0 0 0 0 0
vethab: 7 1 0 0 0 0 0 0 7 1 0 0 0 0 0 0`;
    expect(parseNetDev(dev)).toEqual({ rx: 1000, tx: 2000 });
  });
  it('computes CPU % from two samples', () => {
    expect(cpuPercent({ idle: 100, total: 200 }, { idle: 175, total: 300 })).toBe(25);
    expect(cpuPercent({ idle: 1, total: 1 }, { idle: 1, total: 1 })).toBeNull();
  });
  it('words durations and hides URL paths', () => {
    expect(duration(6 * 86400 + 7200)).toBe('6 days, 2 hours');
    expect(duration(61)).toBe('1 minute');
    expect(hostPort('http://user:pw@piper:5000/x?k=1')).toBe('piper:5000');
  });
});

describe('runChecks — all green', () => {
  beforeEach(() => _resetCache());
  it('gives the expected rows, all OK except the not-configured ones', async () => {
    const r = await runChecks(deps({ env: { ENRS_HEALTH_URL: 'http://enrs-backend:4100/health/ready' } }));
    expect(byId(r, 'fs-running')).toMatchObject({ status: 'ok' });
    expect(byId(r, 'fs-running').text).toContain('FreeSWITCH 1.10.12, up 6 days, 2 hours. 14 calls now.');
    expect(byId(r, 'fs-gateways')).toMatchObject({ status: 'ok', badge: '2 of 2' });
    expect(byId(r, 'agent-phones')).toMatchObject({ status: 'ok', badge: '2 signed in · 2 phones ready' });
    expect(byId(r, 'svc-enrs').status).toBe('ok');
    expect(byId(r, 'svc-voice').status).toBe('ok');
    expect(byId(r, 'db').text).toContain('43 database updates applied');
    expect(byId(r, 'queues-sync')).toMatchObject({ status: 'ok', text: 'All 4 queues match.' });
    expect(byId(r, 'defaults').status).toBe('ok');
    expect(r.freeswitch).toMatchObject({ connected: true, calls: 14, maxCalls: 1000 });
    expect(r.server).toBeTruthy();
    expect(r.server.disks[0]).toMatchObject({ label: 'System', path: '/' });
    expect(r.summary.bad).toBe(0);
  });
  it('never returns a password, key or full URL', async () => {
    const r = await runChecks(deps({ env: { ENRS_HEALTH_URL: 'http://enrs-backend:4100/health/ready', FSCC_INTERNAL_API_KEY: 'internal-key-xyz' } }));
    const text = JSON.stringify(r);
    for (const s of [SECRET_ESL, SECRET_JWT, 'internal-key-xyz', 'http://piper:5000', 'health/ready']) expect(text).not.toContain(s);
  });
});

describe('runChecks — problems', () => {
  it('FreeSWITCH not connected → red row, dependent rows "not checked", page still answers', async () => {
    const r = await runChecks(deps({ isConnected: () => false, checkQueueDrift: async () => ({ checked: 4, eslConnected: false, drift: [] }) }));
    expect(byId(r, 'fs-running').status).toBe('bad');
    expect(byId(r, 'fs-running').fix).toMatch(/FreeSWITCH is running/);
    expect(byId(r, 'fs-gateways').status).toBe('off');
    expect(byId(r, 'queues-sync').status).toBe('off');
  });
  it('FreeSWITCH that never answers → red row within the time limit', async () => {
    vi.useFakeTimers();
    const p = runChecks(deps({ eslApi: () => new Promise(() => {}), readFile: async () => { throw new Error('x'); } }));
    await vi.advanceTimersByTimeAsync(3_600); // all checks run in parallel: one 3 s limit, not one per check
    const r = await p;
    vi.useRealTimers();
    expect(byId(r, 'fs-running')).toMatchObject({ status: 'bad' });
    expect(byId(r, 'fs-running').text).toMatch(/did not answer within 3 s/);
  });
  it('one trunk down → amber; all down → red', async () => {
    const one = GW_XML.replace('<state>REGED</state>', '<state>FAIL_WAIT</state>');
    let r = await runChecks(deps({ eslApi: async (c) => (c === 'status' ? FS_STATUS : one) }));
    expect(byId(r, 'fs-gateways')).toMatchObject({ status: 'warn', badge: '1 of 2' });
    expect(byId(r, 'fs-gateways').text).toContain('"airtel" (FAIL_WAIT)');
    const all = one.replace('<state>NOREG</state><status>UP</status>', '<state>NOREG</state><status>DOWN</status>');
    r = await runChecks(deps({ eslApi: async (c) => (c === 'status' ? FS_STATUS : all) }));
    expect(byId(r, 'fs-gateways').status).toBe('bad');
  });
  it('signed-in agent whose browser phone is offline → amber with the name', async () => {
    const r = await runChecks(deps({ phoneStatusOf: (a) => ({ a1: 'offline', a2: 'online', a3: 'none' }[a.agent_id]) }));
    expect(byId(r, 'agent-phones')).toMatchObject({ status: 'warn', badge: '2 signed in · 1 phone ready' });
    expect(byId(r, 'agent-phones').text).toMatch(/^Ravi K: signed in/);
  });
  it('desk-phone customers: browser phone rows are "not used"', async () => {
    const config = { ...baseConfig(), telephony: { mode: 'EXTERNAL_PBX' } };
    const r = await runChecks(deps({ config }));
    expect(byId(r, 'agent-phones').status).toBe('off');
    expect(byId(r, 'wss-cert').status).toBe('off');
  });
  it('certificate: missing → amber, 10 days → amber, expired → red, 300 days → green', async () => {
    let r = await runChecks(deps());
    expect(byId(r, 'wss-cert').status).toBe('warn');
    const mk = (days) => selfSigned(days);
    for (const [days, status] of [[10, 'warn'], [-2, 'bad'], [300, 'ok']]) {
      const pem = `-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n${mk(days)}`;
      r = await runChecks(deps({ readFile: async () => pem }));
      expect(byId(r, 'wss-cert').status, `days ${days}`).toBe(status);
      expect(JSON.stringify(r)).not.toContain('PRIVATE KEY');
    }
  });
  it('queue drift → amber naming the queue', async () => {
    const r = await runChecks(deps({ checkQueueDrift: async () => ({ checked: 4, eslConnected: true, drift: [{ queue: 'sales', field: 'strategy', db: 'a', fs: 'b' }] }) }));
    expect(byId(r, 'queues-sync')).toMatchObject({ status: 'warn' });
    expect(byId(r, 'queues-sync').text).toContain('sales');
  });
  it('factory ESL password → red, without showing it', async () => {
    const config = { ...baseConfig(), esl: { password: 'ClueCon' } };
    const r = await runChecks(deps({ config }));
    expect(byId(r, 'defaults').status).toBe('bad');
    expect(JSON.stringify(r)).not.toContain('ClueCon');
  });
  it('database down → red rows, no exception', async () => {
    const r = await runChecks(deps({ query: async () => { throw new Error('connect ECONNREFUSED'); } }));
    expect(byId(r, 'svc-cc').status).toBe('bad');
    expect(byId(r, 'db').status).toBe('bad');
    // driver error text (hosts, users, SQL) stays in the server log
    expect(JSON.stringify(r)).not.toContain('ECONNREFUSED');
    expect(byId(r, 'db').text).toMatch(/details in the server log/);
  });
  it('voice service error → amber; not configured → off', async () => {
    let r = await runChecks(deps({ fetchUrl: async () => ({ ok: false, status: 502 }) }));
    expect(byId(r, 'svc-voice').status).toBe('warn');
    r = await runChecks(deps({ config: { ...baseConfig(), piper: { url: null } } }));
    expect(byId(r, 'svc-voice').status).toBe('off');
  });
  it('spoken messages still being made → amber row with the count and next try; none pending → no row', async () => {
    const next = new Date(Date.now() + 120000).toISOString();
    let r = await runChecks(deps({ getTtsStatus: () => ({ enabled: true, pending: 9, next_retry_at: next }) }));
    const row = byId(r, 'tts-pending');
    expect(row).toMatchObject({ status: 'warn', group: 'services', badge: '9 waiting' });
    expect(row.text).toBe('9 spoken messages are still being made (voice service is slow). Next try in 2 minutes.');
    r = await runChecks(deps({ getTtsStatus: () => ({ enabled: true, pending: 0, next_retry_at: null }) }));
    expect(byId(r, 'tts-pending')).toBeUndefined();
    r = await runChecks(deps({ config: { ...baseConfig(), piper: { url: null } }, getTtsStatus: () => ({ enabled: true, pending: 3 }) }));
    expect(byId(r, 'tts-pending')).toBeUndefined();
    expect(ttsPendingRow({ enabled: true, pending: 1, next_retry_at: null }).text).toBe('1 spoken message is still being made (voice service is slow). It tries again by itself.');
    expect(ttsPendingRow({ enabled: false, pending: 4 })).toBeNull();
  });
});

describe('cache and time limit', () => {
  it('reuses one run within 5 s; "fresh" re-runs after 1 s', async () => {
    _resetCache();
    let t = 0; const d = deps(); const get = makeGetSystemHealth(d, () => t);
    await get(); await get(); expect(d.eslApi.mock.calls.filter((c) => c[0] === 'status')).toHaveLength(1);
    t = 500; await get({ fresh: true }); expect(d.eslApi.mock.calls.filter((c) => c[0] === 'status')).toHaveLength(1);
    t = 1500; await get({ fresh: true }); expect(d.eslApi.mock.calls.filter((c) => c[0] === 'status')).toHaveLength(2);
    t = 7000; await get(); expect(d.eslApi.mock.calls.filter((c) => c[0] === 'status')).toHaveLength(3);
  });
  it('withTimeout rejects with a plain message', async () => {
    await expect(withTimeout(new Promise(() => {}), 10, 'X')).rejects.toThrow('X did not answer within 0.01 s');
  });
});

describe('routes', () => {
  it('admin only: supervisor → 403, admin → passes', async () => {
    const { adminOnly } = await import('../../../routes/systemHealth.js');
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() }; const next = vi.fn();
    adminOnly({ user: { role: 'supervisor' } }, res, next);
    expect(res.status).toHaveBeenCalledWith(403); expect(next).not.toHaveBeenCalled();
    adminOnly({ user: { role: 'admin' } }, res, next);
    expect(next).toHaveBeenCalled();
  });
  it('internal router has GET /system-health behind the internal key', async () => {
    const { default: internal } = await import('../../../routes/internal.js');
    const layer = internal.stack.find((l) => l.route?.path === '/system-health');
    expect(layer?.route.methods.get).toBe(true);
    expect(internal.stack[0].name).toBe('requireInternalKey');
  });
});

// ── helper: a self-signed certificate valid for `days` (negative = already expired)
function selfSigned(days) {
  // Minimal X.509 v1 DER builder (enough for X509Certificate to parse validTo).
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const len = (n) => (n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 255]));
  const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
  const seq = (...p) => tlv(0x30, Buffer.concat(p));
  const oid = (hex) => tlv(0x06, Buffer.from(hex, 'hex'));
  const utc = (d) => tlv(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'));
  const name = seq(tlv(0x31, seq(oid('550403'), tlv(0x0c, Buffer.from('test')))));
  const sigAlg = seq(oid('2a8648ce3d040302')); // ecdsa-with-SHA256
  const now = Date.now();
  const tbs = seq(tlv(0x02, Buffer.from([1])), sigAlg, name,
    seq(utc(new Date(now - 400 * 86400000)), utc(new Date(now + days * 86400000 + 3600000))), name, spki);
  const s = createSign('SHA256'); s.update(tbs); const sig = s.sign(privateKey);
  const der = seq(tbs, sigAlg, tlv(0x03, Buffer.concat([Buffer.from([0]), sig])));
  return `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
}
