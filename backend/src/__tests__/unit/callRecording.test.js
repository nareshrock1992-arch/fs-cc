/**
 * M5 call recording (backend + FreeSWITCH script).
 *  - queue export: unchanged (byte-identical) with recording off, template with recording on; options; drift
 *  - path guard (../, symlink, non-wav, folder, missing), wav length, finding + storing a recording
 *  - HTTP Range (206 / 416), stream / download over real HTTP, audit once per ticket
 *  - play tickets: expiry, scope (call, kind), sliding limit
 *  - access matrix: admin / supervisor with and without the queue / agent token
 *  - clean-up on a temp folder: hold kept, outside the folder untouched, keep forever = nothing
 *  - notice file writer + the REAL freeswitch/scripts/cc_consent.lua (fengari) with a fake FreeSWITCH
 *  - call history recording object + hasRecording filter, settings and supervisor queues validation
 *
 * Run: cd backend && npx vitest run src/__tests__/unit/callRecording.test.js
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { promises as fsp, readFileSync, writeFileSync, mkdirSync, symlinkSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import fengari from 'fengari';
import express from 'express';
import jwt from 'jsonwebtoken';

vi.mock('../../../db/pool.js', () => ({ query: vi.fn(), pool: { connect: vi.fn() } }));
vi.mock('../../../services/eslService.js', async (orig) => ({ ...(await orig()), eslApi: vi.fn() }));

const { query } = await import('../../../db/pool.js');
const opts = await import('../../../services/queueOptions.js');
const rs = await import('../../../services/recordingService.js');
const st = await import('../../../services/recordingStorage.js');
const rfs = await import('../../../services/recordingFileService.js');
const cleanup = await import('../../../services/recordingCleanup.js');
const ctl = await import('../../../controllers/recordingsController.js');
const { queueDrift } = await import('../../../services/eslService.js');
const { generateCallcenterXml } = await import('../../../utils/queueXml.js');
const { supervisorCallHistory } = await import('../../../controllers/historyController.js');
const { requireAuth, JWT_SECRET } = await import('../../../middleware/auth.js');
const { asyncHandler } = await import('../../../utils/asyncHandler.js');
const { ttsFileName } = await import('../../../services/ttsService.js');
const { checkRecording } = await import('../../../services/systemHealthService.js');

const U1 = '0b6f8c1e-1d2a-4c3b-9e8f-7a6b5c4d3e2f';   // call uuid (mod_callcenter member uuid)
const CH1 = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';  // caller channel uuid (calls.vdn)
const U2 = '11111111-2222-4333-8444-555555555555';
const quiet = { log: () => {}, warn: () => {}, error: () => {} };

/** A small but valid 8 kHz 16-bit mono wav of `seconds` (+ odd extra bytes). */
function wav(seconds = 3, extra = 0) {
  const data = Buffer.alloc(16000 * seconds + extra, 1);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(8000, 24); h.writeUInt32LE(16000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

let TMP;
beforeAll(async () => { TMP = await fsp.mkdtemp(path.join(os.tmpdir(), 'fscc-rec-')); });
afterAll(async () => { await fsp.rm(TMP, { recursive: true, force: true }); });
async function recDir(name) {
  const base = path.join(TMP, name);
  await fsp.mkdir(path.join(base, 'cc'), { recursive: true });
  return base;
}

// ── Queue export ─────────────────────────────────────────────────────────────
// Param lines main 9f1984c9 wrote for this queue (snapshot taken from the old code).
const ROW = { name: 'sales@default', strategy: 'ring-progressively', moh_sound: 'local_stream://moh', max_wait_time: 120,
  max_wait_time_w_no_agent: 30, max_queue_size: 20, agent_no_answer_status: 'On Break', announce_sound: 'cc/hold.wav',
  announce_frequency: 30, record_template: '/rec/${uuid}.wav', time_base_score: 'system', max_wait_time_no_agent_reached: 5,
  tier_rules_apply: true, tier_rule_wait_second: 300, tier_rule_wait_multiply_level: false, tier_rule_no_agent_no_wait: true,
  discard_abandoned_after: 60, abandoned_resume_allowed: false, ring_progressively_delay: 10, skip_agents_with_external_calls: true };
const P = (n, v) => `      <param name="${n}"${' '.repeat(Math.max(1, 34 - n.length))}value="${v}"/>`;
const OLD_LINES = [
  P('strategy', 'ring-progressively'), P('moh-sound', 'local_stream://moh'), P('announce-sound', 'cc/hold.wav'),
  P('announce-frequency', '30'), P('record-template', '/rec/${uuid}.wav'), P('time-base-score', 'system'),
  P('max-wait-time', '120'), P('max-wait-time-with-no-agent', '30'), P('max-wait-time-with-no-agent-time-reached', '5'),
  P('max-queue-size', '20'), P('tier-rules-apply', 'true'), P('tier-rule-wait-second', '300'),
  P('tier-rule-wait-multiply-level', 'false'), P('tier-rule-no-agent-no-wait', 'true'), P('discard-abandoned-after', '60'),
  P('abandoned-resume-allowed', 'false'), P('agent-no-answer-status', 'On Break'),
  P('skip-agents-with-external-calls', 'true'), P('ring-progressively-delay', '10'),
];

describe('queue export (record-template)', () => {
  it('recording off: exactly the lines the previous version wrote (manual template kept)', () => {
    expect(opts.queueParamLines(ROW)).toEqual(OLD_LINES);
    expect(opts.queueParamLines({ ...ROW, recording_enabled: false, recording_notice_text: 'Hi', recording_notice_file: 'n.wav' })).toEqual(OLD_LINES);
  });
  it('recording on: the portal template replaces the manual one', () => {
    const lines = opts.queueParamLines({ ...ROW, recording_enabled: true });
    expect(lines.filter((l) => l.includes('record-template'))).toEqual([P('record-template', '$${recordings_dir}/cc/${uuid}.wav')]);
    expect(lines.length).toBe(OLD_LINES.length);
    const noManual = opts.queueParamLines({ ...ROW, record_template: null, recording_enabled: true });
    expect(noManual).toContain(P('record-template', '$${recordings_dir}/cc/${uuid}.wav'));
    expect(opts.queueParamLines({ ...ROW, record_template: null })).not.toContain(P('record-template', '$${recordings_dir}/cc/${uuid}.wav'));
  });
  it('whole callcenter.conf.xml is byte-identical for existing queues after the migration (recording off)', async () => {
    const agents = [{ agent_id: 'a1', fs_agent_type: 'callback', contact: 'user/1001', wrap_up_time: 10, max_no_answer: 3,
      reject_delay_time: 2, busy_delay_time: 60, no_answer_delay_time: 10 }];
    const tiers = [{ agent_id: 'a1', queue_name: 'sales@default', level: 1, position: 1 }];
    const run = async (row) => {
      query.mockReset();
      query.mockResolvedValueOnce({ rows: [row] }).mockResolvedValueOnce({ rows: agents }).mockResolvedValueOnce({ rows: tiers });
      return generateCallcenterXml();
    };
    const before = await run(ROW);                                        // row as an old database returns it
    const after = await run({ ...ROW, recording_enabled: false, recording_notice_text: null, recording_notice_file: null });
    expect(after).toBe(before);
    expect(before).toContain(OLD_LINES.join('\n'));
    const on = await run({ ...ROW, recording_enabled: true });
    expect(on).not.toBe(before);
    expect(on).toContain('value="$${recordings_dir}/cc/${uuid}.wav"');
  });
  it('validates the new queue fields (API names)', () => {
    expect(opts.validateQueueOptions({ recordingEnabled: true, recordingNoticeText: '  This call may  be recorded. ', recordingNoticeFile: 'notice_1.wav' }))
      .toEqual({ values: { recording_enabled: true, recording_notice_text: 'This call may be recorded.', recording_notice_file: 'notice_1.wav' }, errors: [] });
    expect(opts.validateQueueOptions({ recordingNoticeText: '', recordingNoticeFile: '' }).values)
      .toEqual({ recording_notice_text: null, recording_notice_file: null });
    const e = (b) => opts.validateQueueOptions(b).errors.join(' | ');
    expect(e({ recordingEnabled: 'yes' })).toMatch(/true or false/);
    expect(e({ recordingNoticeFile: '../x.wav' })).toMatch(/sound file name/);
    expect(e({ recordingNoticeFile: 'x.mp3' })).toMatch(/sound file name/);
    expect(e({ recordingNoticeText: 'x'.repeat(301) })).toMatch(/at most 300/);
    expect(e({ recordingNoticeText: 'Hi <script>' })).toMatch(/Recording notice text/);
    expect(e({ recordingNoticeText: 'Caller {n}' })).toMatch(/\{n\}/);
  });
  it('queues API: camelCase in (empty = null), snake_case columns out', async () => {
    const { updateQueue } = await import('../../../controllers/queuesController.js');
    query.mockReset();
    query.mockImplementation(async (sql, p) => {
      if (/UPDATE queues SET/.test(sql)) {
        expect(sql).toMatch(/recording_enabled = \$\d+/);
        expect(sql).toMatch(/recording_notice_text = \$\d+/);
        expect(sql).toMatch(/recording_notice_file = \$\d+/);
        expect(p.slice(8)).toEqual([true, null, null]);
        return { rows: [{ name: 'sales@default', recording_enabled: true, recording_notice_text: null, recording_notice_file: null,
          previous_values: { name: 'sales@default', recording_enabled: false } }] };
      }
      return { rows: [] };
    });
    const r = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await updateQueue({ params: { queueName: 'sales@default' }, body: { recordingEnabled: true, recordingNoticeText: '', recordingNoticeFile: '' },
      user: { username: 'boss', role: 'admin' } }, r);
    expect(r.code).toBe(200);
    expect(r.body).toMatchObject({ recording_enabled: true, recording_notice_text: null, recording_notice_file: null });
    query.mockReset();
  });
  it('drift: recording on matches the template FreeSWITCH shows with the folder filled in', () => {
    const db = { ...ROW, recording_enabled: true };
    const fsRow = { strategy: 'ring-progressively', moh_sound: 'local_stream://moh', max_wait_time: '120', max_wait_time_with_no_agent: '30',
      agent_no_answer_status: 'On Break', record_template: '/var/lib/freeswitch/recordings/cc/${uuid}.wav' };
    expect(queueDrift(db, fsRow).filter((d) => d.field === 'record_template')).toEqual([]);
    expect(queueDrift(db, { ...fsRow, record_template: '/rec/${uuid}.wav' }).map((d) => d.field)).toContain('record_template');
    expect(queueDrift({ ...ROW, recording_enabled: false }, { ...fsRow, record_template: '/rec/${uuid}.wav' })
      .filter((d) => d.field === 'record_template')).toEqual([]);
  });
});

// ── Path guard, wav length, finding the file ─────────────────────────────────
describe('path guard', () => {
  it('only regular .wav files directly inside <dir>/cc', async () => {
    const base = await recDir('guard');
    writeFileSync(path.join(base, 'cc', `${U1}.wav`), wav(1));
    writeFileSync(path.join(base, 'outside.wav'), wav(1));
    writeFileSync(path.join(base, 'cc', 'a.mp3'), 'x');
    mkdirSync(path.join(base, 'cc', `${U2}.wav`));                          // a folder named like a recording
    const ok = await st.checkRecordingPath(`cc/${U1}.wav`, { baseDir: base });
    expect(ok).toMatchObject({ ok: true, size: wav(1).length });
    for (const bad of ['../outside.wav', 'cc/../outside.wav', 'cc/../../etc/passwd', '/etc/passwd', 'cc/a.mp3',
      `cc/${U1}.WAV`, `cc/sub/${U1}.wav`, `cc\\..\\outside.wav`, '', null, `cc/${U2}.wav`]) {
      const r = await st.checkRecordingPath(bad, { baseDir: base });
      expect(r.ok, String(bad)).toBe(false);
      expect(r.reason, String(bad)).toBe('unsafe');
    }
    expect(await st.checkRecordingPath(`cc/${CH1}.wav`, { baseDir: base })).toEqual({ ok: false, reason: 'missing' });
    expect(await st.checkRecordingPath(`cc/${U1}.wav`, { baseDir: null })).toEqual({ ok: false, reason: 'no_dir' });
  });
  it.skipIf(process.platform === 'win32')('a symlink inside cc is refused (also when it points to a wav)', async () => {
    const base = await recDir('guard-link');
    writeFileSync(path.join(base, 'secret.wav'), wav(1));
    symlinkSync(path.join(base, 'secret.wav'), path.join(base, 'cc', `${U1}.wav`));
    expect(await st.checkRecordingPath(`cc/${U1}.wav`, { baseDir: base })).toEqual({ ok: false, reason: 'unsafe' });
  });
  it('wav length from the header, or from the size when the header is wrong', () => {
    const w = wav(7);
    expect(rs.wavDurationSeconds(w.subarray(0, 4096), w.length)).toBe(7);
    const broken = Buffer.from(w); broken.writeUInt32LE(0, 40);            // data size 0 (call ended abruptly)
    expect(rs.wavDurationSeconds(broken.subarray(0, 4096), broken.length)).toBe(7);
    expect(rs.wavDurationSeconds(Buffer.from('not a wav'), 16000 * 5 + 44)).toBe(5);
  });
  it('a header cut off inside the fmt byte rate is not read past its end (size-based length)', () => {
    const w = wav(3);
    for (const cut of [28, 30, 31]) expect(rs.wavDurationSeconds(w.subarray(0, cut), w.length), String(cut)).toBe(3);
    const odd = Buffer.from(w); odd.writeUInt32LE(32000, 28);                // a full fmt chunk is still read
    expect(rs.wavDurationSeconds(odd.subarray(0, 4096), odd.length)).toBe(2); // 48000 data bytes / 32000 per second
  });
});

describe('finding and storing a recording after hang-up', () => {
  const db = (calls, existing = false) => vi.fn(async (sql) => {
    if (/FROM calls c LEFT JOIN queues q/.test(sql)) return { rows: calls.map((c) => ({ recording_now: true, ...c, has_row: existing })) };
    if (/INSERT INTO call_recordings/.test(sql)) return { rows: [], rowCount: 1 };
    return { rows: [] };
  });
  it('stores size, length and sha256 of <dir>/cc/<channel uuid>.wav; ON CONFLICT DO NOTHING', async () => {
    const base = await recDir('find');
    const w = wav(4); writeFileSync(path.join(base, 'cc', `${CH1}.wav`), w);
    const d = db([{ call_uuid: U1, vdn: CH1, queue_name: 'sales@default' }]);
    expect(await rs.findAndStoreRecording(CH1, { db: d, baseDir: base, log: quiet })).toEqual({ stored: true, callUuid: U1 });
    const ins = d.mock.calls.find(([s]) => /INSERT INTO call_recordings/.test(s));
    expect(ins[0]).toMatch(/ON CONFLICT \(call_uuid\) DO NOTHING/);
    expect(ins[1]).toEqual([U1, 'sales@default', `cc/${CH1}.wav`, w.length, 4, crypto.createHash('sha256').update(w).digest('hex'), 'local']);
    expect(ins[0]).toMatch(/storage, object_key\)\s+VALUES \(\$1,\$2,\$3,\$4,\$5,\$6,\$7,\$3\)/);    // CN-8: row remembers storage + key
  });
  it('also finds a file named after the call uuid', async () => {
    const base = await recDir('find2');
    writeFileSync(path.join(base, 'cc', `${U1}.wav`), wav(2));
    const d = db([{ call_uuid: U1, vdn: CH1, queue_name: 'q' }]);
    expect((await rs.findAndStoreRecording(U1, { db: d, baseDir: base, log: quiet })).stored).toBe(true);
  });
  it('no row when: bad uuid, no folder, unknown call, row exists, no file, empty file', async () => {
    const base = await recDir('find3');
    writeFileSync(path.join(base, 'cc', `${CH1}.wav`), Buffer.alloc(44));
    const call = [{ call_uuid: U1, vdn: CH1, queue_name: 'q' }];
    const r = (uuid, d, b = base) => rs.findAndStoreRecording(uuid, { db: d, baseDir: b, log: quiet });
    expect((await r('../../etc/passwd', db(call))).reason).toBe('bad_uuid');
    expect((await r(CH1, db(call), null)).reason).toBe('no_dir');
    expect((await r(CH1, db([]))).reason).toBe('unknown_call');
    expect((await r(CH1, db(call, true))).reason).toBe('exists');
    expect((await r(CH1, db(call))).reason).toBe('empty');
    expect(await r(U2, db([{ call_uuid: U2, vdn: U2, queue_name: 'q' }]))).toEqual({ stored: false, reason: 'no_file', callUuid: U2, retry: true });
    expect((await r(U2, db([{ call_uuid: U2, vdn: U2, queue_name: 'q', recording_now: false }]))).retry).toBe(false);
    const failing = vi.fn(async () => { throw new Error('db down'); });
    expect((await r(CH1, failing)).reason).toBe('error');
  });
  it('recording turned off during the call: the file of a known call still gets its row', async () => {
    const base = await recDir('find-off');
    writeFileSync(path.join(base, 'cc', `${CH1}.wav`), wav(2));
    const d = db([{ call_uuid: U1, vdn: CH1, queue_name: 'sales@default', recording_now: false }]);
    expect(await rs.findAndStoreRecording(CH1, { db: d, baseDir: base, log: quiet })).toEqual({ stored: true, callUuid: U1 });
    const [sql] = d.mock.calls[0];
    expect(sql).not.toMatch(/recording_enabled = true/);                     // the switch NOW does not decide
  });
  it('no queue records any more: the hang-up hook looks for cc/<uuid>.wav only, and stores it when it is there', async () => {
    const { config } = await import('../../../config/index.js');
    const base = await recDir('hook-off');
    const prev = config.recordings; config.recordings = { dir: base };
    const tick = () => new Promise((r) => setTimeout(r, 20));
    try {
      rs.setRecordingQueues([]);
      const timers = [];
      const timer = (fn, ms) => { timers.push({ fn, ms }); return null; };
      const find = vi.fn(async () => ({ stored: true }));
      rs.noteCallEnded(U2, { find, timer }); await tick();
      expect(timers).toEqual([]);                                             // no file: no database work at all
      writeFileSync(path.join(base, 'cc', `${CH1}.wav`), wav(1));
      expect(rs.noteCallEnded(CH1, { find, timer })).toBe(true); await tick();
      expect(timers.map((t) => t.ms)).toEqual([rs.RETRY_DELAYS_MS[0]]);
      timers.shift().fn(); await tick();
      expect(find).toHaveBeenCalledWith(CH1);
      const lookOnce = vi.fn(async () => ({ stored: false, reason: 'no_file', retry: false }));
      rs.setRecordingQueues(['q']);
      expect(rs.noteCallEnded(U1, { find: lookOnce, timer })).toBe(true);
      timers.shift().fn(); await tick();
      expect(timers).toEqual([]);                                             // queue not recording now: no retries
    } finally { config.recordings = prev; rs.setRecordingQueues(null); }
  });
  it('hang-up hook never blocks: schedules in the background, de-duplicates, retries while the file is missing', async () => {
    const { config } = await import('../../../config/index.js');
    const prev = config.recordings; config.recordings = { dir: '/rec' };
    try {
      rs.setRecordingQueues(['q']);
      const timers = [];
      const timer = (fn, ms) => { timers.push({ fn, ms }); return null; };
      const results = [{ reason: 'no_file' }, { stored: true }];
      const find2 = vi.fn(async () => results.shift());
      expect(rs.noteCallEnded('not-a-uuid', { find: find2, timer })).toBe(false);
      expect(rs.noteCallEnded(CH1, { find: find2, timer })).toBe(true);
      expect(rs.noteCallEnded(CH1, { find: find2, timer })).toBe(false);      // hang-up + RECORD_STOP: once
      expect(find2).not.toHaveBeenCalled();                                     // nothing ran synchronously
      timers.shift().fn(); await new Promise((r) => setImmediate(r));
      expect(timers.map((t) => t.ms)).toEqual([rs.RETRY_DELAYS_MS[1]]);         // file not there yet: retry later
      timers.shift().fn(); await new Promise((r) => setImmediate(r));
      expect(find2).toHaveBeenCalledTimes(2);
      expect(rs.noteCallEnded(CH1, { find: find2, timer })).toBe(true);       // done → a later event may check again
    } finally { config.recordings = prev; rs.setRecordingQueues(null); }
  });
});

// ── Range ────────────────────────────────────────────────────────────────────
describe('parseRange', () => {
  it('single ranges, suffix, open end; junk and multi-range = whole file; past the end = 416', () => {
    expect(rs.parseRange('bytes=0-99', 1000)).toEqual({ start: 0, end: 99 });
    expect(rs.parseRange('bytes=500-', 1000)).toEqual({ start: 500, end: 999 });
    expect(rs.parseRange('bytes=-100', 1000)).toEqual({ start: 900, end: 999 });
    expect(rs.parseRange('bytes=-5000', 1000)).toEqual({ start: 0, end: 999 });
    expect(rs.parseRange('bytes=900-5000', 1000)).toEqual({ start: 900, end: 999 });
    expect(rs.parseRange(undefined, 1000)).toBeNull();
    expect(rs.parseRange('items=0-1', 1000)).toBeNull();
    expect(rs.parseRange('bytes=0-1,5-6', 1000)).toBeNull();
    expect(rs.parseRange('bytes=5-1', 1000)).toBeNull();
    expect(rs.parseRange('bytes=-', 1000)).toBeNull();
    expect(rs.parseRange('bytes=1000-', 1000)).toBe('unsatisfiable');
    expect(rs.parseRange('bytes=2000-3000', 1000)).toBe('unsatisfiable');
    expect(rs.parseRange('bytes=-0', 1000)).toBe('unsatisfiable');
  });
});

// ── Tickets ──────────────────────────────────────────────────────────────────
describe('play tickets', () => {
  it('stream: scoped to call and kind; first use within 60 s, then valid for the listen window (length + 10 min)', () => {
    let t = 0;
    const s = rs.createRecordingTicketStore({ now: () => t });
    const k = s.issue({ callUuid: U1, userId: 7, kind: 'stream', durationSec: 120 });
    expect(k).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s.use(k, { callUuid: U2, kind: 'stream' })).toBeNull();          // other call
    expect(s.use(k, { callUuid: U1, kind: 'download' })).toBeNull();        // stream ticket cannot download
    expect(s.use('nope', { callUuid: U1, kind: 'stream' })).toBeNull();
    t = 59_000; expect(s.use(k, { callUuid: U1.toUpperCase(), kind: 'stream' })).toMatchObject({ userId: 7 });
    t = 59_000 + 120_000 + 600_000 - 1;                                       // seeking 12 minutes later: same URL works
    expect(s.use(k, { callUuid: U1, kind: 'stream' })).not.toBeNull();
    t = 59_000 + 120_000 + 600_000;
    expect(s.use(k, { callUuid: U1, kind: 'stream' })).toBeNull();          // listen window over
    const unused = s.issue({ callUuid: U1, userId: 7 });
    t += 60_001; expect(s.use(unused, { callUuid: U1, kind: 'stream' })).toBeNull();   // not used within 60 s
    expect(rs.listenWindowMs(10 * 3600)).toBe(rs.TICKET_MAX_LIFE_MS);       // at most 4 h
    expect(() => s.issue({ callUuid: 'x', userId: 1 })).toThrow();
  });
  it('download: single use, 60 s', () => {
    let t = 0;
    const s = rs.createRecordingTicketStore({ now: () => t });
    const k = s.issue({ callUuid: U1, userId: 1, kind: 'download' });
    t = 30_000; expect(s.use(k, { callUuid: U1, kind: 'download' })).not.toBeNull();
    expect(s.use(k, { callUuid: U1, kind: 'download' })).toBeNull();
    const k2 = s.issue({ callUuid: U1, userId: 1, kind: 'download' });
    t += 60_001; expect(s.use(k2, { callUuid: U1, kind: 'download' })).toBeNull();
  });
  it('at most 20 live tickets per user', () => {
    const s = rs.createRecordingTicketStore();
    const first = s.issue({ callUuid: U1, userId: 1 });
    for (let i = 0; i < 20; i++) s.issue({ callUuid: U1, userId: 1 });
    expect(s.use(first, { callUuid: U1, kind: 'stream' })).toBeNull();
    expect(s.size()).toBe(20);
  });
});

// ── Access matrix + HTTP (ticket → stream / download, Range, audit) ─────────
// 0d: the user rows also answer the sign-in check (open session); play tickets carry the sid.
const OPEN_S = { state: 'open', expiresAt: new Date(Date.now() + 3600_000).toISOString() };
const USERS = { 1: { id: 1, username: 'boss', role: 'admin', session: OPEN_S }, 2: { id: 2, username: 'sam', role: 'supervisor', session: OPEN_S },
  3: { id: 3, username: 'sue', role: 'supervisor', session: OPEN_S } };
function accessDb({ base, recs, sq = [[2, 'sales@default']] }) {
  return vi.fn(async (sql, p) => {
    if (/FROM users WHERE id = \$1/.test(sql)) return { rows: USERS[p[0]] ? [USERS[p[0]]] : [] };
    if (/FROM login_sessions/.test(sql)) return { rows: p[0] === '11111111-1111-4111-8111-111111111111' ? [{ x: 1 }] : [] };
    if (/FROM call_recordings r JOIN calls c/.test(sql)) return { rows: recs.filter((r) => r.call_uuid === p[0]) };
    if (/FROM supervisor_queues sq JOIN queues q/.test(sql)) return { rows: sq.some(([u, q]) => u === p[0] && q === p[1]) ? [{ x: 1 }] : [] };
    if (/UPDATE call_recordings SET legal_hold/.test(sql)) {
      const r = recs.find((x) => Number(x.id) === Number(p[0])); r.legal_hold = p[1];
      return { rows: [{ id: r.id, duration_s: r.duration_s, size_bytes: r.size_bytes, legal_hold: r.legal_hold, deleted_at: r.deleted_at }] };
    }
    throw new Error(`unexpected SQL ${sql}`);
  });
}

describe('access matrix and the play / download API', () => {
  let server, port, base, w, recs, audit, tickets, clock, db;
  const req = (p, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const buf = Buffer.concat(chunks); let json = null; try { json = JSON.parse(buf.toString()); } catch { /* binary */ }
        resolve({ status: res.statusCode, headers: res.headers, buf, json }); });
    });
    r.on('error', reject); if (body) r.write(JSON.stringify(body)); r.end();
  });
  const tok = (u) => `Bearer ${jwt.sign({ sid: '11111111-1111-4111-8111-111111111111', ...u }, JWT_SECRET)}`;

  beforeAll(async () => {
    base = await recDir('api');
    w = wav(2, 1);
    writeFileSync(path.join(base, 'cc', `${CH1}.wav`), w);
    recs = [
      { id: 5, call_uuid: U1, queue_name: 'sales@default', rel_path: `cc/${CH1}.wav`, size_bytes: w.length, duration_s: 2,
        sha256: crypto.createHash('sha256').update(w).digest('hex'), legal_hold: false, deleted_at: null, end_time: new Date() },
      { id: 6, call_uuid: U2, queue_name: 'sales@default', rel_path: `cc/${U2}.wav`, size_bytes: 9, duration_s: 0,
        sha256: null, legal_hold: false, deleted_at: null, end_time: null },               // call still running
    ];
    audit = vi.fn(async () => 1);
    clock = 1_000_000;
    tickets = rs.createRecordingTicketStore({ now: () => clock });
    db = accessDb({ base, recs });
    // F-1a D3: requireAuth reads the signed-in user from the database (db/pool query) on
    // every request — answer it from the same users as the recordings access checks.
    query.mockImplementation((sql, p) => db(sql, p));
    const deps = { db, tickets: () => tickets, audit, baseDir: () => base };
    const app = express();
    app.use(express.json());
    const r = express.Router();
    r.post('/:callUuid/ticket', requireAuth, asyncHandler(ctl.makeIssueTicket(deps)));
    r.put('/:callUuid/hold', requireAuth, asyncHandler(ctl.makeSetHold(deps)));
    r.get('/:callUuid/stream', asyncHandler(ctl.makeServe('stream', deps)));
    r.get('/:callUuid/download', asyncHandler(ctl.makeServe('download', deps)));
    app.use('/api/recordings', r);
    app.use((err, _q, res, _n) => res.status(500).json({ error: err.message }));
    server = app.listen(0, '127.0.0.1');
    await new Promise((ok) => server.once('listening', ok));
    port = server.address().port;
  });
  afterAll(() => server?.close());
  beforeEach(() => audit.mockClear());

  const ticket = async (user, body = {}) => req(`/api/recordings/${U1}/ticket`, { method: 'POST', headers: { authorization: tok(user) }, body });

  it('admin: ticket → full file 200, no-store, audio/wav; Range → 206; past the end → 416', async () => {
    const t = await ticket(USERS[1]);
    expect(t.status).toBe(200);
    expect(Object.keys(t.json)).toEqual(['url']);
    expect(t.json.url).toMatch(new RegExp(`^/api/recordings/${U1}/stream\\?t=[A-Za-z0-9_-]+$`));
    const full = await req(t.json.url);
    expect(full.status).toBe(200);
    expect(full.headers['content-type']).toBe('audio/wav');
    expect(full.headers['cache-control']).toBe('no-store');
    expect(full.headers['accept-ranges']).toBe('bytes');
    expect(full.buf.equals(w)).toBe(true);
    const part = await req(t.json.url, { headers: { range: 'bytes=10-19' } });
    expect(part.status).toBe(206);
    expect(part.headers['content-range']).toBe(`bytes 10-19/${w.length}`);
    expect(part.buf.equals(w.subarray(10, 20))).toBe(true);
    const tail = await req(t.json.url, { headers: { range: 'bytes=-5' } });
    expect(tail.buf.equals(w.subarray(w.length - 5))).toBe(true);
    const past = await req(t.json.url, { headers: { range: `bytes=${w.length}-` } });
    expect(past.status).toBe(416);
    expect(past.headers['content-range']).toBe(`bytes */${w.length}`);
    expect(audit).toHaveBeenCalledTimes(1);                                   // once per ticket, not per seek
    expect(audit.mock.calls[0][0]).toMatchObject({ actor: 'boss', action: 'RECORDING_PLAYED', entityType: 'recording', entityId: U1 });
    expect(JSON.stringify(audit.mock.calls)).not.toContain(base);             // no paths in the log
    clock += 5 * 60_000;                                                      // paused, then seeks again: same URL
    expect((await req(t.json.url, { headers: { range: 'bytes=20-29' } })).status).toBe(206);
    expect(audit).toHaveBeenCalledTimes(1);
    const again = await ticket(USERS[1]);
    await req(again.json.url, { headers: { range: 'bytes=0-1' } });
    expect(audit).toHaveBeenCalledTimes(2);                                   // a new listen = a new line
  });
  it('download: admins only, attachment with X-Content-SHA256, RECORDING_DOWNLOADED', async () => {
    const t = await ticket(USERS[1], { download: true });
    expect(t.json.url).toContain('/download?t=');
    const d = await req(t.json.url);
    expect(d.status).toBe(200);
    expect(d.headers['content-disposition']).toBe(`attachment; filename="recording-${U1}.wav"`);
    expect(d.headers['x-content-sha256']).toBe(recs[0].sha256);
    expect(audit.mock.calls[0][0]).toMatchObject({ action: 'RECORDING_DOWNLOADED' });
    expect((await req(t.json.url)).status).toBe(404);                         // download ticket: single use
    const stream = await ticket(USERS[1]);                                    // a play ticket cannot download
    expect((await req(stream.json.url.replace('/stream?', '/download?'))).status).toBe(404);
    expect((await ticket(USERS[2], { download: true })).status).toBe(404);   // supervisor: no download
  });
  it('supervisor with the queue: plays; without the queue: 404; agent token: refused', async () => {
    const t = await ticket(USERS[2]);
    expect(t.status).toBe(200);
    expect((await req(t.json.url, { headers: { range: 'bytes=0-3' } })).status).toBe(206);
    expect((await ticket(USERS[3])).status).toBe(404);
    // deleted user: since F-1a (D3) refused by requireAuth before the handler (was 404 from the handler)
    const gone = await ticket({ id: 99, username: 'gone', role: 'admin' });
    expect(gone.status).toBe(401);
    expect(gone.json.code).toBe('session_revoked');
    const agent = await ticket({ role: 'agent', agentId: 'agent_1001' });
    expect(agent.status).toBe(403);
    expect(agent.json.error).toMatch(/Agent tokens/);
    expect((await req(`/api/recordings/${U1}/ticket`, { method: 'POST' })).status).toBe(401);
  });
  it('access is checked again on every request (queue taken away → 404)', async () => {
    const t = await ticket(USERS[2]);
    const sq = [];
    db.mockImplementation(accessDb({ base, recs, sq }).getMockImplementation());
    expect((await req(t.json.url)).status).toBe(404);
    db.mockImplementation(accessDb({ base, recs }).getMockImplementation());
  });
  it('404 for: running call, unknown / bad uuid, missing or expired ticket, other call', async () => {
    expect((await req(`/api/recordings/${U2}/ticket`, { method: 'POST', headers: { authorization: tok(USERS[1]) }, body: {} })).status).toBe(404);
    expect((await req('/api/recordings/..%2F..%2Fetc/ticket', { method: 'POST', headers: { authorization: tok(USERS[1]) }, body: {} })).status).toBe(404);
    const t = await ticket(USERS[1]);
    expect((await req(`/api/recordings/${U1}/stream`)).status).toBe(404);
    expect((await req(t.json.url.replace(U1, U2))).status).toBe(404);
    clock += 61_000;
    expect((await req(t.json.url)).status).toBe(404);
  });
  it('response already gone: the file handle is closed, nothing is piped, no audit line', async () => {
    const { EventEmitter } = await import('node:events');
    const opened = [];
    const open = async (full) => { const r = await st.openRecording(full); const c = vi.spyOn(r.fh, 'close'); opened.push(c); return r; };
    const serve = ctl.makeServe('stream', { db, tickets: () => tickets, audit, baseDir: () => base, open });
    const fakeRes = (destroyed) => Object.assign(new EventEmitter(), { destroyed, headers: {}, code: null,
      set(k, v) { this.headers[k] = v; return this; }, status(c) { this.code = c; return this; },
      json: vi.fn(), end: vi.fn(), write: vi.fn(), destroy: vi.fn() });
    const tk = () => tickets.issue({ callUuid: U1, userId: 1, kind: 'stream', durationSec: 2, sid: '11111111-1111-4111-8111-111111111111' });

    const res1 = fakeRes(true);
    await serve({ params: { callUuid: U1 }, query: { t: tk() }, headers: {} }, res1);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toHaveBeenCalledTimes(1);
    expect(res1.write).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();

    // The listener leaves while the audit line is written: closed once, not piped.
    const res2 = fakeRes(false);
    const slowAudit = vi.fn(async () => { res2.destroyed = true; res2.emit('close'); return 1; });
    const serve2 = ctl.makeServe('stream', { db, tickets: () => tickets, audit: slowAudit, baseDir: () => base, open });
    await serve2({ params: { callUuid: U1 }, query: { t: tk() }, headers: {} }, res2);
    expect(slowAudit).toHaveBeenCalledTimes(1);
    expect(opened[1]).toHaveBeenCalledTimes(1);
    expect(res2.write).not.toHaveBeenCalled();
  });
  it('listener aborts in the middle of a download: the file handle is closed', async () => {
    const closes = [];
    const open = async (full) => { const r = await st.openRecording(full); closes.push(vi.spyOn(r.fh, 'close')); return r; };
    const app2 = express();
    app2.get('/s/:callUuid', asyncHandler(ctl.makeServe('stream', { db, tickets: () => tickets, audit, baseDir: () => base, open })));
    const srv = app2.listen(0, '127.0.0.1'); await new Promise((ok) => srv.once('listening', ok));
    try {
      const t = tickets.issue({ callUuid: U1, userId: 1, kind: 'stream', durationSec: 2, sid: '11111111-1111-4111-8111-111111111111' });
      await new Promise((resolve) => {
        const r = http.get({ host: '127.0.0.1', port: srv.address().port, path: `/s/${U1}?t=${t}` }, (res) => {
          res.once('data', () => { r.destroy(); resolve(); });
        });
        r.on('error', () => resolve());
      });
      for (let i = 0; i < 50 && !(closes[0]?.mock.calls.length); i++) await new Promise((ok) => setTimeout(ok, 10));
      expect(closes[0]).toHaveBeenCalled();                                    // (Node may close it from the stream too; a second close is harmless)
    } finally { srv.close(); }
  });
  it('a row whose path is not allowed is never served', async () => {
    const prev = recs[0].rel_path;
    recs[0].rel_path = '../outside.wav';
    try { const t = await ticket(USERS[1]); expect((await req(t.json.url)).status).toBe(404); }
    finally { recs[0].rel_path = prev; }
  });
  it('legal hold: admins (audited), supervisors 404, boolean only', async () => {
    const put = (u, body) => req(`/api/recordings/${U1}/hold`, { method: 'PUT', headers: { authorization: tok(u) }, body });
    const r = await put(USERS[1], { legalHold: true });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ id: 5, durationSec: 2, sizeBytes: w.length, legalHold: true, deleted: false });
    expect(audit.mock.calls[0][0]).toMatchObject({ action: 'RECORDING_HOLD', newValue: { legal_hold: true } });
    expect((await put(USERS[2], { legalHold: false })).status).toBe(404);
    expect((await put(USERS[1], { legalHold: 'yes' })).status).toBe(400);
    await put(USERS[1], { legalHold: true });
    expect(audit).toHaveBeenCalledTimes(1);                                   // no change, no line
    await put(USERS[1], { legalHold: false });
  });
});

// ── Clean-up ─────────────────────────────────────────────────────────────────
function cleanupDb(rows, settings = {}) {
  const store = { recording_keep_days: 1, ...settings };
  const fn = vi.fn(async (sql, p) => {
    if (/SELECT value FROM system_settings/.test(sql)) return { rows: p[0] in store ? [{ value: store[p[0]] }] : [] };
    if (/INSERT INTO system_settings/.test(sql)) { store[p[0]] = JSON.parse(p[1]); return { rows: [] }; }
    if (/SELECT id, call_uuid, rel_path, object_key, size_bytes FROM call_recordings/.test(sql)) {
      const [days, lastId, nowIso] = p;
      const cut = new Date(nowIso).getTime() - days * 86400_000;
      return { rows: rows.filter((r) => !r.deleted_at && !r.legal_hold && r.id > lastId && r.created_at.getTime() < cut)
        .sort((a, b) => a.id - b.id).slice(0, cleanup.BATCH) };
    }
    if (/UPDATE call_recordings SET deleted_at = now\(\)/.test(sql)) {
      const r = rows.find((x) => x.id === p[0] && !x.deleted_at && !x.legal_hold);
      if (!r) return { rows: [] };
      r.deleted_at = new Date(); r.delete_reason = /file_missing/.test(sql) ? 'file_missing' : 'expired';
      return { rows: [{ id: r.id }] };
    }
    if (/SET deleted_at = NULL/.test(sql)) { const r = rows.find((x) => x.id === p[0]); r.deleted_at = null; r.delete_reason = null; return { rows: [] }; }
    throw new Error(`unexpected SQL ${sql}`);
  });
  fn.store = store;
  return fn;
}

describe('clean-up job', () => {
  const NOW = new Date('2026-12-12T03:00:00');
  const old = new Date(NOW.getTime() - 3 * 86400_000);
  const fresh = new Date(NOW.getTime() - 3600_000);
  const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

  it('deletes expired files inside cc, keeps held and new ones, marks missing files, never touches anything outside', async () => {
    const base = await recDir('clean');
    const mk = (n, size = 1) => { writeFileSync(path.join(base, 'cc', `${uuid(n)}.wav`), wav(size)); return wav(size).length; };
    const rows = [
      { id: 1, call_uuid: uuid(1), rel_path: `cc/${uuid(1)}.wav`, size_bytes: mk(1), created_at: old, legal_hold: false },
      { id: 2, call_uuid: uuid(2), rel_path: `cc/${uuid(2)}.wav`, size_bytes: mk(2), created_at: old, legal_hold: true },   // hold
      { id: 3, call_uuid: uuid(3), rel_path: `cc/${uuid(3)}.wav`, size_bytes: mk(3), created_at: fresh, legal_hold: false }, // new
      { id: 4, call_uuid: uuid(4), rel_path: `cc/${uuid(4)}.wav`, size_bytes: 100, created_at: old, legal_hold: false },     // file gone
      { id: 5, call_uuid: uuid(5), rel_path: '../outside.wav', size_bytes: 5, created_at: old, legal_hold: false },          // bad path
    ];
    writeFileSync(path.join(base, 'outside.wav'), 'keep me');
    writeFileSync(path.join(base, 'cc', 'not-a-recording.txt'), 'keep me');
    if (process.platform !== 'win32') {
      writeFileSync(path.join(base, 'target.wav'), 'keep me');
      symlinkSync(path.join(base, 'target.wav'), path.join(base, 'cc', `${uuid(6)}.wav`));
      rows.push({ id: 6, call_uuid: uuid(6), rel_path: `cc/${uuid(6)}.wav`, size_bytes: 7, created_at: old, legal_hold: false });
    }
    const db = cleanupDb(rows);
    const audit = vi.fn(async () => 1);
    const r = await cleanup.purgeExpired({ db, baseDir: base, now: NOW, audit, log: quiet });
    expect(r).toMatchObject({ ran: true, deleted: 1, bytes: rows[0].size_bytes, missing: 1, keepDays: 1 });
    expect(existsSync(path.join(base, 'cc', `${uuid(1)}.wav`))).toBe(false);
    expect(existsSync(path.join(base, 'cc', `${uuid(2)}.wav`))).toBe(true);
    expect(existsSync(path.join(base, 'cc', `${uuid(3)}.wav`))).toBe(true);
    expect(readFileSync(path.join(base, 'outside.wav'), 'utf8')).toBe('keep me');
    expect(readFileSync(path.join(base, 'cc', 'not-a-recording.txt'), 'utf8')).toBe('keep me');
    if (process.platform !== 'win32') expect(readFileSync(path.join(base, 'target.wav'), 'utf8')).toBe('keep me');
    expect(rows.map((x) => x.delete_reason ?? null)).toEqual(['expired', null, null, 'file_missing', null, ...(rows[5] ? [null] : [])]);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit.mock.calls[0][0]).toMatchObject({ actor: 'system', action: 'RECORDINGS_PURGED',
      newValue: { deleted: 1, bytes: rows[0].size_bytes, missing: 1 } });
    expect(db.store.recording_last_cleanup).toEqual({ at: NOW.toISOString(), deleted: 1, bytes: rows[0].size_bytes });
  });
  it('keep forever (0): nothing deleted, no audit line', async () => {
    const base = await recDir('forever');
    writeFileSync(path.join(base, 'cc', `${uuid(1)}.wav`), wav(1));
    const rows = [{ id: 1, call_uuid: uuid(1), rel_path: `cc/${uuid(1)}.wav`, size_bytes: 1, created_at: new Date(0), legal_hold: false }];
    const audit = vi.fn();
    const r = await cleanup.purgeExpired({ db: cleanupDb(rows, { recording_keep_days: 0 }), baseDir: base, now: NOW, audit, log: quiet });
    expect(r).toEqual({ ran: false, reason: 'keep_forever' });
    expect(existsSync(path.join(base, 'cc', `${uuid(1)}.wav`))).toBe(true);
    expect(audit).not.toHaveBeenCalled();
  });
  it('one file failing does not stop the run', async () => {
    const base = await recDir('errs');
    const rows = [1, 2].map((n) => { writeFileSync(path.join(base, 'cc', `${uuid(n)}.wav`), wav(1));
      return { id: n, call_uuid: uuid(n), rel_path: `cc/${uuid(n)}.wav`, size_bytes: 1, created_at: old, legal_hold: false }; });
    const fsImpl = { ...fsp, realpath: fsp.realpath, lstat: fsp.lstat,
      unlink: vi.fn(async (p) => { if (p.includes(uuid(1))) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); return fsp.unlink(p); }) };
    const r = await cleanup.purgeExpired({ db: cleanupDb(rows), baseDir: base, now: NOW, fsImpl, audit: vi.fn(), log: quiet });
    expect(r).toMatchObject({ deleted: 1, errors: 1 });
    expect(rows[0].deleted_at).toBeNull();                                    // could not delete → row stays
    expect(rows[1].delete_reason).toBe('expired');
  });
  it('schedule: after 02:00 once a day, with its own advisory lock', async () => {
    expect(cleanup.cleanupDue(new Date('2026-12-12T01:59:00'), null)).toBe(false);
    expect(cleanup.cleanupDue(new Date('2026-12-12T02:00:00'), null)).toBe(true);
    expect(cleanup.cleanupDue(new Date('2026-12-12T09:00:00'), new Date('2026-12-12T02:01:00').toISOString())).toBe(false);
    expect(cleanup.cleanupDue(new Date('2026-12-13T02:30:00'), new Date('2026-12-12T02:01:00').toISOString())).toBe(true);

    const rows = [];
    const db = cleanupDb(rows);
    const lockCalls = [];
    let lockFree = false;
    const client = { query: vi.fn(async (sql, p) => {
      if (/pg_try_advisory_lock/.test(sql)) { lockCalls.push(p[0]); return { rows: [{ ok: lockFree }] }; }
      if (/pg_advisory_unlock/.test(sql)) return { rows: [{ ok: true }] };
      return db(sql, p);
    }), release: vi.fn() };
    let now = new Date('2026-12-12T01:00:00');
    const job = cleanup.createCleanupJob({ connect: async () => client, db, baseDir: () => TMP, now: () => now, audit: vi.fn(), log: quiet });
    expect(await job.tick()).toEqual({ ran: false, reason: 'too_early' });
    now = new Date('2026-12-12T02:05:00');
    expect(await job.tick()).toEqual({ ran: false, reason: 'locked' });     // another server runs it
    expect(lockCalls).toEqual([cleanup.CLEANUP_LOCK_KEY]);
    expect(client.release).toHaveBeenCalledTimes(1);
    lockFree = true;
    expect((await job.tick()).ran).toBe(true);
    expect(await job.tick()).toEqual({ ran: false, reason: 'done_today' });
    expect(client.release.mock.calls.every((c) => c.length === 0)).toBe(true);   // unlocked fine: connection reused
  });
  it('unlock fails → the connection is closed (release(true)), never handed back holding the lock', async () => {
    for (const unlock of [async () => { throw new Error('connection lost'); }, async () => ({ rows: [{ ok: false }] })]) {
      const db = cleanupDb([]);
      const client = { query: vi.fn(async (sql, p) => {
        if (/pg_try_advisory_lock/.test(sql)) return { rows: [{ ok: true }] };
        if (/pg_advisory_unlock/.test(sql)) return unlock();
        return db(sql, p);
      }), release: vi.fn() };
      const job = cleanup.createCleanupJob({ connect: async () => client, db, baseDir: () => TMP,
        now: () => new Date('2026-12-12T03:00:00'), audit: vi.fn(), log: quiet });
      expect((await job.tick()).ran).toBe(true);
      expect(client.release).toHaveBeenCalledTimes(1);
      expect(client.release).toHaveBeenCalledWith(true);
    }
  });
});

// ── Notice file writer + cc_consent.lua ──────────────────────────────────────
describe('recording notice files', () => {
  it('file name rule = hours files; typed text wins over the file', () => {
    expect(rfs.recordingFileName('support@default')).toBe('support@default.rec');
    expect(rfs.recordingFileName('a b/ü')).toBe('a_b___.rec');
    const tts = (t) => `tts_${t.length}.wav`;
    expect(rfs.renderRecordingFile('q@d', { recording_notice_text: 'Recorded.', recording_notice_file: 'n.wav' }, tts))
      .toBe('version=1\nqueue=q@d\nnotice=tts_9.wav\non_move=1\nend=1\n');
    expect(rfs.renderRecordingFile('q@d', { recording_notice_file: 'n.wav' }, tts)).toBe('version=1\nqueue=q@d\nnotice=n.wav\non_move=1\nend=1\n');
    expect(rfs.renderRecordingFile('q@d', { recording_notice_file: 'n.wav' }, tts, { onMove: false })).toContain('\non_move=0\n');
    for (const v of [undefined, null, true, 'true', 1]) expect(rfs.noticeOnMoveOf(v), String(v)).toBe(true);
    for (const v of [false, 'false', 0]) expect(rfs.noticeOnMoveOf(v), String(v)).toBe(false);
  });
  it('writes files for recording queues with a notice, removes stale .rec only, updates the recording queue list', async () => {
    const dir = path.join(TMP, 'hours'); await fsp.mkdir(dir, { recursive: true });
    writeFileSync(path.join(dir, 'old@default.rec'), 'x');
    writeFileSync(path.join(dir, 'old@default.hrs'), 'x');
    const onQueues = vi.fn();
    const w = rfs.createRecordingFileWriter({ getDir: () => dir, onQueues, log: quiet, ttsName: () => 'tts_abc.wav', loadOnMove: async () => true,
      loadQueues: async () => [{ name: 'a@default', recording_notice_text: 'Recorded.' }, { name: 'b@default', recording_notice_file: 'n.wav' },
        { name: 'c@default' }] });
    await w.writeAll();
    expect((await fsp.readdir(dir)).sort()).toEqual(['a@default.rec', 'b@default.rec', 'old@default.hrs']);
    expect(readFileSync(path.join(dir, 'a@default.rec'), 'utf8')).toBe('version=1\nqueue=a@default\nnotice=tts_abc.wav\non_move=1\nend=1\n');
    expect(onQueues).toHaveBeenCalledWith(['a@default', 'b@default', 'c@default']);
    expect(w.getStatus()).toMatchObject({ ok: true, files: 2 });
  });
  it('admin switch off → on_move=0 in every file; unreadable setting → on (callers are told)', async () => {
    const dir = path.join(TMP, 'hours-move'); await fsp.mkdir(dir, { recursive: true });
    const loadQueues = async () => [{ name: 'a@default', recording_notice_file: 'n.wav' }];
    await rfs.createRecordingFileWriter({ getDir: () => dir, onQueues: () => {}, log: quiet, loadQueues, loadOnMove: async () => false }).writeAll();
    expect(readFileSync(path.join(dir, 'a@default.rec'), 'utf8')).toContain('\non_move=0\n');
    await rfs.createRecordingFileWriter({ getDir: () => dir, onQueues: () => {}, log: quiet, loadQueues,
      loadOnMove: async () => { throw new Error('db down'); } }).writeAll();
    expect(readFileSync(path.join(dir, 'a@default.rec'), 'utf8')).toContain('\non_move=1\n');
  });
  it('without CC_HOURS_DIR: no files, but the recording queue list is still kept', async () => {
    const onQueues = vi.fn();
    const w = rfs.createRecordingFileWriter({ getDir: () => null, onQueues, log: quiet, loadQueues: async () => [{ name: 'a' }] });
    await w.writeAll();
    expect(onQueues).toHaveBeenCalledWith(['a']);
    expect(w.getStatus().enabled).toBe(false);
  });
});

const { lua, lauxlib, lualib, to_luastring } = fengari;
const LUA_SRC = readFileSync(fileURLToPath(new URL('../../../../freeswitch/scripts/cc_consent.lua', import.meta.url)), 'utf8');
const toLua = (v) => {
  if (v === null || v === undefined) return 'nil';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'string') return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`;
  return `{${Object.entries(v).map(([k, x]) => `[${toLua(k)}]=${toLua(x)}`).join(',')}}`;
};
function luaState(prelude = '') {
  const L = lauxlib.luaL_newstate();
  lualib.luaL_openlibs(L);
  const run = (code, name) => {
    if (lauxlib.luaL_loadbuffer(L, to_luastring(code), null, to_luastring(name)) !== lua.LUA_OK
      || lua.lua_pcall(L, 0, 0, 0) !== lua.LUA_OK) throw new Error(`Lua: ${lua.lua_tojsstring(L, -1)}`);
  };
  if (prelude) run(prelude, '=prelude');
  run(LUA_SRC, '@cc_consent.lua');
  const callStr = (fn, ...args) => {
    lua.lua_getglobal(L, to_luastring(fn));
    for (const a of args) lua.lua_pushstring(L, to_luastring(a));
    if (lua.lua_pcall(L, args.length, 2, 0) !== lua.LUA_OK) throw new Error(`Lua: ${lua.lua_tojsstring(L, -1)}`);
    const v = lua.lua_isnil(L, -2) ? null : lua.lua_tojsstring(L, -2);
    const why = lua.lua_isnil(L, -1) ? null : lua.lua_tojsstring(L, -1);
    lua.lua_pop(L, 2);
    return [v, why];
  };
  return { callStr };
}

describe('cc_consent.lua', () => {
  const lib = () => luaState('CC_CONSENT_AS_LIBRARY = true');
  it('file name equals the JS rule; parses what the backend writes', () => {
    const L = lib();
    for (const q of ['support@default', 'a b/ü', 'x.y-z_1@d']) expect(L.callStr('cc_consent_file_name', q)[0]).toBe(rfs.recordingFileName(q));
    expect(L.callStr('cc_consent_parse', rfs.renderRecordingFile('q', { recording_notice_text: 'Hi.' }, () => 'tts_0123abc.wav'))[0]).toBe('tts_0123abc.wav');
    expect(L.callStr('cc_consent_parse', 'version=1\nnotice=../x.wav\nend=1\n')).toEqual([null, 'bad_notice']);
    expect(L.callStr('cc_consent_parse', 'version=1\nnotice=\nend=1\n')).toEqual([null, 'no_notice']);
    expect(L.callStr('cc_consent_parse', 'version=1\nnotice=a.wav\n')).toEqual([null, 'no_end']);
    expect(L.callStr('cc_consent_parse', 'version=2\nnotice=a.wav\nend=1\n')).toEqual([null, 'bad_version']);
    expect(L.callStr('cc_consent_parse', '')).toEqual([null, 'no_file']);
  });

  const DIR = '/var/lib/fs/cc-hours';
  const SOUNDS = '/snd';
  const REC = `${DIR}/support@default.rec`;
  function runCall({ notice = 'tts_abc.wav', globals = {}, files = null, answered = false, ready = true, vars = {}, failAnswer = false,
    args = ['support@default'], onMove = null } = {}) {
    const f = files ?? { [REC]: `version=1\nqueue=support@default\nnotice=${notice}\n${onMove === null ? '' : `on_move=${onMove}\n`}end=1\n`,
      [`${DIR}/sounds/tts_abc.wav`]: 'x', [`${SOUNDS}/cc/notice.wav`]: 'x' };
    const prelude = `
      CALLS = {}
      local G, FILES = ${toLua({ cc_hours_dir: DIR, sounds_dir: SOUNDS, ...globals })}, ${toLua(f)}
      VARS = ${toLua({ caller_id_number: '5551234', ...vars })}
      local ANSWERED = ${answered}
      local function rec(s) CALLS[#CALLS + 1] = s end
      io = { open = function(p) local t = FILES[p]; if t == nil then return nil end
        return { read = function() return t end, close = function() end } end }
      freeswitch = {
        getGlobalVariable = function(k) return G[k] end,
        consoleLog = function(level, msg) rec("log:" .. level .. ":" .. string.gsub(msg, "\\n$", "")) end,
      }
      session = {
        ready = function() return ${ready} end,
        answered = function() return ANSWERED end,
        answer = function() ${failAnswer ? 'error("boom")' : ''} ANSWERED = true; rec("answer") end,
        sleep = function(_, ms) rec("sleep:" .. ms) end,
        getVariable = function(_, k) return VARS[k] end,
        setVariable = function(_, k, v) VARS[k] = v; rec("set:" .. k .. "=" .. v) end,
        streamFile = function(_, file) rec("play:" .. file) end,
      }
      argv = { ${args.map(toLua).join(', ')} }`;
    const L = lauxlib.luaL_newstate();
    lualib.luaL_openlibs(L);
    for (const [code, name] of [[prelude, '=prelude'], [LUA_SRC, '@cc_consent.lua'], ['OUT = table.concat(CALLS, "\\n")', '=out']]) {
      if (lauxlib.luaL_loadbuffer(L, to_luastring(code), null, to_luastring(name)) !== lua.LUA_OK
        || lua.lua_pcall(L, 0, 0, 0) !== lua.LUA_OK) throw new Error(`Lua: ${lua.lua_tojsstring(L, -1)}`);
    }
    lua.lua_getglobal(L, to_luastring('OUT'));
    const out = lua.lua_tojsstring(L, -1);
    return out ? out.split('\n') : [];
  }
  const noLogs = (c) => c.filter((l) => !l.startsWith('log:'));

  it('typed notice: answers, then plays the Piper file from <hours>/sounds once', () => {
    expect(runCall()).toEqual(['answer', 'sleep:300', 'set:cc_consent_played=true', `play:${DIR}/sounds/tts_abc.wav`]);
  });
  it('recorded notice from <sounds_dir>/cc; already answered → no second answer', () => {
    expect(runCall({ notice: 'notice.wav', answered: true })).toEqual(['set:cc_consent_played=true', `play:${SOUNDS}/cc/notice.wav`]);
  });
  it('fail open: kill switch, no file, bad file, missing sound, already played, caller gone, error', () => {
    expect(runCall({ globals: { CC_CONSENT_ENFORCE: 'false' } })).toEqual([]);
    expect(runCall({ files: {} })).toEqual([]);
    expect(noLogs(runCall({ files: { [REC]: 'garbage' } }))).toEqual([]);
    expect(noLogs(runCall({ notice: 'missing.wav' }))).toEqual([]);
    expect(runCall({ vars: { cc_consent_played: 'true' } })).toEqual([]);
    expect(runCall({ ready: false })).toEqual([]);
    const err = runCall({ failAnswer: true });
    expect(noLogs(err)).toEqual([]);
    expect(err.join('\n')).toMatch(/\[cc_consent\] queue=support@default error/);
  });
  it('moved caller (2nd arg "moved"): plays unless the admin switch wrote on_move=0; old files count as on', () => {
    const played = ['answer', 'sleep:300', 'set:cc_consent_played=true', `play:${DIR}/sounds/tts_abc.wav`];
    expect(runCall({ args: ['support@default', 'moved'] })).toEqual(played);                 // file without on_move
    expect(runCall({ args: ['support@default', 'moved'], onMove: 1 })).toEqual(played);
    expect(noLogs(runCall({ args: ['support@default', 'moved'], onMove: 0 }))).toEqual([]);   // switch off: nothing
    expect(runCall({ onMove: 0 })).toEqual(played);                                           // not moved: always
    expect(runCall({ args: ['support@default', 'moved'], vars: { cc_consent_played: 'true' } })).toEqual([]);   // once per call
    const L = lib();
    expect(L.callStr('cc_consent_parse', 'version=1\nnotice=a.wav\non_move=0\nend=1\n')).toEqual(['a.wav', null]);
  });
  it('never logs the caller number', () => {
    const all = [runCall({ files: { [REC]: 'garbage' } }), runCall({ notice: 'missing.wav' }), runCall({ failAnswer: true })].flat().join('\n');
    expect(all).not.toContain('5551234');
  });
});

// ── Call History, settings, supervisor queues, system health ────────────────
describe('call history: recording object and hasRecording filter', () => {
  const res = () => ({ body: null, json(b) { this.body = b; return this; }, status(c) { this.code = c; return this; } });
  beforeEach(() => query.mockReset());
  it('adds recording (or null) without changing the other fields; count query keeps its parameters', async () => {
    query.mockResolvedValueOnce({ rows: [{ total: 2 }] }).mockResolvedValueOnce({ rows: [
      { call_uuid: U1, ani: '100', queue_name: 'sales@default', recording: { id: 5, duration_s: 2, size_bytes: 32045, legal_hold: false, deleted_at: null } },
      { call_uuid: U2, ani: '101', queue_name: 'x', recording: null },
    ] });
    const r = res();
    await supervisorCallHistory({ query: { queue: 'sales@default' }, user: { id: 2, role: 'supervisor' } }, r);
    // QM1 adds a `quality` object per row (these mock rows are not answered calls).
    const notAnswered = { evaluation: null, canEvaluate: false, reason: 'not_answered' };
    expect(r.body.data).toEqual([
      { call_uuid: U1, ani: '100', queue_name: 'sales@default', recording: { id: 5, durationSec: 2, sizeBytes: 32045, legalHold: false, deleted: false }, quality: notAnswered },
      { call_uuid: U2, ani: '101', queue_name: 'x', recording: null, quality: notAnswered },
    ]);
    const [countSql, countParams] = query.mock.calls[0];
    expect(countSql).not.toMatch(/call_recordings/);
    expect(countParams).toEqual(['sales@default']);
    const [listSql, listParams] = query.mock.calls[1];
    expect(listSql).toMatch(/LEFT JOIN call_recordings rec ON rec.call_uuid = c.call_uuid/);
    expect(listSql).toMatch(/supervisor_queues/);
    expect(listParams).toEqual(['sales@default', false, 2, 2, 50, 0]);
    const maxRef = Math.max(...[...listSql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
    expect(maxRef).toBe(listParams.length);
  });
  it('hasRecording=1: only live recordings the user may play; admin flag true', async () => {
    query.mockResolvedValue({ rows: [{ total: 0 }] });
    await supervisorCallHistory({ query: { hasRecording: '1' }, user: { id: 1, role: 'admin' } }, res());
    const [countSql, countParams] = query.mock.calls[0];
    expect(countSql).toMatch(/rec\.id IS NOT NULL AND rec\.deleted_at IS NULL/);
    expect(countParams).toEqual([true, 0]);
    expect(Math.max(...[...countSql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])))).toBe(2);
  });
});

describe('settings and supervisor queues', () => {
  const res = () => ({ code: 200, body: null, json(b) { this.body = b; return this; }, status(c) { this.code = c; return this; } });
  const sdb = (store = { recording_keep_days: 90 }) => vi.fn(async (sql, p) => {
    if (/SELECT value FROM system_settings/.test(sql)) return { rows: p[0] in store ? [{ value: store[p[0]] }] : [] };
    if (/INSERT INTO system_settings/.test(sql)) { store[p[0]] = JSON.parse(p[1]); return { rows: [] }; }
    if (/FROM queues WHERE recording_enabled/.test(sql)) return { rows: [{ name: 'sales@default' }] };
    if (/FROM call_recordings WHERE deleted_at IS NULL/.test(sql)) return { rows: [{ n: 3, bytes: '4096' }] };
    throw new Error(sql);
  });
  it('GET shape; PUT validates 1–3650 or keep forever, audits a change', async () => {
    const base = await recDir('settings');
    const store = { recording_keep_days: 90, recording_last_cleanup: { at: '2026-12-12T02:00:00.000Z', deleted: 4, bytes: 100 } };
    const db = sdb(store); const audit = vi.fn();
    const r = res();
    await ctl.makeGetRecordingSettings({ db, baseDir: () => base })({}, r);
    expect(r.body).toEqual({ keepDays: 90, keepForever: false, noticeOnMove: true, queuesRecording: ['sales@default'], count: 3, bytes: 4096,
      lastCleanup: { at: '2026-12-12T02:00:00.000Z', deleted: 4, bytes: 100 }, folderReadable: true,
      storage: { name: 'local', configured: true, location: "this server's disk" },    // CN-8
      serverTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    const refresh = vi.fn();
    const put = ctl.makePutRecordingSettings({ db, audit, baseDir: () => null, refresh });
    for (const bad of [{ keepDays: 0 }, { keepDays: 3651 }, { keepDays: 1.5 }, {}, { keepForever: 'yes' }, { keepDays: 30, noticeOnMove: 'no' }]) {
      const x = res(); await put({ body: bad, user: { username: 'boss', role: 'admin' } }, x); expect(x.code, JSON.stringify(bad)).toBe(400);
    }
    const ok = res(); await put({ body: { keepForever: true }, user: { username: 'boss', role: 'admin' } }, ok);
    expect(store.recording_keep_days).toBe(0);
    expect(ok.body).toMatchObject({ keepForever: true, keepDays: 90, folderReadable: false });
    expect(audit.mock.calls[0][0]).toMatchObject({ action: 'RECORDING_SETTINGS', oldValue: { keep_days: 90 }, newValue: { keep_days: 0, keep_forever: true } });
    const d = res(); await put({ body: { keepDays: 30, keepForever: false }, user: { username: 'boss', role: 'admin' } }, d);
    expect(store.recording_keep_days).toBe(30);
    expect(d.body.keepDays).toBe(30);
    expect(refresh).not.toHaveBeenCalled();                                  // noticeOnMove left out = unchanged
    expect('recording_notice_on_move' in store).toBe(false);
    audit.mockClear();
    const n = res(); await put({ body: { keepDays: 30, noticeOnMove: false }, user: { username: 'boss', role: 'admin' } }, n);
    expect(store.recording_notice_on_move).toBe(false);
    expect(n.body.noticeOnMove).toBe(false);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit.mock.calls[0][0]).toMatchObject({ action: 'RECORDING_SETTINGS', entityId: 'recording_notice_on_move',
      oldValue: { notice_on_move: true }, newValue: { notice_on_move: false } });
    expect(refresh).toHaveBeenCalledTimes(1);                                // .rec files rewritten
    const same = res(); await put({ body: { keepDays: 30, noticeOnMove: false }, user: { username: 'boss', role: 'admin' } }, same);
    expect(audit).toHaveBeenCalledTimes(1);                                  // no change, no line
    expect(refresh).toHaveBeenCalledTimes(1);
  });
  it('supervisor queues: supervisors only, existing queue ids, replaced in one transaction, audited', async () => {
    const users = { 2: { id: 2, username: 'sam', role: 'supervisor' }, 1: { id: 1, username: 'boss', role: 'admin' } };
    const db = vi.fn(async (sql, p) => {
      if (/FROM users WHERE id/.test(sql)) return { rows: users[p[0]] ? [users[p[0]]] : [] };
      if (/FROM queues WHERE id = ANY/.test(sql)) return { rows: p[0].filter((x) => x < 100).map((id) => ({ id })) };
      throw new Error(sql);
    });
    let current = [{ id: 1, name: 'a@d' }];
    const client = { query: vi.fn(async (sql, p) => {
      if (/^SELECT q.id, q.name/.test(sql.trim())) return { rows: current };
      if (/^INSERT INTO supervisor_queues/.test(sql)) { current = p[1].map((id) => ({ id, name: `q${id}` })); return { rows: [] }; }
      return { rows: [] };
    }), release: vi.fn() };
    const audit = vi.fn();
    const put = ctl.makePutUserQueues({ db, connect: async () => client, audit });
    const call = async (id, body) => { const r = res(); await put({ params: { id: String(id) }, body, user: { username: 'boss', role: 'admin' } }, r); return r; };
    expect((await call(2, { queueIds: 'x' })).code).toBe(400);
    expect((await call(2, { queueIds: [1, -1] })).code).toBe(400);
    expect((await call(2, { queueIds: [1, 500] })).code).toBe(400);              // unknown queue
    expect((await call(1, { queueIds: [1] })).code).toBe(400);                   // admins see every queue
    expect((await call(9, { queueIds: [] })).code).toBe(404);
    const ok = await call(2, { queueIds: [3, 2, 3] });
    expect(ok.body).toEqual({ queueIds: [2, 3] });
    expect(client.query.mock.calls.map(([s]) => s.trim().split(/\s+/)[0])).toEqual(['BEGIN', 'SELECT', 'DELETE', 'INSERT', 'SELECT', 'COMMIT']);
    expect(audit.mock.calls[0][0]).toMatchObject({ action: 'SUPERVISOR_QUEUES', entityId: 'sam', oldValue: { queues: ['a@d'] } });
    const get = ctl.makeGetUserQueues({ db: vi.fn(async (sql) => (/FROM users/.test(sql) ? { rows: [{ id: 2 }] } : { rows: [{ queue_id: 2 }, { queue_id: 3 }] })) });
    const g = res(); await get({ params: { id: '2' } }, g);
    expect(g.body).toEqual({ queueIds: [2, 3] });
  });
});

describe('system health: call recording row', () => {
  const cfg = (over = {}) => ({ recordings: { dir: null }, hours: { dir: null }, piper: { url: null }, ...over });
  const q = (rows) => async () => ({ rows });
  it('off without recording queues; bad without the folder setting; warn when the notice cannot be played', async () => {
    expect((await checkRecording({ config: cfg(), query: q([{ '?column?': 1 }]), env: {} })).status).toBe('off');
    expect((await checkRecording({ config: cfg(), query: q([{ name: 'sales@default' }]), env: {} })).status).toBe('bad');
    const base = await recDir('health');
    const hours = path.join(TMP, 'health-hours'); await fsp.mkdir(path.join(hours, 'sounds'), { recursive: true });
    const config = cfg({ recordings: { dir: base }, hours: { dir: hours }, piper: { url: 'http://piper:5000', voice: 'v', sampleRate: 8000 } });
    const rows = [{ name: 'sales@default', recording_notice_text: 'This call is recorded.' }];
    const w1 = await checkRecording({ config, query: q(rows), env: {} });
    expect(w1.status).toBe('warn');
    expect(w1.text).toMatch(/^The notice sound for queue sales@default is not ready yet/);
    const noPiper = await checkRecording({ config: { ...config, piper: { url: null } }, query: q(rows), env: {} });
    expect(noPiper.text).toMatch(/sales@default: the recording notice cannot be played yet/);
    writeFileSync(path.join(hours, 'sounds', ttsFileName('This call is recorded.', { voice: 'v', sampleRate: 8000 })), 'x');
    expect((await checkRecording({ config, query: q(rows), env: {} })).status).toBe('ok');
    const unreadable = await checkRecording({ config: { ...config, recordings: { dir: path.join(TMP, 'nope') } }, query: q(rows), env: {} });
    expect(unreadable.status).toBe('warn');
    expect(unreadable.text).toMatch(/cannot be read/);
  });
  it('warns when a queue records but callers are not told (no notice)', async () => {
    const base = await recDir('health-silent');
    const config = cfg({ recordings: { dir: base } });
    const one = await checkRecording({ config, query: q([{ name: 'sales@default' }]), env: {} });
    expect(one.status).toBe('warn');
    expect(one.text).toBe('Queue sales@default records calls but callers are not told (no recording notice).');
    expect(one.fix).toMatch(/Add a notice/);
    const two = await checkRecording({ config, query: q([{ name: 'a@d' }, { name: 'b@d', recording_notice_file: 'n.wav' }, { name: 'c@d' }]), env: {} });
    expect(two.text.startsWith('Queues a@d, c@d record calls but callers are not told (no recording notice);')).toBe(true);
  });
});
