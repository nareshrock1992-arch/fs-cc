import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { query } from '../db/pool.js';
import { config } from '../config/index.js';
import { ttsFileName } from './ttsService.js';
import { setRecordingQueues } from './recordingService.js';

// ─────────────────────────────────────────────────────────────────────────────
// M5 recording notice ("this call may be recorded") per queue.
//
// For every active queue with recording on AND a notice, the portal writes a small
// file <CC_HOURS_DIR>/<queue>.rec (same name rule as the .hrs files of cc_hours.lua).
// freeswitch/scripts/cc_consent.lua, placed after cc_hours.lua and before the
// callcenter line, reads it and plays the notice once:
//
//   <action application="lua" data="cc_hours.lua support@default"/>
//   <action application="lua" data="cc_consent.lua support@default"/>
//   <action application="callcenter" data="support@default"/>
//
// File format (key=value per line, the Lua parser must match):
//   version=1
//   queue=<queue name>
//   notice=<tts_<hash>.wav (typed text, Piper) | <name>.wav in <sounds_dir>/cc/>
//   on_move=1|0   play it also to callers moved here from another queue (closed hours,
//                 nobody answered); system setting recording_notice_on_move, default 1.
//                 A file without this line (older portal) counts as 1.
//   end=1
//
// No file → the script does nothing (fail open). The same run also refreshes the
// list of recording queues that the hang-up hook uses (recordingService.js).
// ─────────────────────────────────────────────────────────────────────────────

export const FILE_VERSION = 1;
export const NOTICE_ON_MOVE_KEY = 'recording_notice_on_move';

/** system_settings value → boolean; missing or unreadable = on (callers are told). */
export const noticeOnMoveOf = (value) => !(value === false || value === 'false' || value === 0);
export const DEBOUNCE_MS = 1000;

/** File name for a queue's notice file (byte rule of queueFileName / cc_consent.lua). */
export function recordingFileName(queue) {
  let s = '';
  for (const b of Buffer.from(String(queue ?? ''), 'utf8')) {
    const c = String.fromCharCode(b);
    s += /[A-Za-z0-9_.@-]/.test(c) ? c : '_';
  }
  return `${s}.rec`;
}

const oneLine = (v) => String(v ?? '').replace(/[\r\n]/g, '_');

/** The sound the notice plays: typed text wins over a recorded file. '' = none. */
export function noticeSound(row, ttsName = ttsFileName) {
  if (row?.recording_notice_text) return ttsName(row.recording_notice_text);
  return row?.recording_notice_file || '';
}

export function renderRecordingFile(queueName, row, ttsName = ttsFileName, { onMove = true } = {}) {
  return `${[
    `version=${FILE_VERSION}`,
    `queue=${oneLine(queueName)}`,
    `notice=${oneLine(noticeSound(row, ttsName))}`,
    `on_move=${onMove ? 1 : 0}`,
    'end=1',
  ].join('\n')}\n`;
}

async function loadNoticeOnMove() {
  const { rows } = await query(`SELECT value FROM system_settings WHERE key = $1`, [NOTICE_ON_MOVE_KEY]);
  return noticeOnMoveOf(rows[0]?.value);
}

async function loadRecordingQueues() {
  const { rows } = await query(
    `SELECT name, recording_notice_text, recording_notice_file FROM queues
      WHERE active = true AND recording_enabled = true ORDER BY name`);
  return rows;
}

async function writeAtomic(dir, name, body) {
  const final = path.join(dir, name);
  const tmp = path.join(dir, `.${name}.${process.pid}.${Date.now()}.tmp`);
  try {
    await fsp.writeFile(tmp, body, { encoding: 'utf8', mode: 0o644 });
    await fsp.chmod(tmp, 0o644);
    await fsp.rename(tmp, final);
  } catch (err) {
    await fsp.unlink(tmp).catch(() => {});
    throw err;
  }
}

/** A writer bound to a folder (tests pass their own). */
export function createRecordingFileWriter({
  getDir = () => config.hours?.dir,
  loadQueues = loadRecordingQueues,
  loadOnMove = loadNoticeOnMove,
  onQueues = setRecordingQueues,
  ttsName = (t) => ttsFileName(t),
  log = console,
  debounceMs = DEBOUNCE_MS,
} = {}) {
  const status = { enabled: Boolean(getDir()), ok: false, last_written_at: null, files: 0, error: null };
  let running = null; let again = false; let timer = null;

  async function runOnce() {
    let rows;
    try { rows = await loadQueues(); onQueues(rows.map((r) => r.name)); } catch (err) {
      Object.assign(status, { ok: false, error: `Recording queues could not be read (${String(err?.message || err).split('\n')[0].slice(0, 200)}).` });
      log.error?.(`[recording] ${status.error}`);
      return;
    }
    const dir = getDir();
    status.enabled = Boolean(dir);
    if (!dir) return;
    try {
      let onMove = true;
      try { onMove = await loadOnMove(); } catch { onMove = true; }   // unreadable setting: callers are told
      const wanted = new Set();
      for (const r of rows) {
        if (!noticeSound(r, ttsName)) continue;            // recording without a notice: no file
        const name = recordingFileName(r.name);
        wanted.add(name);
        await writeAtomic(dir, name, renderRecordingFile(r.name, r, ttsName, { onMove }));
      }
      for (const ent of await fsp.readdir(dir, { withFileTypes: true })) {
        if (ent.isFile() && ent.name.endsWith('.rec') && !wanted.has(ent.name)) await fsp.unlink(path.join(dir, ent.name));
      }
      Object.assign(status, { ok: true, last_written_at: new Date().toISOString(), files: wanted.size, error: null });
    } catch (err) {
      const msg = `The recording notice files could not be written (${String(err?.message || err).split('\n')[0].slice(0, 200)}).`;
      Object.assign(status, { ok: false, error: msg });
      log.error?.(`[recording] ${msg}`);
    }
  }

  function writeAll() {
    if (running) { again = true; return running; }
    running = (async () => { do { again = false; await runOnce(); } while (again); })()
      .finally(() => { running = null; });
    return running;
  }

  function requestRefresh() {
    try {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; writeAll().catch(() => {}); }, debounceMs);
      timer.unref?.();
    } catch (err) { log.error?.(`[recording] refresh could not be scheduled: ${err?.message}`); }
  }

  function getStatus() { status.enabled = Boolean(getDir()); return { ...status }; }

  return { writeAll, requestRefresh, getStatus };
}

const writer = createRecordingFileWriter();
export const writeRecordingFiles = () => writer.writeAll();
export const requestRecordingRefresh = () => writer.requestRefresh();
export const getRecordingFileStatus = () => writer.getStatus();
