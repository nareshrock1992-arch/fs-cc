import { promises as fsp, constants as FS } from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { config } from '../config/index.js';

// ─────────────────────────────────────────────────────────────────────────────
// CN-8 step 1 — recording storage as a setting.
//
// The ONLY module that touches recording files. Everything else (recordingService,
// recordingsController, recordingCleanup, systemHealthService) asks a storage
// provider by KEY. A source-scan test (recordingStorage.test.js) fails if another
// recording module uses the file system on recordings again.
//
// RECORDING_STORAGE (env, read once at start):
//   local  (default)  files in <FS_RECORDING_DIR>/cc on this server's disk (as in M5)
//   s3     reserved   planned (shared storage); not available yet
//   other             logged clearly at start; storage reports "not configured";
//                     calls are not affected, playing answers a plain error.
//
// Provider interface (every provider has the same shape):
//   name, configured, reason ('no_dir' | 'not_configured' | null)
//   stat(key)        → { ok: true, size } | { ok: false, reason }
//   openRead(key)    → { ok: true, size, createReadStream({ start, end }), close() } | { ok: false, reason }
//                      (opened once; the size is that of the opened file, so a Range
//                      answer and the bytes sent always match)
//   sha256(key)      → hex string (throws when the file cannot be read)
//   remove(key)      → { ok: true, size, missing? } | { ok: false, reason }   (missing = already gone)
//   exists(key)      → boolean (cheap; used at every hang-up)
//   isReadable()     → boolean (the storage can be read at all)
//   describe()       → { name, configured, location }   location = plain words, never a secret
//
// A row's key is its stored object_key (rel_path for rows from before CN-8): callers
// use recordingKeyOf(row), never rel_path directly. Local keys look like "cc/<uuid>.wav"
// (rel_path is also checked by a database CHECK constraint; object_key is checked here). A key is resolved and checked to stay inside
// <FS_RECORDING_DIR>/cc (no "..", no symlinks, regular .wav files only) and opened
// with O_NOFOLLOW, exactly as M5 did. Full paths never leave this module except
// through checkRecordingPath (kept for the M5 tests and callers).
// ─────────────────────────────────────────────────────────────────────────────

export const REC_SUBDIR = 'cc';
export const DEFAULT_STORAGE = 'local';
export const KNOWN_STORAGES = ['local'];
export const PLANNED_STORAGES = ['s3'];
const REL_PATH_RE = /^cc\/[A-Za-z0-9-]+\.wav$/;

/** The storage key of a call_recordings row: object_key, or rel_path for older rows. */
export const recordingKeyOf = (rec) => rec?.object_key ?? rec?.rel_path ?? null;

/** RECORDING_STORAGE value → provider name ('' / unset = local). Lower case, trimmed. */
export function storageNameOf(value) {
  const v = String(value ?? '').trim().toLowerCase();
  return v || DEFAULT_STORAGE;
}

/** The configured provider name (config.recordings.storage, default local). */
export const getStorageName = () => storageNameOf(config.recordings?.storage);

/** A name safe to show and log (an unknown env value could hold anything). */
const shownName = (name) => (String(name).replace(/[^a-z0-9_-]/gi, '').slice(0, 16) || '?');

// ── Local files: the M5 path guard ───────────────────────────────────────────

/**
 * Resolve a database rel_path to a real file inside <baseDir>/cc.
 * @returns {Promise<{ ok: true, full: string, size: number } | { ok: false, reason: 'no_dir'|'unsafe'|'missing' }>}
 */
export async function checkRecordingPath(relPath, { baseDir = config.recordings?.dir || null, fsImpl = fsp } = {}) {
  if (!baseDir) return { ok: false, reason: 'no_dir' };
  if (typeof relPath !== 'string' || !REL_PATH_RE.test(relPath)) return { ok: false, reason: 'unsafe' };
  const ccDir = path.resolve(baseDir, REC_SUBDIR);
  const full = path.resolve(baseDir, relPath);
  if (path.dirname(full) !== ccDir || path.extname(full) !== '.wav') return { ok: false, reason: 'unsafe' };
  let realCc;
  try { realCc = await fsImpl.realpath(ccDir); } catch { return { ok: false, reason: 'no_dir' }; }
  let st;
  try { st = await fsImpl.lstat(full); } catch (err) {
    return { ok: false, reason: err?.code === 'ENOENT' ? 'missing' : 'unsafe' };
  }
  if (st.isSymbolicLink() || !st.isFile()) return { ok: false, reason: 'unsafe' };
  let real;
  try { real = await fsImpl.realpath(full); } catch { return { ok: false, reason: 'missing' }; }
  if (path.dirname(real) !== realCc || path.extname(real) !== '.wav') return { ok: false, reason: 'unsafe' };
  return { ok: true, full: real, size: st.size };
}

/** Open a checked file without following a symlink swapped in after the check. */
export async function openRecording(full, { fsImpl = fsp } = {}) {
  const fh = await fsImpl.open(full, FS.O_RDONLY | (FS.O_NOFOLLOW || 0));
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'EUNSAFE' });
    return { fh, size: st.size };
  } catch (err) { await fh.close().catch(() => {}); throw err; }
}

/** sha256 of an opened file handle, read as a stream (no whole file in memory). */
function sha256Of(fh) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fh.createReadStream({ start: 0, autoClose: false })
      .on('error', reject).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex')));
  });
}

/** sha256 of a checked file (kept for callers of the M5 helper). */
export async function sha256File(full, { fsImpl = fsp } = {}) {
  const { fh } = await openRecording(full, { fsImpl });
  try { return await sha256Of(fh); } finally { await fh.close().catch(() => {}); }
}

/**
 * Local provider: <baseDir>/cc on this server's disk.
 * `openFile(full)` → { fh, size } is injectable (tests watch the file handle).
 */
export function createLocalStorage({ baseDir = null, fsImpl = fsp, openFile = (full) => openRecording(full, { fsImpl }) } = {}) {
  const configured = Boolean(baseDir);
  const resolve = (key) => checkRecordingPath(key, { baseDir, fsImpl });
  return {
    name: 'local',
    configured,
    reason: configured ? null : 'no_dir',
    async stat(key) {
      const chk = await resolve(key);
      return chk.ok ? { ok: true, size: chk.size } : chk;
    },
    async openRead(key) {
      const chk = await resolve(key);
      if (!chk.ok) return chk;
      let fh, size;
      try { ({ fh, size } = await openFile(chk.full)); } catch { return { ok: false, reason: 'unreadable' }; }
      return {
        ok: true,
        size,
        // autoClose false: the caller closes the handle exactly once with close().
        createReadStream: ({ start, end } = {}) => fh.createReadStream({ start, end, autoClose: false }),
        close: () => fh.close(),
      };
    },
    async sha256(key) {
      const chk = await resolve(key);
      if (!chk.ok) throw Object.assign(new Error(`recording not readable (${chk.reason})`), { code: 'EREC' });
      const { fh } = await openFile(chk.full);
      try { return await sha256Of(fh); } finally { await fh.close().catch(() => {}); }
    },
    async remove(key) {
      const chk = await resolve(key);
      if (!chk.ok) return chk.reason === 'missing' ? { ok: true, size: 0, missing: true } : chk;
      try { await fsImpl.unlink(chk.full); } catch (err) {
        if (err?.code === 'ENOENT') return { ok: true, size: 0, missing: true };
        throw err;
      }
      return { ok: true, size: chk.size };
    },
    async exists(key) {
      // One look-up only (runs at every hang-up): a regular file, not a link or folder.
      if (!configured || typeof key !== 'string' || !REL_PATH_RE.test(key)) return false;
      try { return (await fsImpl.lstat(path.join(baseDir, key))).isFile(); } catch { return false; }
    },
    async isReadable() {
      if (!configured) return false;
      try {
        const dir = path.join(baseDir, REC_SUBDIR);
        if (!(await fsImpl.stat(dir)).isDirectory()) return false;
        await fsImpl.access(dir, FS.R_OK ?? 4);
        return true;
      } catch { return false; }
    },
    describe() {
      return { name: 'local', configured, location: "this server's disk" };
    },
  };
}

/**
 * Stand-in for a storage that is not available (unknown or planned name): every
 * call answers "not configured" — nothing is read, written or deleted.
 */
export function createUnavailableStorage(name) {
  const shown = shownName(name);
  const planned = PLANNED_STORAGES.includes(shown.toLowerCase());
  const no = async () => ({ ok: false, reason: 'not_configured' });
  return {
    name: shown,
    configured: false,
    reason: 'not_configured',
    stat: no,
    openRead: no,
    remove: no,
    async sha256() { throw Object.assign(new Error('recording storage not configured'), { code: 'EREC' }); },
    async exists() { return false; },
    async isReadable() { return false; },
    describe() {
      return { name: shown, configured: false,
        location: planned ? `${shown} (planned, not available yet)` : `not set up ("${shown}" is not a known storage)` };
    },
  };
}

/**
 * The provider for the configured RECORDING_STORAGE. Arguments override config (tests).
 */
export function recordingStorageFor({ name = getStorageName(), baseDir = config.recordings?.dir || null, fsImpl = fsp, openFile } = {}) {
  const n = storageNameOf(name);
  if (n === 'local') return createLocalStorage({ baseDir, fsImpl, ...(openFile ? { openFile } : {}) });
  return createUnavailableStorage(n);
}

/** Clear start-up line; an unknown value is an error in the log, never a crash. */
export function logRecordingStorage({ name = getStorageName(), baseDir = config.recordings?.dir || null, log = console } = {}) {
  const s = recordingStorageFor({ name, baseDir });
  if (s.reason === 'not_configured') {
    const planned = PLANNED_STORAGES.includes(s.name);
    log.error?.(`[recording] RECORDING_STORAGE="${s.name}" is ${planned ? 'planned but not available yet' : 'not supported'}. `
      + 'Recordings are not stored or played until it is set to "local" (or removed) and the portal is restarted. Calls are not affected.');
  } else if (s.configured) {
    log.log?.('[recording] recording storage: local (this server\'s disk)');
  }
  return s;
}
