// ─────────────────────────────────────────────────────────────────────────────
// OPS-10 — System health (admin page in fs-cc and, through the internal API, in
// fs-enrs). READ-ONLY: it reads OS counters, sends only read-only FreeSWITCH API
// commands (status, sofia xmlstatus gateway, callcenter_config queue list) and
// SELECTs. Nothing here originates calls or changes configuration.
//
// Every check runs under its own time limit (CHECK_TIMEOUT_MS), so the page still
// answers when FreeSWITCH or the database is down: that check turns red instead
// of the request failing. Results are cached for CACHE_MS so many open pages
// cost one round of checks.
//
// No secrets leave this module: passwords and keys are only compared, never
// returned; URLs are reduced to "host:port".
// ─────────────────────────────────────────────────────────────────────────────
import os from 'node:os';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { X509Certificate } from 'node:crypto';
import { createRequire } from 'node:module';
import { REC_SUBDIR, recordingStorageFor, storageNameOf, PLANNED_STORAGES } from './recordingStorage.js';

export const CHECK_TIMEOUT_MS = 3000;
export const CACHE_MS = 5000;
const CPU_SAMPLE_MS = 500;
const require = createRequire(import.meta.url);
const APP_VERSION = (() => { try { return require('../package.json').version; } catch { return null; } })();

// ── small helpers ────────────────────────────────────────────────────────────
export function withTimeout(promise, ms = CHECK_TIMEOUT_MS, label = 'check') {
  let t;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(t)),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label} did not answer within ${ms / 1000} s`)), ms); }),
  ]);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GB = 1024 ** 3;
export const gb = (b) => Math.round((b / GB) * 10) / 10;
export function hostPort(url) {
  try { const u = new URL(url); return u.port ? `${u.hostname}:${u.port}` : u.hostname; } catch { return null; }
}
export function sizeText(b) { return b >= GB ? `${gb(b)} GB` : `${Math.max(1, Math.round(b / 1024 ** 2))} MB`; }
export function plural(n, one, many = `${one}s`) { return `${n} ${n === 1 ? one : many}`; }
export function duration(sec) {
  sec = Math.max(0, Math.floor(sec));
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d) return `${plural(d, 'day')}${h ? `, ${plural(h, 'hour')}` : ''}`;
  if (h) return `${plural(h, 'hour')}${m ? `, ${plural(m, 'minute')}` : ''}`;
  return plural(m, 'minute');
}

// ── server counters (pure parts are exported for tests) ──────────────────────
export function cpuTotals(cpus) {
  let idle = 0, total = 0;
  for (const c of cpus) { const t = c.times; idle += t.idle; total += t.user + t.nice + t.sys + t.idle + t.irq; }
  return { idle, total };
}
export function cpuPercent(a, b) {
  const dt = b.total - a.total;
  if (dt <= 0) return null;
  return Math.min(100, Math.max(0, Math.round((1 - (b.idle - a.idle) / dt) * 100)));
}
/** /proc/meminfo → { total, available } in bytes, or null. */
export function parseMeminfo(text) {
  const kb = (k) => { const m = new RegExp(`^${k}:\\s+(\\d+)\\s+kB`, 'm').exec(text); return m ? Number(m[1]) * 1024 : null; };
  const total = kb('MemTotal'), available = kb('MemAvailable');
  return total && available != null ? { total, available } : null;
}
/** /proc/net/dev → summed { rx, tx } bytes of all interfaces except lo / docker bridges / veth. */
export function parseNetDev(text) {
  let rx = 0, tx = 0, n = 0;
  for (const line of text.split('\n').slice(2)) {
    const m = /^\s*([^:]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    const name = m[1].trim();
    if (name === 'lo' || /^(veth|docker|br-)/.test(name)) continue;
    const f = m[2].trim().split(/\s+/).map(Number);
    if (f.length < 9) continue;
    rx += f[0]; tx += f[8]; n += 1;
  }
  return n ? { rx, tx } : null;
}

async function readText(p) { try { return await fsp.readFile(p, 'utf8'); } catch { return null; } }

export async function collectServer({ diskPaths = [] } = {}) {
  const c1 = cpuTotals(os.cpus()); const n1 = parseNetDev((await readText('/proc/net/dev')) || '');
  const t1 = Date.now();
  await sleep(CPU_SAMPLE_MS);
  const c2 = cpuTotals(os.cpus()); const n2 = parseNetDev((await readText('/proc/net/dev')) || '');
  const secs = (Date.now() - t1) / 1000;
  const mem = parseMeminfo((await readText('/proc/meminfo')) || '') || { total: os.totalmem(), available: os.freemem() };
  const disks = [];
  const seen = new Set();
  for (const { label, dir } of [{ label: 'System', dir: '/' }, ...diskPaths]) {
    if (!dir) continue;
    try {
      const st = await fsp.stat(dir);
      const key = String(st.dev);
      const s = await fsp.statfs(dir);
      const total = s.blocks * s.bsize, free = s.bavail * s.bsize;
      if (seen.has(key)) { disks.push({ label, path: dir, sameAs: disks.find((d) => d.dev === key)?.label, total, free, dev: key }); continue; }
      seen.add(key);
      disks.push({ label, path: dir, total, free, dev: key });
    } catch { disks.push({ label, path: dir, missing: true }); }
  }
  return {
    hostname: os.hostname(),
    uptimeSec: Math.round(os.uptime()),
    cores: os.cpus().length,
    cpuPercent: cpuPercent(c1, c2),
    load: os.loadavg().map((x) => Math.round(x * 100) / 100),
    memory: { total: mem.total, used: mem.total - mem.available },
    disks: disks.map(({ dev, ...d }) => d),
    network: n1 && n2 && secs > 0
      ? { inMbps: Math.round(((n2.rx - n1.rx) * 8) / secs / 1e5) / 10, outMbps: Math.round(((n2.tx - n1.tx) * 8) / secs / 1e5) / 10 }
      : null,
  };
}

// ── FreeSWITCH (pure parsers) ────────────────────────────────────────────────
/** Output of the ESL `status` command → numbers, or null for an unrecognised text. */
export function parseFsStatus(text) {
  if (!text || !/^UP /m.test(text)) return null;
  const num = (re) => { const m = re.exec(text); return m ? Number(m[1]) : null; };
  const up = /^UP (\d+) years?, (\d+) days?, (\d+) hours?, (\d+) minutes?, (\d+) seconds?/m.exec(text);
  const uptimeSec = up ? (((Number(up[1]) * 365 + Number(up[2])) * 24 + Number(up[3])) * 60 + Number(up[4])) * 60 + Number(up[5]) : null;
  const ver = /Version ([0-9][0-9.]*)/.exec(text);
  const idle = /min idle cpu [\d.]+\/([\d.]+)/.exec(text);
  return {
    uptimeSec,
    version: ver ? ver[1] : null,
    ready: /is ready/.test(text),
    calls: num(/^(\d+) session\(s\) - peak/m),
    peak: num(/session\(s\) - peak (\d+)/),
    maxCalls: num(/^(\d+) session\(s\) max/m),
    callsPerSec: num(/^(\d+) session\(s\) per Sec/m),
    idleCpu: idle ? Number(idle[1]) : null,
  };
}
/** `sofia xmlstatus gateway` → [{ name, state, status }]. */
export function parseGateways(xml) {
  const out = [];
  for (const m of String(xml || '').matchAll(/<gateway>([\s\S]*?)<\/gateway>/g)) {
    const tag = (t) => { const x = new RegExp(`<${t}>([^<]*)</${t}>`).exec(m[1]); return x ? x[1].trim() : ''; };
    out.push({ name: tag('name'), state: tag('state'), status: tag('status') });
  }
  return out;
}
/** A gateway is fine when registered (REGED) or when it never registers (NOREG) and is UP. */
export function gatewayOk(g) {
  if (g.state === 'REGED') return !g.status || g.status === 'UP'; // registered but the OPTIONS ping fails = not ready
  if (g.state === 'NOREG') return !g.status || g.status === 'UP';
  return false;
}
/** First certificate in a PEM bundle → { daysLeft, notAfter, subject } or null. Never touches the key. */
export function certInfo(pem, now = Date.now()) {
  const m = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(String(pem || ''));
  if (!m) return null;
  const c = new X509Certificate(m[0]);
  const notAfter = new Date(c.validTo);
  return { notAfter: notAfter.toISOString().slice(0, 10), daysLeft: Math.floor((notAfter.getTime() - now) / 86400000), subject: (c.subject || '').replace(/\n/g, ', ') };
}

// ── the checks ───────────────────────────────────────────────────────────────
const ok   = (id, group, title, text, extra = {}) => ({ id, group, title, status: 'ok', text, ...extra });
const warn = (id, group, title, text, fix, extra = {}) => ({ id, group, title, status: 'warn', text, fix, ...extra });
const bad  = (id, group, title, text, fix, extra = {}) => ({ id, group, title, status: 'bad', text, fix, ...extra });
const off  = (id, group, title, text, extra = {}) => ({ id, group, title, status: 'off', text, ...extra });

/**
 * Runs every check. All dependencies are injected so the whole thing is unit-tested
 * without FreeSWITCH, a database or a network.
 * @returns {Promise<{ checkedAt, server, freeswitch, checks, summary }>}
 */
export async function runChecks(deps) {
  const { config, query, eslApi, isConnected, checkQueueDrift, phoneStatusOf, getPhonePresence, fetchUrl, readFile = fsp.readFile, env = process.env, fsImpl = fsp, getTtsStatus = null } = deps;
  const checks = [];
  // Checks run in parallel (each under its own time limit); rows keep their order.
  const pending = [];
  const guard = (id, group, title, fn) => {
    pending.push(withTimeout(Promise.resolve().then(fn), CHECK_TIMEOUT_MS, title)
      .catch((e) => {
        // Only our own time-limit text reaches the page: driver / ESL errors can name
        // hosts, users or SQL, so they go to the server log instead.
        const timedOut = /did not answer within/.test(e?.message || '');
        if (!timedOut) console.warn(`[system-health] ${id}: ${e?.message || e}`);
        return bad(id, group, title, timedOut ? `Could not check: ${e.message}.` : 'Could not check: it answered with an error (details in the server log).',
          'Press "Check again". If it stays red, download the report for support.');
      }));
  };
  const esl = (cmd) => withTimeout(eslApi(cmd), CHECK_TIMEOUT_MS, 'FreeSWITCH');

  // Server counters run in parallel with the checks below.
  const serverP = withTimeout(collectServer({
    diskPaths: [
      { label: 'Recordings', dir: env.FS_RECORDING_DIR || null },
      { label: 'Logs', dir: env.FS_LOG_DIR || null },
      { label: 'FreeSWITCH settings', dir: config.fs?.confPath || null },
    ],
  }), CHECK_TIMEOUT_MS, 'Server counters').catch(() => null);

  // FreeSWITCH
  let freeswitch = { connected: !!isConnected() };
  guard('fs-running', 'calls', 'Phone system (FreeSWITCH)', async () => {
    if (!isConnected()) {
      return bad('fs-running', 'calls', 'Phone system (FreeSWITCH)', 'Not connected. Calls cannot be routed or controlled.',
        'Check that FreeSWITCH is running on the server, and that the control (ESL) address, port and password in the settings are right.');
    }
    const st = parseFsStatus(await esl('status'));
    if (!st) return warn('fs-running', 'calls', 'Phone system (FreeSWITCH)', 'Connected, but its status could not be read.', 'Download the report for support.');
    freeswitch = { connected: true, ...st };
    const t = 'Phone system (FreeSWITCH)';
    const where = `FreeSWITCH ${st.version || ''}, up ${duration(st.uptimeSec || 0)}. ${plural(st.calls ?? 0, 'call')} now.`.replace('  ', ' ');
    if (!st.ready) return warn('fs-running', 'calls', t, `${where} It does not report "ready".`, 'Wait a minute after a FreeSWITCH restart, then check again.');
    if (st.maxCalls && st.calls != null && st.calls >= st.maxCalls * 0.8) {
      return warn('fs-running', 'calls', t, `${where} That is close to its limit of ${st.maxCalls}.`, 'Raise max-sessions in switch.conf.xml, or plan more capacity.');
    }
    return ok('fs-running', 'calls', t, where);
  });

  guard('fs-gateways', 'calls', 'Outside lines (trunks)', async () => {
    if (!isConnected()) return off('fs-gateways', 'calls', 'Outside lines (trunks)', 'Not checked: the phone system is not connected.');
    const gws = parseGateways(await esl('sofia xmlstatus gateway'));
    if (!gws.length) return off('fs-gateways', 'calls', 'Outside lines (trunks)', 'No outside lines are set up in FreeSWITCH.');
    const down = gws.filter((g) => !gatewayOk(g));
    const counts = { badge: `${gws.length - down.length} of ${gws.length}` };
    if (!down.length) return ok('fs-gateways', 'calls', 'Outside lines (trunks)', `${gws.map((g) => `"${g.name}"`).join(', ')} ready for calls.`, counts);
    const list = down.map((g) => `"${g.name}" (${g.state}${g.status && g.status !== 'UP' ? `, ${g.status}` : ''})`).join(', ');
    const fn = down.length === gws.length ? bad : warn;
    return fn('fs-gateways', 'calls', 'Outside lines (trunks)', `Not ready: ${list}. ${down.length === gws.length ? 'No outside calls are possible.' : 'Calls use the remaining lines.'}`,
      'Check the line\'s user name and password with your provider, and that the server can reach the provider.', counts);
  });

  guard('agent-phones', 'calls', 'Agent browser phones', async () => {
    const mode = config.telephony?.mode;
    if (mode === 'EXTERNAL_PBX') return off('agent-phones', 'calls', 'Agent browser phones', 'Not used: agents use desk phones or another phone system.');
    if (!getPhonePresence()) return off('agent-phones', 'calls', 'Agent browser phones', 'Not checked: the browser-phone connection service is not running.');
    const { rows } = await query(`SELECT agent_id, full_name AS name, agent_type, webrtc_enabled, active, contact FROM agents WHERE active = true`);
    const st = rows.map((a) => ({ a, s: phoneStatusOf(a, mode) })).filter((x) => x.s && x.s !== 'none');
    const offline = st.filter((x) => x.s === 'offline');
    const ready = st.length - offline.length;
    const counts = { badge: `${st.length} signed in · ${plural(ready, 'phone')} ready` };
    if (!st.length) return ok('agent-phones', 'calls', 'Agent browser phones', 'No agent with a browser phone is signed in right now.', counts);
    if (!offline.length) return ok('agent-phones', 'calls', 'Agent browser phones', `All ${plural(st.length, 'signed-in agent')} can take calls.`, counts);
    const names = offline.slice(0, 5).map((x) => x.a.name || x.a.agent_id).join(', ') + (offline.length > 5 ? ` and ${offline.length - 5} more` : '');
    return warn('agent-phones', 'calls', 'Agent browser phones', `${names}: signed in, but the browser phone is not connected, so calls cannot ring.`,
      'Ask them to refresh the agent desktop. If it stays offline, check their network.', counts);
  });

  guard('wss-cert', 'calls', 'Browser phone certificate', async () => {
    if (config.telephony?.mode === 'EXTERNAL_PBX') return off('wss-cert', 'calls', 'Browser phone certificate', 'Not used: no browser phones.');
    const dir = config.fs?.confPath;
    if (!dir) return off('wss-cert', 'calls', 'Browser phone certificate', 'Not checked: the FreeSWITCH settings folder is not configured.');
    let pem;
    try { pem = await readFile(path.join(dir, 'tls', 'wss.pem'), 'utf8'); }
    catch { return warn('wss-cert', 'calls', 'Browser phone certificate', 'The certificate file (tls/wss.pem) was not found or cannot be read.', 'Install the certificate as described in the install guide.'); }
    const c = certInfo(pem);
    if (!c) return warn('wss-cert', 'calls', 'Browser phone certificate', 'tls/wss.pem holds no certificate.', 'Install the certificate as described in the install guide.');
    if (c.daysLeft < 0) return bad('wss-cert', 'calls', 'Browser phone certificate', `Expired on ${c.notAfter}. Browser phones cannot connect.`, 'Install a new certificate now, then restart FreeSWITCH outside busy hours.');
    if (c.daysLeft < 30) return warn('wss-cert', 'calls', 'Browser phone certificate', `Valid, but expires in ${plural(c.daysLeft, 'day')} (${c.notAfter}).`, 'Renew it before then, or agents\' browser phones will stop connecting.');
    return ok('wss-cert', 'calls', 'Browser phone certificate', `Valid until ${c.notAfter} (${c.daysLeft} days).`);
  });

  // Services
  guard('svc-cc', 'services', 'Contact center server', async () => {
    const t0 = Date.now(); await query('SELECT 1');
    return ok('svc-cc', 'services', 'Contact center server', `Running for ${duration(process.uptime())}. Database answered in ${Date.now() - t0} ms.`);
  });
  const enrsUrl = (env.ENRS_HEALTH_URL || '').trim();
  guard('svc-enrs', 'services', 'Emergency notification server', async () => {
    if (!enrsUrl) return off('svc-enrs', 'services', 'Emergency notification server', 'Not checked from here (no address set).');
    const t0 = Date.now(); const r = await fetchUrl(enrsUrl);
    return r.ok ? ok('svc-enrs', 'services', 'Emergency notification server', `Running, answered in ${Date.now() - t0} ms.`)
      : bad('svc-enrs', 'services', 'Emergency notification server', r.status ? `Answered with an error (${r.status}).` : 'Did not answer.', 'Check the emergency notification server logs, or restart it.');
  });
  guard('svc-voice', 'services', 'Text-to-speech voice', async () => {
    const u = config.piper?.url;
    if (!u) return off('svc-voice', 'services', 'Text-to-speech voice', 'Not used: typed announcements are off.');
    const r = await fetchUrl(`${u}/health`);
    return r.ok ? ok('svc-voice', 'services', 'Text-to-speech voice', `Running (${hostPort(u)}). Typed queue announcements can be spoken.`)
      : warn('svc-voice', 'services', 'Text-to-speech voice', r.status ? `Answered with an error (${r.status}).` : 'Did not answer.', 'Restart the voice service. Recorded announcements still play.');
  });
  // Typed texts whose wav file is not made yet (shown only while some are missing).
  const tts = config.piper?.url && typeof getTtsStatus === 'function' ? ttsPendingRow(getTtsStatus()) : null;
  if (tts) pending.push(Promise.resolve(tts));

  // Data
  guard('db', 'data', 'Database', async () => {
    const t0 = Date.now();
    const { rows } = await query(`SELECT count(*)::int AS n, pg_database_size(current_database()) AS size FROM schema_migrations`);
    const ms = Date.now() - t0;
    const text = `Answered in ${ms} ms. ${plural(rows[0].n, 'database update')} applied. Size ${sizeText(Number(rows[0].size))}.`;
    return ms > 1000 ? warn('db', 'data', 'Database', text, 'The database is slow. Check server load and disk.') : ok('db', 'data', 'Database', text);
  });

  // Setup checks
  guard('queues-sync', 'setup', 'Queues match the phone system', async () => {
    const r = await checkQueueDrift();
    if (!r.eslConnected) return off('queues-sync', 'setup', 'Queues match the phone system', 'Not checked: the phone system is not connected.');
    if (!r.drift.length) return ok('queues-sync', 'setup', 'Queues match the phone system', `All ${plural(r.checked, 'queue')} match.`);
    const qs = [...new Set(r.drift.map((d) => d.queue))];
    return warn('queues-sync', 'setup', 'Queues match the phone system', `${qs.join(', ')}: settings differ between the admin page and FreeSWITCH.`, 'Open Queues and press "Apply to FreeSWITCH".');
  });
  guard('recording', 'setup', 'Call recording', () => checkRecording({ config, query, env, fsImpl }));
  guard('recording-storage', 'setup', 'Recording storage', () => checkRecordingStorage({ config, env, fsImpl }));
  guard('defaults', 'setup', 'Passwords are not factory defaults', async () => {
    const issues = [];
    if (!config.esl?.password || config.esl.password === 'ClueCon') issues.push('the phone system control (ESL) password is the FreeSWITCH default');
    if (!config.jwt?.secret || /insecure-dev-secret/.test(config.jwt.secret)) issues.push('the sign-in secret is the development default');
    if (!issues.length) return ok('defaults', 'setup', 'Passwords are not factory defaults', 'Control password and sign-in secret are set.');
    return bad('defaults', 'setup', 'Passwords are not factory defaults', `${issues.join('; ')}.`.replace(/^./, (s) => s.toUpperCase()), 'Set new values in the server settings (.env) and restart. See the install guide.');
  });
  checks.push(...await Promise.all(pending));
  checks.push(ok('version', 'setup', 'Version',
    `${env.RELEASE_VERSION ? `Release ${env.RELEASE_VERSION}. ` : ''}Contact center server ${APP_VERSION || '?'}, Node.js ${process.versions.node}.`));

  const server = await serverP;
  if (server) {
    const memPct = Math.round((server.memory.used / server.memory.total) * 100);
    if (server.cpuPercent != null && server.cpuPercent >= 90) checks.push(warn('cpu', 'data', 'Processor', `${server.cpuPercent}% busy.`, 'Find what uses the processor; calls may sound choppy.'));
    if (memPct >= 90) checks.push(warn('memory', 'data', 'Memory', `${memPct}% used.`, 'Restart services outside busy hours, or add memory.'));
    for (const d of server.disks.filter((x) => !x.missing && !x.sameAs && x.total > 0)) {
      const freePct = Math.round((d.free / d.total) * 100);
      const label = `Disk space (${d.label})`;
      if (freePct < 10) checks.push(bad(`disk-${d.label}`, 'data', label, `Only ${freePct}% free (${gb(d.free)} GB).`, 'Free space now: delete old recordings and logs, or enlarge the disk. A full disk stops recordings and the database.'));
      else if (freePct < 20) checks.push(warn(`disk-${d.label}`, 'data', label, `${freePct}% free (${gb(d.free)} GB).`, 'Plan to free space or enlarge the disk.'));
      else checks.push(ok(`disk-${d.label}`, 'data', label, `${freePct}% free (${gb(d.free)} of ${gb(d.total)} GB).`));
    }
  } else {
    checks.push(warn('server', 'data', 'Server counters', 'Could not be read in time.', 'Press "Check again".'));
  }

  const summary = { ok: 0, warn: 0, bad: 0, off: 0 };
  for (const c of checks) summary[c.status] += 1;
  return { checkedAt: new Date().toISOString(), server, freeswitch, checks, summary };
}

/** getTtsStatus() → warning row while typed messages still wait for their sound file, else null. */
export function ttsPendingRow(st, now = Date.now()) {
  const n = Number(st?.pending) || 0;
  if (!st?.enabled || n <= 0) return null;
  let when = 'It tries again by itself.';
  const at = st.next_retry_at ? Date.parse(st.next_retry_at) : NaN;
  if (Number.isFinite(at)) {
    const sec = Math.max(0, Math.round((at - now) / 1000));
    when = `Next try in ${sec < 60 ? plural(sec, 'second') : plural(Math.round(sec / 60), 'minute')}.`;
  }
  return warn('tts-pending', 'services', 'Spoken messages',
    `${n === 1 ? '1 spoken message is' : `${n} spoken messages are`} still being made (voice service is slow). ${when}`,
    'Nothing to do if it goes away within a few minutes; until then those messages are not played (calls go on). If it stays, check that the voice service runs and is not overloaded.',
    { badge: `${n} waiting` });
}

// ── M5 call recording ────────────────────────────────────────────────────────
/**
 * Recording queues whose notice cannot be made/played, and a recordings folder the
 * portal cannot read. A recorded notice file in FreeSWITCH's <sounds_dir>/cc/ is on
 * the phone system and cannot be checked from here.
 */
export async function checkRecording({ config, query, env = process.env, fsImpl = fsp }) {
  const id = 'recording', group = 'setup', t = 'Call recording';
  const { rows } = await query(`SELECT name, recording_notice_text, recording_notice_file FROM queues
                                 WHERE active = true AND recording_enabled = true ORDER BY name`);
  const qs = (rows || []).filter((r) => r && typeof r.name === 'string');
  if (!qs.length) return off(id, group, t, 'No queue records calls.');
  const names = (list) => list.slice(0, 5).map((q) => q.name).join(', ') + (list.length > 5 ? ` and ${list.length - 5} more` : '');
  const recDir = config.recordings?.dir || env.FS_RECORDING_DIR || null;
  const storage = recordingStorageFor({ name: storageNameOf(config.recordings?.storage), baseDir: recDir, fsImpl });
  if (storage.reason === 'not_configured') {
    return bad(id, group, t, `${names(qs)}: calls are recorded, but the recording storage is not set up, so nobody can play them (see "Recording storage").`,
      'Set RECORDING_STORAGE=local (or remove it) in the portal settings and restart the portal.');
  }
  if (!recDir) {
    return bad(id, group, t, `${names(qs)}: calls are recorded, but the portal does not know the recordings folder, so nobody can play them.`,
      'Set FS_RECORDING_DIR to FreeSWITCH\'s recordings folder (as the portal server sees it) and restart the portal.');
  }
  const ccDir = path.join(recDir, REC_SUBDIR);      // shown in the text only; files are read by the storage
  const readable = await storage.isReadable();
  const problems = [];
  if (!readable) problems.push(`the recordings folder ${ccDir} cannot be read by the portal (it appears after the first recorded call)`);
  const silent = qs.filter((q) => !q.recording_notice_text && !q.recording_notice_file);
  if (silent.length) {
    problems.push(`${silent.length === 1 ? 'Queue' : 'Queues'} ${names(silent)} record${silent.length === 1 ? 's' : ''} calls but callers are not told (no recording notice)`);
  }
  const hoursDir = config.hours?.dir || null;
  const bad1 = []; const notMade = [];
  for (const q of qs) {
    if (!q.recording_notice_text && !q.recording_notice_file) continue;
    if (!hoursDir) { bad1.push(q); continue; }
    if (q.recording_notice_text) {
      if (!config.piper?.url) { bad1.push(q); continue; }
      // Same name the .rec file names (recordingFileService.noticeSound): the sound file is simply not made yet.
      const { ttsFileName } = await import('./ttsService.js');
      const f = path.join(hoursDir, 'sounds', ttsFileName(q.recording_notice_text, { voice: config.piper?.voice, sampleRate: config.piper?.sampleRate }));
      try { await fsImpl.access(f, 4); } catch { notMade.push(q); }
    }
  }
  if (bad1.length) problems.push(`${names(bad1)}: the recording notice cannot be played yet (typed text needs the voice service and CC_HOURS_DIR; it is made a few seconds after saving)`);
  if (notMade.length) problems.push(`the notice sound for ${notMade.length === 1 ? 'queue' : 'queues'} ${names(notMade)} is not ready yet (the voice service is still making it, callers hear no notice until then)`);
  if (problems.length) {
    return warn(id, group, t, `${problems.join('; ')}.`.replace(/^the /, 'The '),
      `${silent.length ? 'Add a notice in Queues → Edit queue → Recording (typed text or a recording). ' : ''}Check FS_RECORDING_DIR and CC_HOURS_DIR in the portal settings and that the voice service runs. Calls still go to the queue.`);
  }
  return ok(id, group, t, `${plural(qs.length, 'queue')} record${qs.length === 1 ? 's' : ''} calls. The recordings folder can be read.`);
}

/**
 * CN-8: where recordings are kept (RECORDING_STORAGE). OK when the storage can be
 * read; a problem when the setting names a storage this server does not have.
 * Calls are never affected by this row.
 */
export async function checkRecordingStorage({ config, env = process.env, fsImpl = fsp }) {
  const id = 'recording-storage', group = 'setup', t = 'Recording storage';
  const recDir = config.recordings?.dir || env.FS_RECORDING_DIR || null;
  const storage = recordingStorageFor({ name: storageNameOf(config.recordings?.storage), baseDir: recDir, fsImpl });
  const d = storage.describe();
  if (storage.reason === 'not_configured') {
    const planned = PLANNED_STORAGES.includes(d.name);
    return bad(id, group, t, `RECORDING_STORAGE is "${d.name}", which is ${planned ? 'planned but not available yet' : 'not a known storage'}. New recordings are not stored and none can be played. Calls are not affected.`,
      'Set RECORDING_STORAGE=local (or remove it) in the portal settings and restart the portal.');
  }
  if (!storage.configured) return off(id, group, t, 'This server\'s disk (local). Not in use: FS_RECORDING_DIR is not set.');
  if (await storage.isReadable()) return ok(id, group, t, 'This server\'s disk (local). The recordings folder can be read.');
  return warn(id, group, t, 'This server\'s disk (local). The recordings folder cannot be read (it appears after the first recorded call).',
    'Check FS_RECORDING_DIR in the portal settings and that the portal may read that folder.');
}

// ── cached entry point used by the routes ────────────────────────────────────
let cache = null; // { at, promise }
export function makeGetSystemHealth(deps, now = () => Date.now()) {
  return function getSystemHealth({ fresh = false } = {}) {
    if (!fresh && cache && now() - cache.at < CACHE_MS) return cache.promise;
    if (fresh && cache && now() - cache.at < 1000) return cache.promise; // "Check again" hammering
    const promise = runChecks(deps);
    cache = { at: now(), promise };
    promise.catch(() => { if (cache?.promise === promise) cache = null; });
    return promise;
  };
}
export function _resetCache() { cache = null; }
