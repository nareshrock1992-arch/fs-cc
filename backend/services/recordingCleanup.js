import { pool, query } from '../db/pool.js';
import { writeAudit } from './auditService.js';
import { getRecordingDir } from './recordingService.js';
import { recordingStorageFor, recordingKeyOf } from './recordingStorage.js';

// ─────────────────────────────────────────────────────────────────────────────
// M5 — nightly clean-up of old recordings (in-process, no cron needed).
//
// Checks every hour; runs once per day after 02:00 server time (the process time
// zone, TZ; Docker containers are usually UTC — the settings page shows the zone). A PostgreSQL
// advisory lock (own key) makes sure only one backend runs it when there are
// several. Keep period: system_settings.recording_keep_days (0 = keep forever →
// nothing is deleted). Recordings on legal hold are never deleted.
//
// Only regular .wav files inside FS_RECORDING_DIR/cc are deleted (path from the
// database, checked by the storage provider, recordingStorage.js). A file that is already gone marks the
// row deleted. Errors on one file do not stop the run. One RECORDINGS_PURGED
// Activity Log line per run (count + bytes); the last run is kept in
// system_settings.recording_last_cleanup. CN-8: only rows of the configured storage
// (RECORDING_STORAGE) are cleaned up; an unknown storage = no run (reason not_configured).
// ─────────────────────────────────────────────────────────────────────────────

export const CLEANUP_LOCK_KEY = 7842924;     // migrations use 7842910
export const RUN_AFTER_HOUR = 2;
export const CHECK_EVERY_MS = 3600_000;
export const BATCH = 500;
export const KEEP_DAYS_KEY = 'recording_keep_days';
export const LAST_CLEANUP_KEY = 'recording_last_cleanup';
export const DEFAULT_KEEP_DAYS = 90;

const localDay = (d) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

/** Pure: is a run due now? (after 02:00 server time and not yet run today) */
export function cleanupDue(now, lastRunAt) {
  if (now.getHours() < RUN_AFTER_HOUR) return false;
  if (!lastRunAt) return true;
  const last = new Date(lastRunAt);
  return Number.isNaN(last.getTime()) || localDay(last) !== localDay(now);
}

/** keep days from a system_settings JSON value; 0 = forever. */
export function keepDaysOf(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 3650 ? n : DEFAULT_KEEP_DAYS;
}

export async function readSetting(db, key) {
  const { rows } = await db(`SELECT value FROM system_settings WHERE key = $1`, [key]);
  return rows[0] ? rows[0].value : undefined;
}

/**
 * Delete expired recordings once. `db(sql, params)` runs on the client holding the lock.
 * @returns {Promise<{ ran: boolean, reason?: string, deleted?: number, bytes?: number, missing?: number, errors?: number }>}
 */
export async function purgeExpired({ db, baseDir = getRecordingDir(), fsImpl, storage, now = new Date(), audit = writeAudit, log = console }) {
  const keepDays = keepDaysOf(await readSetting(db, KEEP_DAYS_KEY));
  if (keepDays === 0) return { ran: false, reason: 'keep_forever' };
  const store = storage || recordingStorageFor({ baseDir, ...(fsImpl ? { fsImpl } : {}) });
  if (!store.configured) return { ran: false, reason: store.reason || 'no_dir' };
  let deleted = 0, bytes = 0, missing = 0, errors = 0, lastId = 0;
  for (;;) {
    // Only rows kept in THIS storage (CN-8): a row of another storage is never touched here.
    const { rows } = await db(
      `SELECT id, call_uuid, rel_path, object_key, size_bytes FROM call_recordings
        WHERE deleted_at IS NULL AND legal_hold = false AND id > $2
          AND created_at < $3::timestamptz - make_interval(days => $1)
          AND storage = $4
        ORDER BY id LIMIT ${BATCH}`, [keepDays, lastId, now.toISOString(), store.name]);
    if (!rows.length) break;
    for (const r of rows) {
      lastId = Number(r.id);
      try {
        const st = await store.stat(recordingKeyOf(r));
        if (!st.ok && st.reason === 'missing') {
          await db(`UPDATE call_recordings SET deleted_at = now(), delete_reason = 'file_missing' WHERE id = $1 AND deleted_at IS NULL AND legal_hold = false`, [r.id]);
          missing += 1;
          continue;
        }
        if (!st.ok) { errors += 1; log.warn?.(`[recording-cleanup] recording #${r.id} skipped: path not allowed (${st.reason})`); continue; }
        // Hold set in the meantime? Mark first (row lock), then delete the file.
        const { rows: upd } = await db(
          `UPDATE call_recordings SET deleted_at = now(), delete_reason = 'expired'
            WHERE id = $1 AND deleted_at IS NULL AND legal_hold = false RETURNING id`, [r.id]);
        if (!upd[0]) continue;
        // remove() checks the path again (regular .wav inside cc/ only); already gone counts as deleted.
        let rm;
        try { rm = await store.remove(recordingKeyOf(r)); } catch (err) { rm = { ok: false, err }; }
        if (!rm.ok) {
          await db(`UPDATE call_recordings SET deleted_at = NULL, delete_reason = NULL WHERE id = $1`, [r.id]);
          throw rm.err || new Error(`not deleted (${rm.reason})`);
        }
        deleted += 1; bytes += Number(st.size || r.size_bytes || 0);
      } catch (err) {
        errors += 1;
        log.error?.(`[recording-cleanup] recording #${r.id}: ${String(err?.message || err).split('\n')[0]}`);
      }
    }
  }
  const result = { at: now.toISOString(), deleted, bytes, missing, errors, keepDays };
  await db(
    `INSERT INTO system_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, 'cleanup', now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [LAST_CLEANUP_KEY, JSON.stringify({ at: result.at, deleted, bytes })]);
  await audit({ actor: 'system', actorRole: 'system', action: 'RECORDINGS_PURGED', entityType: 'recording',
    entityId: null, newValue: { deleted, bytes, missing, errors, keepDays } });
  log.log?.(`[recording-cleanup] done: ${deleted} deleted (${bytes} bytes), ${missing} already gone, ${errors} errors`);
  return { ran: true, ...result };
}

/**
 * The hourly checker. Dependencies injectable for tests.
 */
export function createCleanupJob({
  connect = () => pool.connect(),
  db = query,
  baseDir = () => getRecordingDir(),
  fsImpl,
  now = () => new Date(),
  audit = writeAudit,
  log = console,
} = {}) {
  let timer = null; let busy = false; let doneDay = null;

  async function tick({ force = false } = {}) {
    if (busy) return { ran: false, reason: 'busy' };
    const t = now();
    if (!force && doneDay === localDay(t)) return { ran: false, reason: 'done_today' };
    if (!force && t.getHours() < RUN_AFTER_HOUR) return { ran: false, reason: 'too_early' };
    busy = true;
    let client;
    let discard = false;     // the session lock could not be given back → do not reuse this connection
    try {
      // Cheap pre-check without the lock: already done today (maybe by another server)?
      const last = await readSetting(db, LAST_CLEANUP_KEY);
      if (!force && !cleanupDue(t, last?.at)) { doneDay = localDay(t); return { ran: false, reason: 'done_today' }; }
      client = await connect();
      const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [CLEANUP_LOCK_KEY]);
      if (!rows[0]?.ok) return { ran: false, reason: 'locked' };
      try {
        const cdb = (sql, p) => client.query(sql, p);
        const again = await readSetting(cdb, LAST_CLEANUP_KEY);
        if (!force && !cleanupDue(t, again?.at)) { doneDay = localDay(t); return { ran: false, reason: 'done_today' }; }
        const r = await purgeExpired({ db: cdb, baseDir: baseDir(), fsImpl, now: t, audit, log });
        doneDay = localDay(t);     // keep forever / no folder: checked again tomorrow
        return r;
      } finally {
        try {
          const { rows: u } = await client.query('SELECT pg_advisory_unlock($1) AS ok', [CLEANUP_LOCK_KEY]);
          if (u?.[0]?.ok !== true) discard = true;
        } catch { discard = true; }
      }
    } catch (err) {
      log.error?.(`[recording-cleanup] ${String(err?.message || err).split('\n')[0]}`);
      return { ran: false, reason: 'error' };
    } finally {
      // A pooled connection that may still hold the advisory lock is closed, not reused:
      // otherwise no backend could run the clean-up until that connection dies.
      if (discard) client?.release?.(true); else client?.release?.();
      busy = false;
    }
  }

  function start({ firstDelayMs = 60_000 } = {}) {
    stop();
    const first = setTimeout(() => { tick().catch(() => {}); }, firstDelayMs);
    first.unref?.();
    timer = setInterval(() => { tick().catch(() => {}); }, CHECK_EVERY_MS);
    timer.unref?.();
    timer.first = first;
  }
  function stop() { if (timer) { clearTimeout(timer.first); clearInterval(timer); timer = null; } }

  return { tick, start, stop };
}

const job = createCleanupJob();
export const startRecordingCleanup = () => job.start();
export const stopRecordingCleanup = () => job.stop();
