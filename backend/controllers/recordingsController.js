import { pipeline } from 'node:stream';
import { pool, query } from '../db/pool.js';
import { writeAudit, staffActor } from '../services/auditService.js';
import { revokeSockets } from '../services/socketRegistry.js';
import { issuedBeforeCutoff } from '../services/principalService.js';
import { isStaffSessionOpen } from '../services/loginSessionService.js';
import { AUTH_UNAVAILABLE } from '../middleware/auth.js';
import {
  isCallUuid, loadRecordingFor, parseRange,
  getRecordingTickets, recordingSummary, getRecordingDir,
} from '../services/recordingService.js';
import { recordingStorageFor, recordingKeyOf, openRecording } from '../services/recordingStorage.js';
import { KEEP_DAYS_KEY, LAST_CLEANUP_KEY, DEFAULT_KEEP_DAYS, keepDaysOf, readSetting } from '../services/recordingCleanup.js';
import { NOTICE_ON_MOVE_KEY, noticeOnMoveOf, requestRecordingRefresh } from '../services/recordingFileService.js';

// ─────────────────────────────────────────────────────────────────────────────
// M5 call recording API (contract: FS-ENGINEERING/feature-briefs/m5-call-recording.md).
//
//   POST /api/recordings/:callUuid/ticket   { download?: true } → { url }    signed in
//   GET  /api/recordings/:callUuid/stream?t=…    audio/wav, Range 206/416    ticket
//   GET  /api/recordings/:callUuid/download?t=…  attachment + X-Content-SHA256 (admins)
//   PUT  /api/recordings/:callUuid/hold     { legalHold }                    admins
//   GET|PUT /api/settings/recording                                          admins
//   GET|PUT /api/users/:id/queues           { queueIds }                     admins
//
// Not allowed and not found both answer 404 (a supervisor cannot learn which calls
// were recorded in other queues). Agent tokens are refused by requireAuth as today.
// ─────────────────────────────────────────────────────────────────────────────

const NOT_FOUND = { error: 'Recording not found' };
const notFound = (res) => res.status(404).json(NOT_FOUND);

// CN-8: RECORDING_STORAGE names a storage this server does not have (or the row lives
// in another storage). Answered only AFTER the access check, so it tells nothing to
// someone who may not play the call.
export const STORAGE_UNAVAILABLE = {
  error: 'This recording cannot be played right now: the recording storage is not set up on the server. Ask your administrator.',
};
const storageUnavailable = (res) => res.status(503).json(STORAGE_UNAVAILABLE);
/** Is this row readable with this storage? */
const unavailableFor = (storage, rec) => storage.reason === 'not_configured' || Boolean(rec.storage && rec.storage !== storage.name);

/** POST /api/recordings/:callUuid/ticket */
export function makeIssueTicket({ db = query, tickets = getRecordingTickets, baseDir = getRecordingDir,
  storage = () => recordingStorageFor({ baseDir: baseDir() }) } = {}) {
  return async function issueTicket(req, res) {
    const { callUuid } = req.params;
    const download = req.body?.download === true;
    if (!isCallUuid(callUuid)) return notFound(res);
    const rec = await loadRecordingFor(req.user?.id, callUuid, { db, adminOnly: download });
    // Played only after the call has ended and while the file is kept.
    if (!rec || rec.deleted_at || !rec.end_time) return notFound(res);
    if (unavailableFor(storage(), rec)) return storageUnavailable(res);
    const kind = download ? 'download' : 'stream';
    const t = tickets().issue({ callUuid, userId: rec.user.id, kind, durationSec: rec.duration_s, sessionIat: req.user?.iat ?? null, sid: req.user?.sid ?? null });
    res.set('Cache-Control', 'no-store');
    res.json({ url: `/api/recordings/${encodeURIComponent(callUuid.toLowerCase())}/${kind}?t=${encodeURIComponent(t)}` });
  };
}

/** GET /api/recordings/:callUuid/stream and /download (ticket in ?t=). */
/** The listener went away (closed tab, stopped player, aborted Range request). */
const gone = (res) => Boolean(res.destroyed || res.closed || res.socket?.destroyed);

export function makeServe(kind, { db = query, tickets = getRecordingTickets, audit = writeAudit, baseDir = getRecordingDir,
  open = openRecording, storage = () => recordingStorageFor({ baseDir: baseDir(), openFile: open }),
  sessionOpen = (sid, userId) => isStaffSessionOpen(sid, userId, db) } = {}) {
  return async function serve(req, res) {
    const { callUuid } = req.params;
    const entry = tickets().use(String(req.query?.t ?? ''), { callUuid, kind });
    if (!entry) return notFound(res);
    const rec = await loadRecordingFor(entry.userId, callUuid, { db, adminOnly: kind === 'download' });
    if (!rec || rec.deleted_at || !rec.end_time) return notFound(res);
    // F-1a D3: a ticket from a session that ended (password reset after it was issued) no longer plays.
    if (issuedBeforeCutoff(entry.sessionIat, rec.user.sessions_valid_after)) return notFound(res);
    // 0d §2a.11: nor one whose sign-in session has ended (signed out, ended, expired, idle).
    // A database error is 503 auth_unavailable (B8): the session is not known to be over.
    let sessionIsOpen;
    try { sessionIsOpen = await sessionOpen(entry.sid, entry.userId); } catch (err) {
      console.error('[recording] session check failed:', err?.message);
      return res.status(503).json(AUTH_UNAVAILABLE);
    }
    if (!sessionIsOpen) return notFound(res);
    const store = storage();
    if (unavailableFor(store, rec)) return storageUnavailable(res);
    // Opened once through the storage (path guard, no symlinks followed for local files);
    // `size` is that of the opened file, so Range answers always match the bytes sent.
    const h = await store.openRead(recordingKeyOf(rec));
    if (!h.ok) {
      if (h.reason === 'unsafe') console.warn(`[recording] recording #${rec.id}: path not allowed, not served`);
      return notFound(res);
    }
    const { size } = h;

    // The file handle is closed exactly once, whatever happens: the 'close' listener is
    // registered before any further await (audit), a response that is already gone is
    // never piped, and pipeline() closes it when the transfer ends or fails.
    let closed = false;
    const close = () => { if (!closed) { closed = true; Promise.resolve().then(() => h.close()).catch(() => {}); } };
    res.once('close', close);
    if (gone(res)) { close(); return undefined; }
    try {
      res.set('Cache-Control', 'no-store');
      res.set('Accept-Ranges', 'bytes');
      res.set('X-Content-Type-Options', 'nosniff');
      res.set('Content-Type', 'audio/wav');
      if (kind === 'download') {
        res.set('Content-Disposition', `attachment; filename="recording-${callUuid.toLowerCase()}.wav"`);
        if (rec.sha256) res.set('X-Content-SHA256', String(rec.sha256).trim());
      }
      const range = parseRange(req.headers?.range, size);
      if (range === 'unsatisfiable') {
        close();
        res.set('Content-Range', `bytes */${size}`);
        return res.status(416).end();
      }
      // Activity Log: once per ticket (not per seek), and only once real bytes are sent.
      if (!entry.audited) {
        entry.audited = true;
        await audit({ actor: rec.user.username, actorRole: rec.user.role,
          action: kind === 'download' ? 'RECORDING_DOWNLOADED' : 'RECORDING_PLAYED',
          entityType: 'recording', entityId: callUuid.toLowerCase(),
          newValue: { queue: rec.queue_name, recording_id: Number(rec.id) } });
      }
      if (gone(res)) { close(); return undefined; }          // listener left while the audit line was written
      const start = range ? range.start : 0;
      const end = range ? range.end : size - 1;
      if (range) {
        res.status(206);
        res.set('Content-Range', `bytes ${start}-${end}/${size}`);
      } else res.status(200);
      res.set('Content-Length', String(Math.max(0, end - start + 1)));
      if (size === 0) { close(); return res.end(); }
      const stream = h.createReadStream({ start, end });          // autoClose off: close() runs once
      // pipeline: a read error ends the response, an aborted response stops the read;
      // either way the callback closes the handle.
      pipeline(stream, res, close);
    } catch (err) { close(); throw err; }
  };
}

/** PUT /api/recordings/:callUuid/hold { legalHold } — admins (others: 404). */
export function makeSetHold({ db = query, audit = writeAudit } = {}) {
  return async function setHold(req, res) {
    const { callUuid } = req.params;
    if (!isCallUuid(callUuid) || req.user?.role !== 'admin') return notFound(res);
    const legalHold = req.body?.legalHold;
    if (typeof legalHold !== 'boolean') return res.status(400).json({ error: 'legalHold must be true or false' });
    const rec = await loadRecordingFor(req.user?.id, callUuid, { db, adminOnly: true });
    if (!rec || rec.deleted_at) return notFound(res);
    const { rows } = await db(
      `UPDATE call_recordings SET legal_hold = $2 WHERE id = $1 AND deleted_at IS NULL
       RETURNING id, duration_s, size_bytes, legal_hold, deleted_at`, [rec.id, legalHold]);
    if (!rows[0]) return notFound(res);
    if (Boolean(rec.legal_hold) !== legalHold) {
      await audit({ ...staffActor(req), action: 'RECORDING_HOLD', entityType: 'recording', entityId: callUuid.toLowerCase(),
        oldValue: { legal_hold: Boolean(rec.legal_hold) }, newValue: { legal_hold: legalHold, queue: rec.queue_name } });
    }
    res.json(recordingSummary(rows[0]));
  };
}

// ── Keep period settings ──────────────────────────────────────────────────────

export async function recordingSettingsView({ db = query, baseDir = getRecordingDir(), storage = recordingStorageFor({ baseDir }) } = {}) {
  const [keep, onMove, last, queues, totals, readable] = await Promise.all([
    readSetting(db, KEEP_DAYS_KEY),
    readSetting(db, NOTICE_ON_MOVE_KEY),
    readSetting(db, LAST_CLEANUP_KEY),
    db(`SELECT name FROM queues WHERE recording_enabled = true AND active = true ORDER BY name`),
    db(`SELECT count(*)::int AS n, COALESCE(sum(size_bytes), 0)::bigint AS bytes FROM call_recordings WHERE deleted_at IS NULL`),
    storage.isReadable(),
  ]);
  const days = keepDaysOf(keep ?? DEFAULT_KEEP_DAYS);
  return {
    keepDays: days === 0 ? DEFAULT_KEEP_DAYS : days,
    keepForever: days === 0,
    noticeOnMove: noticeOnMoveOf(onMove),
    queuesRecording: queues.rows.map((r) => r.name),
    count: Number(totals.rows[0]?.n ?? 0),
    bytes: Number(totals.rows[0]?.bytes ?? 0),
    lastCleanup: last && last.at ? { at: last.at, deleted: Number(last.deleted ?? 0), bytes: Number(last.bytes ?? 0) } : null,
    folderReadable: readable,
    // CN-8: where recordings are kept (RECORDING_STORAGE). location is plain words, never a secret.
    storage: storage.describe(),
    // The nightly clean-up runs after 02:00 in this zone (process TZ; Docker images are usually UTC).
    serverTimeZone: serverTimeZone(),
  };
}

export function serverTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch { return null; }
}

export function makeGetRecordingSettings({ db = query, baseDir = getRecordingDir } = {}) {
  return async (_req, res) => res.json(await recordingSettingsView({ db, baseDir: baseDir() }));
}

const UPSERT_SETTING = `INSERT INTO system_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;

/** PUT /api/settings/recording { keepDays (1–3650), keepForever, noticeOnMove? } — noticeOnMove left out = unchanged. */
export function makePutRecordingSettings({ db = query, audit = writeAudit, baseDir = getRecordingDir, refresh = requestRecordingRefresh } = {}) {
  return async function putRecordingSettings(req, res) {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    if (b.keepForever !== undefined && typeof b.keepForever !== 'boolean') {
      return res.status(400).json({ error: 'keepForever must be true or false' });
    }
    if (b.noticeOnMove !== undefined && typeof b.noticeOnMove !== 'boolean') {
      return res.status(400).json({ error: 'noticeOnMove must be true or false' });
    }
    let value;
    if (b.keepForever === true) value = 0;
    else {
      const n = Number(b.keepDays);
      if (b.keepDays === null || b.keepDays === undefined || b.keepDays === '' || !Number.isInteger(n) || n < 1 || n > 3650) {
        return res.status(400).json({ error: 'Keep recordings for a whole number of days from 1 to 3650, or choose keep forever' });
      }
      value = n;
    }
    const before = keepDaysOf((await readSetting(db, KEEP_DAYS_KEY)) ?? DEFAULT_KEEP_DAYS);
    await db(UPSERT_SETTING, [KEEP_DAYS_KEY, JSON.stringify(value), staffActor(req).actor]);
    if (before !== value) {
      await audit({ ...staffActor(req), action: 'RECORDING_SETTINGS', entityType: 'setting', entityId: KEEP_DAYS_KEY,
        oldValue: { keep_days: before, keep_forever: before === 0 }, newValue: { keep_days: value, keep_forever: value === 0 } });
    }
    if (typeof b.noticeOnMove === 'boolean') {
      const was = noticeOnMoveOf(await readSetting(db, NOTICE_ON_MOVE_KEY));
      await db(UPSERT_SETTING, [NOTICE_ON_MOVE_KEY, JSON.stringify(b.noticeOnMove), staffActor(req).actor]);
      if (was !== b.noticeOnMove) {
        await audit({ ...staffActor(req), action: 'RECORDING_SETTINGS', entityType: 'setting', entityId: NOTICE_ON_MOVE_KEY,
          oldValue: { notice_on_move: was }, newValue: { notice_on_move: b.noticeOnMove } });
        refresh();     // rewrite the per-queue .rec files (on_move=1|0)
      }
    }
    res.json(await recordingSettingsView({ db, baseDir: baseDir() }));
  };
}

// ── Supervisor queues ─────────────────────────────────────────────────────────

const userIdOf = (req) => {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : null;
};

/** GET /api/users/:id/queues → { queueIds } */
export function makeGetUserQueues({ db = query } = {}) {
  return async function getUserQueues(req, res) {
    const id = userIdOf(req);
    if (!id) return res.status(404).json({ error: 'User not found' });
    const { rows: u } = await db(`SELECT id FROM users WHERE id = $1`, [id]);
    if (!u[0]) return res.status(404).json({ error: 'User not found' });
    const { rows } = await db(`SELECT queue_id FROM supervisor_queues WHERE user_id = $1 ORDER BY queue_id`, [id]);
    res.json({ queueIds: rows.map((r) => Number(r.queue_id)) });
  };
}

/** PUT /api/users/:id/queues { queueIds } — supervisors only (admins see every queue). */
export function makePutUserQueues({ connect = () => pool.connect(), db = query, audit = writeAudit, revoke = revokeSockets } = {}) {
  return async function putUserQueues(req, res) {
    const id = userIdOf(req);
    if (!id) return res.status(404).json({ error: 'User not found' });
    const ids = req.body?.queueIds;
    if (!Array.isArray(ids) || ids.length > 1000
        || !ids.every((x) => Number.isInteger(x) && x > 0 && x <= 2147483647)) {
      return res.status(400).json({ error: 'queueIds must be a list of queue ids' });
    }
    const wanted = [...new Set(ids)];
    const { rows: u } = await db(`SELECT id, username, role FROM users WHERE id = $1`, [id]);
    if (!u[0]) return res.status(404).json({ error: 'User not found' });
    if (u[0].role !== 'supervisor') {
      return res.status(400).json({ error: 'Only supervisors get queues here; admins can play every queue' });
    }
    if (wanted.length) {
      const { rows: q } = await db(`SELECT id FROM queues WHERE id = ANY($1::int[])`, [wanted]);
      if (q.length !== wanted.length) return res.status(400).json({ error: 'One or more queues do not exist' });
    }
    const client = await connect();
    let before, after;
    try {
      await client.query('BEGIN');
      const { rows: prev } = await client.query(
        `SELECT q.id, q.name FROM supervisor_queues sq JOIN queues q ON q.id = sq.queue_id
          WHERE sq.user_id = $1 ORDER BY q.name FOR UPDATE OF sq`, [id]);
      before = prev;
      await client.query(`DELETE FROM supervisor_queues WHERE user_id = $1`, [id]);
      if (wanted.length) {
        await client.query(
          `INSERT INTO supervisor_queues (user_id, queue_id) SELECT $1, unnest($2::int[]) ON CONFLICT DO NOTHING`, [id, wanted]);
      }
      const { rows: now } = await client.query(
        `SELECT q.id, q.name FROM supervisor_queues sq JOIN queues q ON q.id = sq.queue_id
          WHERE sq.user_id = $1 ORDER BY q.name`, [id]);
      after = now;
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally { client.release(); }
    const names = (rows) => rows.map((r) => r.name);
    if (JSON.stringify(names(before)) !== JSON.stringify(names(after))) {
      await audit({ ...staffActor(req), action: 'SUPERVISOR_QUEUES', entityType: 'user', entityId: u[0].username,
        oldValue: { queues: names(before) }, newValue: { queues: names(after) } });
      revoke({ userId: id }, 'queues_changed');   // F-1a D3: live connection re-checks at once
    }
    res.json({ queueIds: after.map((r) => Number(r.id)).sort((a, b) => a - b) });
  };
}
