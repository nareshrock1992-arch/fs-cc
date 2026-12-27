/**
 * CN-8 step 1 — recording storage as a setting (RECORDING_STORAGE, default local).
 *  - source scan: no recording module except recordingStorage.js touches recording files
 *  - local provider: path guard, Range reads on one opened handle, sha256, remove, exists, readable, describe
 *  - unknown storage: clear start-up log, no crash, nothing read or deleted, plain play error (503) after
 *    the access check, health rows, settings field
 *
 * Run: cd backend && npx vitest run src/__tests__/unit/recordingStorage.test.js
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { promises as fsp, readFileSync, readdirSync, writeFileSync, mkdirSync, symlinkSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

vi.mock('../../../db/pool.js', () => ({ query: vi.fn(), pool: { connect: vi.fn() } }));

const st = await import('../../../services/recordingStorage.js');
const rs = await import('../../../services/recordingService.js');
const cleanup = await import('../../../services/recordingCleanup.js');
const ctl = await import('../../../controllers/recordingsController.js');
const { checkRecording, checkRecordingStorage } = await import('../../../services/systemHealthService.js');

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const U1 = '0b6f8c1e-1d2a-4c3b-9e8f-7a6b5c4d3e2f';
const U2 = '11111111-2222-4333-8444-555555555555';
const quiet = { log: () => {}, warn: () => {}, error: () => {} };

let TMP;
beforeAll(async () => { TMP = await fsp.mkdtemp(path.join(os.tmpdir(), 'fscc-store-')); });
afterAll(async () => { await fsp.rm(TMP, { recursive: true, force: true }); });
async function recDir(name) {
  const base = path.join(TMP, name);
  await fsp.mkdir(path.join(base, 'cc'), { recursive: true });
  return base;
}
const bytes = (n) => Buffer.from(Array.from({ length: n }, (_, i) => i % 251));
async function readAll(stream) { const c = []; for await (const x of stream) c.push(x); return Buffer.concat(c); }

// ── 1. Only recordingStorage.js touches recording files ──────────────────────
describe('source scan: file access to recordings only in recordingStorage.js', () => {
  const src = (rel) => readFileSync(path.join(BACKEND, rel), 'utf8');
  const FS_IMPORT = /from\s+['"](node:)?fs(\/promises)?['"]|require\(\s*['"](node:)?fs/;
  const FS_CALL = /\b(fsp|fsImpl|fs)\.(open|stat|lstat|realpath|unlink|rm|readFile|createReadStream|readdir|access)\s*\(/g;

  it.each(['services/recordingService.js', 'services/recordingCleanup.js', 'controllers/recordingsController.js'])(
    '%s has no file system access', (rel) => {
      const s = src(rel);
      expect(s, `${rel} imports node:fs`).not.toMatch(FS_IMPORT);
      expect(s.match(FS_CALL) || [], `${rel} calls the file system`).toEqual([]);
      expect(s, `${rel} opens files itself`).not.toMatch(/\bfh\.(createReadStream|read|close)\b|O_NOFOLLOW/);
    });

  // Whole backend: no file outside recordingStorage.js hands a recording path to the file system.
  // A "recording path" = an fs call whose arguments mention the recordings folder or a row key
  // (unrelated fs use, e.g. the .rec notice files in CC_HOURS_DIR, is not flagged).
  const FS_ANY = /\b(?:fsp|fsImpl|fs|fsPromises|promises)\.[A-Za-z]+\s*\(|\b(?:readFileSync|writeFileSync|existsSync|statSync|lstatSync|unlinkSync|rmSync|openSync|createReadStream|createWriteStream|realpathSync|readdirSync|accessSync)\s*\(/g;
  const REC_REF = /recDir|ccDir|getRecordingDir|recordings\??\.dir|FS_RECORDING_DIR|REC_SUBDIR|rel_?[Pp]ath|object_?[Kk]ey|relPathFor|recordingKeyOf|['"`]cc\//;
  /** fs calls in source text whose argument list (up to the matching parenthesis) mentions a recording path. */
  const recordingFsCalls = (text) => {
    const hits = [];
    for (const m of text.matchAll(FS_ANY)) {
      let depth = 1, i = m.index + m[0].length;
      for (; i < text.length && depth > 0; i += 1) { if (text[i] === '(') depth += 1; else if (text[i] === ')') depth -= 1; }
      const args = text.slice(m.index + m[0].length, i - 1);
      if (REC_REF.test(args)) hits.push(`${m[0]}${args.slice(0, 80)})`);
    }
    return hits;
  };
  const backendFiles = (dir = BACKEND, out = []) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (['node_modules', '__tests__', 'tests', 'test', 'coverage', '.git'].includes(ent.name)) continue;
        backendFiles(full, out);
      } else if (/\.(m?js|cjs)$/.test(ent.name) && !/\.test\.m?js$/.test(ent.name)) out.push(full);
    }
    return out;
  };

  it('the scanner finds recording-path fs calls and ignores unrelated fs use', () => {
    expect(recordingFsCalls('await fsp.unlink(path.join(getRecordingDir(), rec.rel_path));')).toHaveLength(1);
    expect(recordingFsCalls('fs.createReadStream(`${config.recordings.dir}/cc/${u}.wav`)')).toHaveLength(1);
    expect(recordingFsCalls('const st = await fsImpl.lstat(path.join(base, r.object_key))')).toHaveLength(1);
    expect(recordingFsCalls('readFileSync(path.join(recDir, "x"))')).toHaveLength(1);
    expect(recordingFsCalls('for (const e of await fsp.readdir(dir, { withFileTypes: true })) {}')).toEqual([]);
    expect(recordingFsCalls("await fsp.writeFile(tmp, body, { encoding: 'utf8' })")).toEqual([]);
    expect(recordingFsCalls("readFileSync(new URL('../package.json', import.meta.url))")).toEqual([]);
  });

  it('no backend file except recordingStorage.js passes a recording path to the file system', () => {
    const files = backendFiles();
    expect(files.length).toBeGreaterThan(20);
    expect(files.some((f) => f.endsWith(path.join('services', 'recordingService.js')))).toBe(true);
    const found = {};
    for (const f of files) {
      if (f.endsWith(path.join('services', 'recordingStorage.js'))) continue;
      const hits = recordingFsCalls(readFileSync(f, 'utf8'));
      if (hits.length) found[path.relative(BACKEND, f)] = hits;
    }
    expect(found).toEqual({});
  });

  it('every module that imports the recording service or storage opens no file handle itself', () => {
    for (const f of backendFiles()) {
      if (f.endsWith(path.join('services', 'recordingStorage.js'))) continue;
      const text = readFileSync(f, 'utf8');
      if (!/recordingService\.js|recordingStorage\.js/.test(text)) continue;
      expect(text, path.relative(BACKEND, f)).not.toMatch(/\bfh\.(createReadStream|read|close)\b|O_NOFOLLOW/);
    }
  });

  it('recordingService.js no longer re-exports the full-path helpers', () => {
    for (const name of ['checkRecordingPath', 'openRecording', 'sha256File']) expect(rs[name], name).toBeUndefined();
    expect(typeof st.checkRecordingPath).toBe('function');
  });

  it('system health reads the recordings folder only through the storage', () => {
    const s = src('services/systemHealthService.js');
    const body = (name) => {
      const a = s.indexOf(`export async function ${name}(`);
      expect(a, name).toBeGreaterThan(-1);
      const b = s.indexOf('\nexport ', a + 10);
      return s.slice(a, b === -1 ? undefined : b);
    };
    // The only file look-up left in checkRecording is the notice SOUND (TTS file in CC_HOURS_DIR), not a recording.
    expect(body('checkRecording').match(FS_CALL)).toEqual(['fsImpl.access(']);
    expect(body('checkRecording')).toMatch(/fsImpl\.access\(f, 4\)/);
    expect(body('checkRecordingStorage').match(FS_CALL)).toBeNull();
  });

  it('recordingStorage.js is the module that does the file work (path guard + O_NOFOLLOW)', () => {
    const s = src('services/recordingStorage.js');
    expect(s).toMatch(FS_IMPORT);
    expect(s).toMatch(/O_NOFOLLOW/);
    expect(s).toMatch(/export async function checkRecordingPath/);
  });
});

// ── 2. Local provider ────────────────────────────────────────────────────────
describe('local provider', () => {
  it('stat / openRead with a byte range on one opened handle / sha256 / exists / readable / describe', async () => {
    const base = await recDir('local');
    const data = bytes(10_000);
    writeFileSync(path.join(base, 'cc', `${U1}.wav`), data);
    mkdirSync(path.join(base, 'cc', `${U2}.wav`));                        // a folder named like a recording
    const s = st.createLocalStorage({ baseDir: base });
    expect(s).toMatchObject({ name: 'local', configured: true, reason: null });
    expect(await s.stat(`cc/${U1}.wav`)).toEqual({ ok: true, size: 10_000 });
    expect(await s.stat(`cc/${U2}.wav`)).toEqual({ ok: false, reason: 'unsafe' });
    expect(await s.stat('../x.wav')).toEqual({ ok: false, reason: 'unsafe' });
    expect(await s.stat(`cc/${'a'.repeat(8)}.wav`)).toEqual({ ok: false, reason: 'missing' });

    const h = await s.openRead(`cc/${U1}.wav`);
    expect(h).toMatchObject({ ok: true, size: 10_000 });
    expect(await readAll(h.createReadStream({ start: 100, end: 199 }))).toEqual(data.subarray(100, 200));
    expect(await readAll(h.createReadStream({ start: 0, end: 9_999 }))).toEqual(data);   // same handle, not closed by a stream
    await h.close();
    expect(await s.openRead('cc/../../etc/passwd')).toEqual({ ok: false, reason: 'unsafe' });

    expect(await s.sha256(`cc/${U1}.wav`)).toBe(crypto.createHash('sha256').update(data).digest('hex'));
    await expect(s.sha256(`cc/${U2}.wav`)).rejects.toThrow(/not readable/);

    expect(await s.exists(`cc/${U1}.wav`)).toBe(true);
    expect(await s.exists(`cc/${U2}.wav`)).toBe(false);                  // folder
    expect(await s.exists('../x.wav')).toBe(false);
    expect(await s.isReadable()).toBe(true);
    expect(await st.createLocalStorage({ baseDir: path.join(TMP, 'nope') }).isReadable()).toBe(false);
    expect(s.describe()).toEqual({ name: 'local', configured: true, location: "this server's disk" });
    expect(JSON.stringify(s.describe())).not.toContain(base);           // no folder path leaves the server
  });

  it('openRead: the file handle comes from openFile (injectable) and is closed only by close()', async () => {
    const base = await recDir('local-open');
    writeFileSync(path.join(base, 'cc', `${U1}.wav`), bytes(64));
    const handles = [];
    const openFile = async (full) => { const r = await st.openRecording(full); handles.push(vi.spyOn(r.fh, 'close')); return r; };
    const s = st.createLocalStorage({ baseDir: base, openFile });
    const h = await s.openRead(`cc/${U1}.wav`);
    await readAll(h.createReadStream({ start: 0, end: 63 }));
    expect(handles[0]).not.toHaveBeenCalled();
    await h.close();
    expect(handles[0]).toHaveBeenCalled();                                 // (Node may close a FileHandle again itself; harmless)
    const failing = st.createLocalStorage({ baseDir: base, openFile: async () => { throw new Error('ELOOP'); } });
    expect(await failing.openRead(`cc/${U1}.wav`)).toEqual({ ok: false, reason: 'unreadable' });
  });

  it('remove: only a regular .wav inside cc; already gone = ok; outside stays', async () => {
    const base = await recDir('local-rm');
    writeFileSync(path.join(base, 'cc', `${U1}.wav`), bytes(10));
    writeFileSync(path.join(base, 'outside.wav'), 'keep me');
    const s = st.createLocalStorage({ baseDir: base });
    expect(await s.remove(`cc/${U1}.wav`)).toEqual({ ok: true, size: 10 });
    expect(existsSync(path.join(base, 'cc', `${U1}.wav`))).toBe(false);
    expect(await s.remove(`cc/${U1}.wav`)).toEqual({ ok: true, size: 0, missing: true });
    expect(await s.remove('../outside.wav')).toEqual({ ok: false, reason: 'unsafe' });
    expect(await s.remove('cc/../outside.wav')).toEqual({ ok: false, reason: 'unsafe' });
    expect(readFileSync(path.join(base, 'outside.wav'), 'utf8')).toBe('keep me');
    const busy = st.createLocalStorage({ baseDir: base, fsImpl: { ...fsp, unlink: async () => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); } } });
    writeFileSync(path.join(base, 'cc', `${U2}.wav`), bytes(5));
    await expect(busy.remove(`cc/${U2}.wav`)).rejects.toThrow('EBUSY');
  });

  it.skipIf(process.platform === 'win32')('a symlink in cc is never read, hashed or deleted (target kept)', async () => {
    const base = await recDir('local-link');
    writeFileSync(path.join(base, 'secret.wav'), 'secret');
    symlinkSync(path.join(base, 'secret.wav'), path.join(base, 'cc', `${U1}.wav`));
    const s = st.createLocalStorage({ baseDir: base });
    expect(await s.openRead(`cc/${U1}.wav`)).toEqual({ ok: false, reason: 'unsafe' });
    await expect(s.sha256(`cc/${U1}.wav`)).rejects.toThrow();
    expect(await s.remove(`cc/${U1}.wav`)).toEqual({ ok: false, reason: 'unsafe' });
    expect(await s.exists(`cc/${U1}.wav`)).toBe(false);
    expect(readFileSync(path.join(base, 'secret.wav'), 'utf8')).toBe('secret');
  });

  it('no folder set: local but not configured (reason no_dir), nothing read', async () => {
    const s = st.createLocalStorage({ baseDir: null });
    expect(s).toMatchObject({ name: 'local', configured: false, reason: 'no_dir' });
    expect(await s.stat(`cc/${U1}.wav`)).toEqual({ ok: false, reason: 'no_dir' });
    expect(await s.exists(`cc/${U1}.wav`)).toBe(false);
    expect(await s.isReadable()).toBe(false);
  });
});

// ── 3. Choosing the storage ──────────────────────────────────────────────────
describe('RECORDING_STORAGE', () => {
  it('unset / empty / LOCAL = local; anything else is not configured', () => {
    expect(st.storageNameOf(undefined)).toBe('local');
    expect(st.storageNameOf('')).toBe('local');
    expect(st.storageNameOf('  LOCAL ')).toBe('local');
    expect(st.recordingStorageFor({ name: 'local', baseDir: '/x' }).name).toBe('local');
    const ftp = st.recordingStorageFor({ name: 'ftp', baseDir: '/x' });
    expect(ftp).toMatchObject({ name: 'ftp', configured: false, reason: 'not_configured' });
    expect(ftp.describe()).toEqual({ name: 'ftp', configured: false, location: 'not set up ("ftp" is not a known storage)' });
    expect(st.recordingStorageFor({ name: 's3' }).describe().location).toBe('s3 (planned, not available yet)');
    expect(st.recordingStorageFor({ name: 'a"; rm -rf /' }).name).toBe('arm-rf');     // never echoed raw
  });

  it('config default is local (no env set in tests)', async () => {
    const { config } = await import('../../../config/index.js');
    expect(config.recordings.storage).toBe('local');
    expect(st.getStorageName()).toBe('local');
  });

  it('unknown storage: nothing is read or deleted', async () => {
    const s = st.createUnavailableStorage('ftp');
    for (const m of ['stat', 'openRead', 'remove']) expect(await s[m](`cc/${U1}.wav`)).toEqual({ ok: false, reason: 'not_configured' });
    expect(await s.exists(`cc/${U1}.wav`)).toBe(false);
    expect(await s.isReadable()).toBe(false);
    await expect(s.sha256(`cc/${U1}.wav`)).rejects.toThrow(/not configured/);
  });

  it('start-up: clear error line, no crash; local logs one plain line', () => {
    const log = { log: vi.fn(), error: vi.fn() };
    expect(() => st.logRecordingStorage({ name: 'ftp', baseDir: '/rec', log })).not.toThrow();
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls[0][0]).toMatch(/RECORDING_STORAGE="ftp" is not supported\..*"local".*Calls are not affected/);
    st.logRecordingStorage({ name: 's3', baseDir: '/rec', log });
    expect(log.error.mock.calls[1][0]).toMatch(/"s3" is planned but not available yet/);
    st.logRecordingStorage({ name: 'local', baseDir: '/rec', log });
    expect(log.log).toHaveBeenCalledWith("[recording] recording storage: local (this server's disk)");
    expect(log.error).toHaveBeenCalledTimes(2);
  });
});

// ── 4. Unknown storage through the recording code ────────────────────────────
describe('unknown storage: calls unaffected, plain errors', () => {
  const ftp = st.createUnavailableStorage('ftp');

  it('hang-up: no lookup, no database work; clean-up: no run', async () => {
    const db = vi.fn();
    expect(await rs.findAndStoreRecording(U1, { db, storage: ftp, log: quiet })).toEqual({ stored: false, reason: 'not_configured' });
    expect(db).not.toHaveBeenCalled();
    const timer = vi.fn();
    expect(rs.noteCallEnded(U1, { storage: ftp, timer })).toBe(false);
    expect(timer).not.toHaveBeenCalled();
    const cdb = vi.fn(async (sql) => (/system_settings/.test(sql) ? { rows: [{ value: 1 }] } : { rows: [] }));
    expect(await cleanup.purgeExpired({ db: cdb, storage: ftp, audit: vi.fn(), log: quiet })).toEqual({ ran: false, reason: 'not_configured' });
    expect(cdb.mock.calls.some(([s]) => /FROM call_recordings/.test(s))).toBe(false);
  });

  it('clean-up only selects rows of the configured storage', async () => {
    const base = await recDir('clean-storage');
    const cdb = vi.fn(async (sql) => (/system_settings/.test(sql) && /SELECT/.test(sql) ? { rows: [{ value: 1 }] } : { rows: [] }));
    await cleanup.purgeExpired({ db: cdb, baseDir: base, audit: vi.fn(), log: quiet });
    const sel = cdb.mock.calls.find(([s]) => /FROM call_recordings/.test(s));
    expect(sel[0]).toMatch(/AND storage = \$4/);
    expect(sel[1][3]).toBe('local');
  });

  // Users / rows for the ticket and stream endpoints.
  const USERS = { 1: { id: 1, username: 'boss', role: 'admin' }, 3: { id: 3, username: 'ann', role: 'agent' } };
  const REC = { id: 5, call_uuid: U1, queue_name: 'sales@default', rel_path: `cc/${U1}.wav`, size_bytes: 10, duration_s: 1,
    sha256: null, legal_hold: false, deleted_at: null, end_time: new Date() };
  const db = (rec = REC) => vi.fn(async (sql, p) => {
    if (/FROM users WHERE id = \$1/.test(sql)) return { rows: USERS[p[0]] ? [USERS[p[0]]] : [] };
    if (/FROM call_recordings r JOIN calls c/.test(sql)) return { rows: [rec] };
    if (/FROM login_sessions/.test(sql)) return { rows: [{ x: 1 }] };   // 0d: the ticket's session is open
    throw new Error(`unexpected SQL ${sql}`);
  });
  const res = () => ({ code: 200, body: null, headers: {}, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; },
    set(k, v) { this.headers[k] = v; return this; } });

  it('play: 503 with a plain sentence for someone who may play; 404 stays 404 for others', async () => {
    const tickets = rs.createRecordingTicketStore();
    const issue = ctl.makeIssueTicket({ db: db(), tickets: () => tickets, storage: () => ftp });
    const r1 = res(); await issue({ params: { callUuid: U1 }, body: {}, user: { id: 1 } }, r1);
    expect(r1.code).toBe(503);
    expect(r1.body).toEqual(ctl.STORAGE_UNAVAILABLE);
    expect(r1.body.error).toMatch(/^This recording cannot be played right now: the recording storage is not set up/);
    const r2 = res(); await issue({ params: { callUuid: U1 }, body: {}, user: { id: 3 } }, r2);
    expect(r2.code).toBe(404);                                              // an agent learns nothing
    expect(tickets.size()).toBe(0);

    const t = tickets.issue({ callUuid: U1, userId: 1, kind: 'stream', sid: '11111111-1111-4111-8111-111111111111' });
    const serve = ctl.makeServe('stream', { db: db(), tickets: () => tickets, audit: vi.fn(), storage: () => ftp });
    const r3 = res(); await serve({ params: { callUuid: U1 }, query: { t }, headers: {} }, r3);
    expect(r3.code).toBe(503);
  });

  it('a row kept in another storage is not opened with this one (503, no file access)', async () => {
    const tickets = rs.createRecordingTicketStore();
    const local = st.createLocalStorage({ baseDir: '/nonexistent' });
    const spy = vi.spyOn(local, 'openRead');
    const issue = ctl.makeIssueTicket({ db: db({ ...REC, storage: 's3' }), tickets: () => tickets, storage: () => local });
    const r = res(); await issue({ params: { callUuid: U1 }, body: {}, user: { id: 1 } }, r);
    expect(r.code).toBe(503);
    const t = tickets.issue({ callUuid: U1, userId: 1, kind: 'stream', sid: '11111111-1111-4111-8111-111111111111' });
    const serve = ctl.makeServe('stream', { db: db({ ...REC, storage: 's3' }), tickets: () => tickets, audit: vi.fn(), storage: () => local });
    const r2 = res(); await serve({ params: { callUuid: U1 }, query: { t }, headers: {} }, r2);
    expect(r2.code).toBe(503);
    expect(spy).not.toHaveBeenCalled();
    // local row + local storage: ticket issued as before
    const ok = res(); await ctl.makeIssueTicket({ db: db({ ...REC, storage: 'local' }), tickets: () => tickets, storage: () => local })(
      { params: { callUuid: U1 }, body: {}, user: { id: 1 } }, ok);
    expect(ok.body.url).toMatch(new RegExp(`^/api/recordings/${U1}/stream\\?t=`));
  });

  // ── The stored key (object_key) is what the storage is asked for ──────────
  it('recordingKeyOf: object_key first, rel_path for older rows', () => {
    expect(st.recordingKeyOf({ rel_path: 'cc/a.wav', object_key: 'cc/b.wav' })).toBe('cc/b.wav');
    expect(st.recordingKeyOf({ rel_path: 'cc/a.wav', object_key: null })).toBe('cc/a.wav');
    expect(st.recordingKeyOf({ rel_path: 'cc/a.wav' })).toBe('cc/a.wav');
    expect(st.recordingKeyOf(null)).toBeNull();
  });

  it('loadRecordingFor and the clean-up select object_key', async () => {
    const d = db();
    await rs.loadRecordingFor(1, U1, { db: d });
    expect(d.mock.calls.find(([q]) => /FROM call_recordings r JOIN calls c/.test(q))[0]).toMatch(/r\.object_key/);
    const base = await recDir('clean-key-select');
    const cdb = vi.fn(async (sql) => (/system_settings/.test(sql) && /SELECT/.test(sql) ? { rows: [{ value: 1 }] } : { rows: [] }));
    await cleanup.purgeExpired({ db: cdb, baseDir: base, audit: vi.fn(), log: quiet });
    expect(cdb.mock.calls.find(([q]) => /FROM call_recordings/.test(q))[0]).toMatch(/\bobject_key\b/);
  });

  it('play opens the row by object_key (not rel_path)', async () => {
    const tickets = rs.createRecordingTicketStore();
    const keys = [];
    const fake = { ...st.createLocalStorage({ baseDir: '/nonexistent' }), openRead: async (k) => { keys.push(k); return { ok: false, reason: 'missing' }; } };
    const row = { ...REC, storage: 'local', rel_path: `cc/${U1}.wav`, object_key: `cc/${U2}.wav` };
    const t = tickets.issue({ callUuid: U1, userId: 1, kind: 'stream', sid: '11111111-1111-4111-8111-111111111111' });
    const r = res(); await ctl.makeServe('stream', { db: db(row), tickets: () => tickets, audit: vi.fn(), storage: () => fake })(
      { params: { callUuid: U1 }, query: { t }, headers: {} }, r);
    expect(keys).toEqual([`cc/${U2}.wav`]);
    expect(r.code).toBe(404);
  });

  it('a bad object_key is refused by the local storage (404, file never opened), even when rel_path is fine', async () => {
    const base = await recDir('bad-key');
    writeFileSync(path.join(base, 'cc', `${U1}.wav`), bytes(100));
    writeFileSync(path.join(base, 'secret.wav'), bytes(100));
    const openFile = vi.fn(async (full) => st.openRecording(full));
    const local = st.createLocalStorage({ baseDir: base, openFile });
    const tickets = rs.createRecordingTicketStore();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const bad of ['../secret.wav', 'cc/../secret.wav', `/etc/${U1}.wav`, `cc/${U1}.mp3`, `other/${U1}.wav`]) {
      const t = tickets.issue({ callUuid: U1, userId: 1, kind: 'stream', sid: '11111111-1111-4111-8111-111111111111' });
      const r = res(); await ctl.makeServe('stream', { db: db({ ...REC, storage: 'local', object_key: bad }), tickets: () => tickets, audit: vi.fn(), storage: () => local })(
        { params: { callUuid: U1 }, query: { t }, headers: {} }, r);
      expect(r.code, bad).toBe(404);
      expect(await local.stat(bad), bad).toEqual({ ok: false, reason: 'unsafe' });
    }
    warn.mockRestore();
    expect(openFile).not.toHaveBeenCalled();
  });

  it('clean-up stats and removes by object_key; a bad object_key is skipped and nothing is deleted', async () => {
    const base = await recDir('clean-key');
    writeFileSync(path.join(base, 'cc', `${U1}.wav`), bytes(10));    // rel_path of both rows
    writeFileSync(path.join(base, 'cc', `${U2}.wav`), bytes(20));    // object_key of row 7
    writeFileSync(path.join(base, 'secret.wav'), 'keep');
    const rows = [
      { id: 7, call_uuid: U2, rel_path: `cc/${U1}.wav`, object_key: `cc/${U2}.wav`, size_bytes: 20 },
      { id: 8, call_uuid: U1, rel_path: `cc/${U1}.wav`, object_key: '../secret.wav', size_bytes: 10 },
    ];
    let served = false;
    const cdb = vi.fn(async (sql) => {
      if (/system_settings/.test(sql) && /SELECT/.test(sql)) return { rows: [{ value: 1 }] };
      if (/FROM call_recordings/.test(sql)) { if (served) return { rows: [] }; served = true; return { rows }; }
      if (/RETURNING id/.test(sql)) return { rows: [{ id: 1 }] };
      return { rows: [] };
    });
    const out = await cleanup.purgeExpired({ db: cdb, baseDir: base, audit: vi.fn(), log: quiet });
    expect(out).toMatchObject({ deleted: 1, errors: 1, bytes: 20 });
    expect(existsSync(path.join(base, 'cc', `${U2}.wav`))).toBe(false);   // removed by its object_key
    expect(existsSync(path.join(base, 'cc', `${U1}.wav`))).toBe(true);    // rel_path not used
    expect(readFileSync(path.join(base, 'secret.wav'), 'utf8')).toBe('keep');
  });

  it('settings API: storage field for local and for an unknown value', async () => {
    const sdb = vi.fn(async (sql) => {
      if (/SELECT value FROM system_settings/.test(sql)) return { rows: [] };
      if (/FROM queues WHERE recording_enabled/.test(sql)) return { rows: [] };
      if (/FROM call_recordings WHERE deleted_at IS NULL/.test(sql)) return { rows: [{ n: 0, bytes: '0' }] };
      throw new Error(sql);
    });
    const base = await recDir('settings-store');
    const v1 = await ctl.recordingSettingsView({ db: sdb, baseDir: base });
    expect(v1.storage).toEqual({ name: 'local', configured: true, location: "this server's disk" });
    expect(v1.folderReadable).toBe(true);
    const v2 = await ctl.recordingSettingsView({ db: sdb, storage: ftp });
    expect(v2.storage).toEqual({ name: 'ftp', configured: false, location: 'not set up ("ftp" is not a known storage)' });
    expect(v2.folderReadable).toBe(false);
    const v3 = await ctl.recordingSettingsView({ db: sdb, baseDir: null });
    expect(v3.storage).toEqual({ name: 'local', configured: false, location: "this server's disk" });
  });

  it('system health: "Recording storage" row OK / off / problem; Call recording row points to it', async () => {
    const base = await recDir('health-store');
    const cfg = (recordings) => ({ recordings, hours: { dir: null }, piper: { url: null } });
    const okRow = await checkRecordingStorage({ config: cfg({ dir: base }), env: {} });
    expect(okRow).toMatchObject({ id: 'recording-storage', title: 'Recording storage', status: 'ok' });
    expect(okRow.text).toBe("This server's disk (local). The recordings folder can be read.");
    expect((await checkRecordingStorage({ config: cfg({ dir: null }), env: {} })).status).toBe('off');
    expect((await checkRecordingStorage({ config: cfg({ dir: path.join(TMP, 'nope') }), env: {} })).status).toBe('warn');
    const badRow = await checkRecordingStorage({ config: cfg({ dir: base, storage: 'ftp' }), env: {} });
    expect(badRow.status).toBe('bad');
    expect(badRow.text).toMatch(/RECORDING_STORAGE is "ftp", which is not a known storage\..*Calls are not affected/);
    expect(badRow.fix).toMatch(/RECORDING_STORAGE=local/);
    const rec = await checkRecording({ config: cfg({ dir: base, storage: 'ftp' }), query: async () => ({ rows: [{ name: 'sales@default', recording_notice_file: 'n.wav' }] }), env: {} });
    expect(rec.status).toBe('bad');
    expect(rec.text).toMatch(/recording storage is not set up/);
  });
});
