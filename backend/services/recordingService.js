import { promises as fsp, constants as FS, createReadStream } from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { config } from '../config/index.js';
import { query } from '../db/pool.js';

// ─────────────────────────────────────────────────────────────────────────────
// M5 call recording — finding, checking and serving recording files.
//
// FreeSWITCH (mod_callcenter record-template, see queueOptions.RECORDING_TEMPLATE)
// writes <recordings_dir>/cc/<channel uuid>.wav while an agent talks to the caller.
// After hang-up (and on RECORD_STOP) the backend looks for the file, checks it and
// stores one call_recordings row (size, length, sha256). No file = no row.
// The row is stored whenever cc/<uuid>.wav exists for a known call, whatever the
// queue's switch says NOW: a call that began while recording was on and ended after
// it was turned off still gets its row (so it can be played and is cleaned up).
//
// File paths are ONLY taken from the database (rel_path, checked by a CHECK
// constraint too) and are resolved and checked to stay inside FS_RECORDING_DIR/cc
// (no "..", no symlinks, regular .wav files only). They are never sent to a browser.
// Caller numbers are never logged here.
// ─────────────────────────────────────────────────────────────────────────────

export const REC_SUBDIR = 'cc';
export const MIN_WAV_BYTES = 44;              // a wav header without any sound
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REL_PATH_RE = /^cc\/[A-Za-z0-9-]+\.wav$/;

export const isCallUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
export const relPathFor = (uuid) => `${REC_SUBDIR}/${uuid}.wav`;
export const getRecordingDir = () => config.recordings?.dir || null;

/**
 * Resolve a database rel_path to a real file inside <baseDir>/cc.
 * @returns {Promise<{ ok: true, full: string, size: number } | { ok: false, reason: 'no_dir'|'unsafe'|'missing' }>}
 */
export async function checkRecordingPath(relPath, { baseDir = getRecordingDir(), fsImpl = fsp } = {}) {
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

/**
 * Length in whole seconds from a wav header (byte rate + data chunk), else from the
 * file size (8 kHz, 16-bit mono = 16000 bytes per second). FreeSWITCH can leave the
 * data size 0 or wrong when a call ends abruptly, so the size is the fallback.
 */
export function wavDurationSeconds(header, fileSize) {
  let byteRate = 16000; let dataBytes = Math.max(0, fileSize - MIN_WAV_BYTES);
  try {
    if (header && header.length >= 12 && header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WAVE') {
      let off = 12;
      while (off + 8 <= header.length) {
        const id = header.toString('ascii', off, off + 4);
        const len = header.readUInt32LE(off + 4);
        if (id === 'fmt ' && off + 20 <= header.length) {   // byte rate = 4 bytes at off+16
          const br = header.readUInt32LE(off + 16);
          if (br > 0) byteRate = br;
        } else if (id === 'data') {
          const avail = Math.max(0, fileSize - (off + 8));
          dataBytes = len > 0 && len <= avail ? len : avail;
          break;
        }
        off += 8 + len + (len % 2);
      }
    }
  } catch { /* keep the size-based value */ }
  return Math.round(dataBytes / byteRate);
}

/** sha256 of a file, read as a stream (no whole file in memory). */
export function sha256File(full) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    createReadStream(full).on('error', reject).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex')));
  });
}

async function readHeader(full, fsImpl = fsp) {
  const fh = await fsImpl.open(full, FS.O_RDONLY | (FS.O_NOFOLLOW || 0));
  try {
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead);
  } finally { await fh.close().catch(() => {}); }
}

// ── Recording queues (cache so a hang-up costs nothing while no queue records) ─
let recordingQueues = null;    // null = not loaded yet (then the database decides)
export function setRecordingQueues(names) { recordingQueues = new Set(names || []); }
export function getRecordingQueues() { return recordingQueues ? [...recordingQueues] : null; }

/**
 * Find the recording of the call that `uuid` (caller channel uuid or call uuid)
 * belongs to and store its row. Never throws.
 * @returns {Promise<{ stored: boolean, reason?: string, callUuid?: string }>}
 */
export async function findAndStoreRecording(uuid, { db = query, baseDir = getRecordingDir(), fsImpl = fsp, log = console } = {}) {
  try {
    if (!isCallUuid(uuid)) return { stored: false, reason: 'bad_uuid' };
    if (!baseDir) return { stored: false, reason: 'no_dir' };
    const { rows } = await db(
      `SELECT c.call_uuid, c.vdn, c.queue_name, COALESCE(q.recording_enabled, false) AS recording_now,
              EXISTS (SELECT 1 FROM call_recordings r WHERE r.call_uuid = c.call_uuid) AS has_row
         FROM calls c LEFT JOIN queues q ON q.name = c.queue_name
        WHERE (c.vdn = $1 OR c.call_uuid = $1)
          AND c.start_time > now() - interval '2 days'
        ORDER BY c.start_time DESC LIMIT 1`, [uuid]);
    const call = rows[0];
    if (!call) return { stored: false, reason: 'unknown_call' };
    if (call.has_row) return { stored: false, reason: 'exists', callUuid: call.call_uuid };
    // ${uuid} in the template is the caller's channel uuid (calls.vdn); the member uuid is tried too.
    const names = [...new Set([call.vdn, call.call_uuid].filter(isCallUuid))];
    for (const name of names) {
      const rel = relPathFor(name);
      const chk = await checkRecordingPath(rel, { baseDir, fsImpl });
      if (!chk.ok) continue;
      if (chk.size <= MIN_WAV_BYTES) return { stored: false, reason: 'empty', callUuid: call.call_uuid };
      const header = await readHeader(chk.full, fsImpl);
      const durationS = wavDurationSeconds(header, chk.size);
      const sha = await sha256File(chk.full);
      await db(
        `INSERT INTO call_recordings (call_uuid, queue_name, rel_path, size_bytes, duration_s, sha256)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (call_uuid) DO NOTHING`,
        [call.call_uuid, call.queue_name, rel, chk.size, durationS, sha]);
      return { stored: true, callUuid: call.call_uuid };
    }
    // retry only while the queue records (the file may still be closing); otherwise one look is enough.
    return { stored: false, reason: 'no_file', callUuid: call.call_uuid, retry: Boolean(call.recording_now) };
  } catch (err) {
    log.error?.(`[recording] could not store the recording of call ${isCallUuid(uuid) ? uuid : '?'}: ${String(err?.message || err).split('\n')[0]}`);
    return { stored: false, reason: 'error' };
  }
}

// Retry schedule after a hang-up: the file is closed by FreeSWITCH around the same time.
export const RETRY_DELAYS_MS = [1500, 5000, 20000];
const pending = new Set();

/**
 * ESL hook (CHANNEL_HANGUP_COMPLETE / RECORD_STOP). Synchronous, never throws,
 * never blocks the event handler: the work runs later in the background.
 * While no queue records, a hang-up costs one file look-up (cc/<uuid>.wav) and
 * nothing else: only a call that is still being recorded from before the switch
 * was turned off leaves such a file, and it gets its row like any other.
 */
export function noteCallEnded(uuid, { find = findAndStoreRecording, delays = RETRY_DELAYS_MS, timer = setTimeout, fsImpl = fsp } = {}) {
  try {
    const baseDir = getRecordingDir();
    if (!isCallUuid(uuid) || !baseDir) return false;
    const key = uuid.toLowerCase();
    if (pending.has(key)) return false;
    pending.add(key);
    const attempt = (i) => {
      const t = timer(() => {
        find(uuid).then((r) => {
          if (r?.reason === 'no_file' && r.retry !== false && i + 1 < delays.length) attempt(i + 1);
          else pending.delete(key);
        }, () => pending.delete(key));
      }, delays[i]);
      t?.unref?.();
    };
    if (recordingQueues && recordingQueues.size === 0) {
      fsImpl.lstat(path.join(baseDir, REC_SUBDIR, `${key}.wav`))
        .then((st) => { if (st.isFile()) attempt(0); else pending.delete(key); }, () => pending.delete(key));
      return true;
    }
    attempt(0);
    return true;
  } catch { return false; }
}

// ── HTTP Range ───────────────────────────────────────────────────────────────

/**
 * Parse a Range header for one byte range.
 * @returns {{ start: number, end: number } | 'unsatisfiable' | null}  null = send the whole file
 */
export function parseRange(header, size) {
  if (typeof header !== 'string' || !header.trim()) return null;
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (!m) return null;                         // unknown unit, several ranges, junk: whole file (RFC 9110)
  const [, a, b] = m;
  if (a === '' && b === '') return null;
  if (size <= 0) return 'unsatisfiable';
  if (a === '') {                              // suffix: last n bytes
    const n = Number(b);
    if (!Number.isSafeInteger(n) || n <= 0) return 'unsatisfiable';
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(a);
  if (!Number.isSafeInteger(start) || start >= size) return 'unsatisfiable';
  let end = b === '' ? size - 1 : Number(b);
  if (!Number.isSafeInteger(end) || end < start) return b === '' ? 'unsatisfiable' : null;
  if (end >= size) end = size - 1;
  return { start, end };
}

// ── Play tickets ─────────────────────────────────────────────────────────────
// <audio> cannot send the sign-in token, so the browser first asks for a ticket
// (signed-in request) and puts it in the stream URL. A ticket is bound to one
// call, one user and one kind (stream | download) and must be first used within
// TTL_MS (60 s). A STREAM ticket then stays valid for the listen window
// (recording length + 10 minutes, at most 4 hours): the <audio> element reuses the
// same URL for every Range request while seeking and buffering. A DOWNLOAD ticket
// is single-use. Tickets are secrets: never logged.

export const TICKET_TTL_MS = 60_000;
export const LISTEN_EXTRA_MS = 10 * 60_000;
export const TICKET_MAX_LIFE_MS = 4 * 3600_000;
export const MAX_TICKETS_PER_USER = 20;

/** Listen window after the first use of a stream ticket. */
export const listenWindowMs = (durationSec) =>
  Math.min(TICKET_MAX_LIFE_MS, Math.max(0, Number(durationSec) || 0) * 1000 + LISTEN_EXTRA_MS);

export function createRecordingTicketStore({ ttlMs = TICKET_TTL_MS, maxLifeMs = TICKET_MAX_LIFE_MS, now = Date.now, random = crypto.randomBytes } = {}) {
  const tickets = new Map();   // ticket -> { callUuid, userId, kind, exp, windowMs, used, audited }

  function sweep() { const t = now(); for (const [k, v] of tickets) if (v.exp <= t) tickets.delete(k); }

  function issue({ callUuid, userId, kind = 'stream', durationSec = 0 }) {
    if (!isCallUuid(callUuid) || userId == null) throw new Error('callUuid and userId are required');
    if (kind !== 'stream' && kind !== 'download') throw new Error('invalid ticket kind');
    sweep();
    const mine = [...tickets.entries()].filter(([, v]) => v.userId === userId);
    for (let i = 0; i <= mine.length - MAX_TICKETS_PER_USER; i++) tickets.delete(mine[i][0]);
    const ticket = random(32).toString('base64url');
    const t = now();
    const windowMs = Math.min(maxLifeMs, listenWindowMs(durationSec));
    tickets.set(ticket, { callUuid: callUuid.toLowerCase(), userId, kind, exp: t + ttlMs, windowMs, used: false, audited: false });
    return ticket;
  }

  /** The ticket's entry when it fits this call and kind (and is not expired); else null. */
  function use(ticket, { callUuid, kind }) {
    if (typeof ticket !== 'string' || !ticket) return null;
    const e = tickets.get(ticket);
    if (!e) return null;
    const t = now();
    if (e.exp <= t) { tickets.delete(ticket); return null; }
    if (e.kind !== kind || !isCallUuid(callUuid) || e.callUuid !== callUuid.toLowerCase()) return null;
    if (e.kind === 'download') { tickets.delete(ticket); return e; }        // single use
    if (!e.used) { e.used = true; e.exp = t + e.windowMs; }                   // listen window starts at first use
    return e;
  }

  return { issue, use, sweep, size: () => tickets.size };
}

let sharedTickets = null;
export function getRecordingTickets() {
  if (!sharedTickets) {
    sharedTickets = createRecordingTicketStore();
    setInterval(() => sharedTickets.sweep(), 60_000).unref?.();
  }
  return sharedTickets;
}

// ── Access ───────────────────────────────────────────────────────────────────

/**
 * The recording of a call if this user may play it (admins: all; supervisors: queues
 * assigned to them in supervisor_queues; anyone else: none). The user is read from
 * the database each time, so a removed queue or user takes effect at once.
 * @returns {Promise<object|null>} null = not found or not allowed (the API answers 404 for both)
 */
export async function loadRecordingFor(userId, callUuid, { db = query, adminOnly = false } = {}) {
  if (!isCallUuid(callUuid) || userId == null) return null;
  const { rows: users } = await db(`SELECT id, username, role FROM users WHERE id = $1`, [userId]);
  const user = users[0];
  if (!user || (user.role !== 'admin' && user.role !== 'supervisor')) return null;
  if (adminOnly && user.role !== 'admin') return null;
  const { rows } = await db(
    `SELECT r.id, r.call_uuid, COALESCE(r.queue_name, c.queue_name) AS queue_name, r.rel_path, r.size_bytes,
            r.duration_s, r.sha256, r.legal_hold, r.deleted_at, c.end_time
       FROM call_recordings r JOIN calls c ON c.call_uuid = r.call_uuid
      WHERE r.call_uuid = $1`, [callUuid]);
  const rec = rows[0];
  if (!rec) return null;
  if (user.role === 'supervisor') {
    const { rows: ok } = await db(
      `SELECT 1 FROM supervisor_queues sq JOIN queues q ON q.id = sq.queue_id
        WHERE sq.user_id = $1 AND q.name = $2 LIMIT 1`, [user.id, rec.queue_name]);
    if (!ok[0]) return null;
  }
  return { ...rec, user };
}

/** API shape of a recording (Call History and hold answer). */
export const recordingSummary = (r) => (r ? {
  id: Number(r.id),
  durationSec: Number(r.duration_s ?? 0),
  sizeBytes: Number(r.size_bytes ?? 0),
  legalHold: Boolean(r.legal_hold),
  deleted: Boolean(r.deleted_at),
} : null);
