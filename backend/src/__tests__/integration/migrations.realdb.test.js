/**
 * Real PostgreSQL migration tests (OPS-4). Run only when FSCC_REAL_DB=1 and the DB_* env
 * points at a DISPOSABLE database (scripts/test-all.sh suite "cc-db" creates one on the
 * dev socket, port 5433). Skipped in normal unit runs.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';

const REAL = process.env.FSCC_REAL_DB === '1';
const d = REAL ? describe : describe.skip;

d('fs-cc migrations on a real database', () => {
  let pool, runMigrations;
  const q = async (sql, p) => (await pool.query(sql, p)).rows;
  const viewUses = async (col) => (await q(`SELECT pg_get_viewdef('queue_history') ~ $1 AS ok`, [col]))[0].ok;

  afterAll(async () => { await pool?.end(); });

  it('safety: refuses anything but a disposable *_test_* database', () => {
    expect(process.env.DB_NAME).toMatch(/_test_/);
  });

  it('fresh install: baseline + every numbered migration apply in order', async () => {
    ({ pool } = await import('../../../db/pool.js'));
    ({ runMigrations } = await import('../../../db/migrationRunner.js'));
    await runMigrations();
    const applied = (await q('SELECT version FROM schema_migrations')).map((r) => r.version);
    const fs = await import('node:fs');
    const path = await import('node:path');
    const dir = path.resolve(import.meta.dirname, '../../../db/migrations');
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.sql'))) expect(applied).toContain(f);
    expect(await viewUses('sla_seconds')).toBe(true);
  });

  it('existing install still on the old view: migration 016 switches it to sla_seconds', async () => {
    // Recreate the pre-016 state of a long-running deployment.
    await q(`DELETE FROM schema_migrations WHERE version = '016_queue_history_sla_seconds.sql'`);
    // Only the queue_history statement of the baseline (call_history was since extended by 011).
    const fs = await import('node:fs');
    const path = await import('node:path');
    const baseline = fs.readFileSync(path.resolve(import.meta.dirname, '../../../db/migrate_cdr_views.sql'), 'utf8');
    const oldView = baseline.slice(baseline.indexOf('CREATE OR REPLACE VIEW queue_history'));
    expect(oldView).toMatch(/q\.max_wait_time\s+AS queue_sla_threshold/);
    await pool.query(oldView);
    expect(await viewUses('max_wait_time')).toBe(true);
    await runMigrations();
    expect(await viewUses('sla_seconds')).toBe(true);
  });

  it('running migrations again changes nothing', async () => {
    const before = await q('SELECT count(*)::int AS n FROM schema_migrations');
    await runMigrations();
    const after = await q('SELECT count(*)::int AS n FROM schema_migrations');
    expect(after[0].n).toBe(before[0].n);
  });

  it('M4a 020 business hours: re-running the file twice is harmless; constraints hold', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const sql = fs.readFileSync(path.resolve(import.meta.dirname, '../../../db/migrations/020_business_hours.sql'), 'utf8');
    await pool.query(sql);
    await pool.query(sql);
    const tables = (await q(`SELECT table_name FROM information_schema.tables
      WHERE table_name IN ('schedules','schedule_hours','schedule_closures','queue_schedule') ORDER BY 1`)).map((r) => r.table_name);
    expect(tables).toEqual(['queue_schedule', 'schedule_closures', 'schedule_hours', 'schedules']);

    const [{ id: sid }] = await q(`INSERT INTO schedules (name, timezone) VALUES ('M4A Office', NULL) RETURNING id`);
    await expect(pool.query(`INSERT INTO schedules (name) VALUES ('m4a office')`)).rejects.toMatchObject({ code: '23505' });
    await q(`INSERT INTO schedule_hours (schedule_id, weekday, open_time, close_time) VALUES ($1, 1, '09:00', '24:00'), ($1, 5, '22:00', '06:00')`, [sid]);
    expect((await q(`SELECT close_time::text AS c FROM schedule_hours WHERE schedule_id = $1 AND weekday = 1`, [sid]))[0].c).toBe('24:00:00');
    await expect(pool.query(`INSERT INTO schedule_hours (schedule_id, weekday, open_time, close_time) VALUES ($1, 2, '09:00', '09:00')`, [sid])).rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(`INSERT INTO schedule_hours (schedule_id, weekday, open_time, close_time) VALUES ($1, 7, '09:00', '10:00')`, [sid])).rejects.toMatchObject({ code: '23514' });
    await q(`INSERT INTO schedule_closures (schedule_id, name, start_date, end_date) VALUES ($1, 'Xmas', '2026-12-25', '2026-12-25')`, [sid]);
    await expect(pool.query(`INSERT INTO schedule_closures (schedule_id, name, start_date, end_date, open_time) VALUES ($1, 'Half', '2026-12-31', '2026-12-31', '09:00')`, [sid])).rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(`INSERT INTO schedule_closures (schedule_id, name, start_date, end_date) VALUES ($1, 'Back', '2026-12-25', '2026-12-24')`, [sid])).rejects.toMatchObject({ code: '23514' });

    const [{ id: qid }] = await q(`INSERT INTO queues (name, display_name, strategy, max_wait_time, max_queue_size)
      VALUES ('m4a_q@test', 'M4A', 'longest-idle-agent', 0, 10) RETURNING id`);
    await expect(pool.query(`INSERT INTO queue_schedule (queue_id, schedule_id, closed_action) VALUES ($1, $2, 'queue')`, [qid, sid])).rejects.toMatchObject({ code: '23514' });
    await q(`INSERT INTO queue_schedule (queue_id, schedule_id) VALUES ($1, $2)`, [qid, sid]);
    expect((await q(`SELECT closed_action FROM queue_schedule WHERE queue_id = $1`, [qid]))[0].closed_action).toBe('message');
    await expect(pool.query(`DELETE FROM schedules WHERE id = $1`, [sid])).rejects.toMatchObject({ code: '23001' }); // in use (RESTRICT)
    await q(`DELETE FROM queues WHERE id = $1`, [qid]);                                                                 // cascade
    expect(await q(`SELECT 1 FROM queue_schedule WHERE queue_id = $1`, [qid])).toEqual([]);
    await q(`DELETE FROM schedules WHERE id = $1`, [sid]);
    expect(await q(`SELECT 1 FROM schedule_hours WHERE schedule_id = $1 UNION ALL SELECT 1 FROM schedule_closures WHERE schedule_id = $1`, [sid])).toEqual([]);
  });

  it('M4c 021 schedule_usage: re-run harmless; key, kind check and cascade hold', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const sql = fs.readFileSync(path.resolve(import.meta.dirname, '../../../db/migrations/021_schedule_usage.sql'), 'utf8');
    await pool.query(sql);
    await pool.query(sql);
    const [{ id: sid }] = await q(`INSERT INTO schedules (name) VALUES ('M4C Usage') RETURNING id`);
    const [{ id: sid2 }] = await q(`INSERT INTO schedules (name) VALUES ('M4C Usage 2') RETURNING id`);
    await q(`INSERT INTO schedule_usage (app, kind, ref_id, ref_name, schedule_id) VALUES
      ('enrs', 'ivr', '12', 'Main menu', $1), ('enrs', 'ivr', '12', 'Main menu', $2), ('enrs', 'ens', '12', 'Outage', $1)`, [sid, sid2]);
    await expect(pool.query(`INSERT INTO schedule_usage (app, kind, ref_id, ref_name, schedule_id) VALUES ('enrs', 'ivr', '12', 'Dup', $1)`, [sid]))
      .rejects.toMatchObject({ code: '23505' });
    await expect(pool.query(`INSERT INTO schedule_usage (app, kind, ref_id, ref_name, schedule_id) VALUES ('enrs', 'queue', '1', 'X', $1)`, [sid]))
      .rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(`INSERT INTO schedule_usage (app, kind, ref_id, ref_name, schedule_id) VALUES ('enrs', 'ivr', '1', 'X', -5)`))
      .rejects.toMatchObject({ code: '23503' });
    await q(`DELETE FROM schedules WHERE id = $1`, [sid]);                                     // cascade, never blocks
    expect((await q(`SELECT schedule_id FROM schedule_usage WHERE ref_id = '12'`)).map((r) => r.schedule_id)).toEqual([sid2]);
    await q(`DELETE FROM schedules WHERE id = $1`, [sid2]);
  });

  it('call reasons 022 call_tags: re-run harmless, last choice wins, cascade, report totals match Queue Performance', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const sql = fs.readFileSync(path.resolve(import.meta.dirname, '../../../db/migrations/022_call_tags.sql'), 'utf8');
    await pool.query(sql);
    await pool.query(sql);
    const { saveCallTags } = await import('../../../services/callTags.js');
    const { buildCallReasons, queuePerformance } = await import('../../../controllers/reportsController.js');
    const Q = 'cr_q@test';
    await q(`INSERT INTO queues (name, display_name, strategy, max_wait_time, max_queue_size, sla_seconds)
             VALUES ($1, 'CR', 'longest-idle-agent', 0, 10, 20) ON CONFLICT (name) DO NOTHING`, [Q]);
    const ids = ['cr-1', 'cr-2', 'cr-3'];
    await q(`INSERT INTO calls (call_uuid, queue_name, queue_enter_time, disposition, wait_seconds, talk_seconds) VALUES
      ('cr-1', $1, now(), 'answered', 5, 60), ('cr-2', $1, now(), 'answered', 30, 40), ('cr-3', $1, now(), 'waiting', NULL, NULL)`, [Q]);
    await q(`UPDATE calls SET abandoned = true, disposition = 'abandoned' WHERE call_uuid = 'cr-3'`);
    const t = (key, value, digit) => ({ key, category: key, value, digit, menuName: 'IVR' });
    await saveCallTags('cr-1', [t('language', 'English', '1'), t('service', 'Network', '2')]);
    await saveCallTags('cr-2', [t('language', 'Arabic', '2')]);
    await saveCallTags('cr-2', [t('language', 'French', '3')]);               // last wins
    expect(await q(`SELECT value, digit FROM call_tags WHERE call_uuid = 'cr-2'`)).toEqual([{ value: 'French', digit: '3' }]);

    const rep = await buildCallReasons({ query: { queue: Q, kpi_by: 'pair' } });
    const lang = rep.categories.find((c) => c.key === 'language');
    expect(lang.values.map((v) => v.value).sort()).toEqual(['English', 'French']);
    expect(lang.unclassified).toBe(1);
    expect(rep.kpis.groups.reduce((s, g) => s + g.offered, 0)).toBe(3);
    const perf = await new Promise((resolve) => queuePerformance({ query: {} }, { json: resolve }));
    const mine = perf.find((r) => r.queue_name === Q);
    expect(rep.kpis.total.offered).toBe(mine.offered);
    expect(rep.kpis.total.sla_pct).toBe(Number(mine.sla_pct));

    await q(`DELETE FROM calls WHERE call_uuid = ANY($1)`, [ids]);             // cascade
    expect(await q(`SELECT 1 FROM call_tags WHERE call_uuid = ANY($1)`, [ids])).toEqual([]);
    await q(`DELETE FROM queues WHERE name = $1`, [Q]);
  });

  it('M5 024 call recording: re-run harmless; defaults off, seed, checks, cascades; history + clean-up SQL run', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const sql = fs.readFileSync(path.resolve(import.meta.dirname, '../../../db/migrations/024_call_recording.sql'), 'utf8');
    await pool.query(sql);
    await pool.query(sql);
    expect((await q(`SELECT value FROM system_settings WHERE key = 'recording_keep_days'`))[0].value).toBe(90);
    // Notice for moved callers: seeded on; an admin's "off" survives a re-run.
    const onMove = async () => (await q(`SELECT value FROM system_settings WHERE key = 'recording_notice_on_move'`))[0].value;
    expect(await onMove()).toBe(true);
    await q(`UPDATE system_settings SET value = 'false'::jsonb WHERE key = 'recording_notice_on_move'`);
    await pool.query(sql);
    expect(await onMove()).toBe(false);
    await q(`UPDATE system_settings SET value = 'true'::jsonb WHERE key = 'recording_notice_on_move'`);
    const Q = 'rec_q@test';
    const [{ id: qid, recording_enabled: on }] = await q(`INSERT INTO queues (name, display_name, strategy, max_wait_time, max_queue_size)
      VALUES ($1, 'REC', 'longest-idle-agent', 0, 10) RETURNING id, recording_enabled`, [Q]);
    expect(on).toBe(false);
    await expect(pool.query(`UPDATE queues SET recording_notice_file = '../x.wav' WHERE id = $1`, [qid])).rejects.toMatchObject({ code: '23514' });
    const U = '0b6f8c1e-1d2a-4c3b-9e8f-7a6b5c4d3e2f';
    await q(`INSERT INTO calls (call_uuid, queue_name, end_time) VALUES ($1, $2, now())`, [U, Q]);
    await expect(pool.query(`INSERT INTO call_recordings (call_uuid, rel_path, size_bytes) VALUES ($1, '../etc/x.wav', 1)`, [U]))
      .rejects.toMatchObject({ code: '23514' });
    await q(`INSERT INTO call_recordings (call_uuid, queue_name, rel_path, size_bytes, created_at) VALUES ($1, $2, $3, 100, now() - interval '5 days')`, [U, Q, `cc/${U}.wav`]);
    await q(`INSERT INTO call_recordings (call_uuid, queue_name, rel_path, size_bytes) VALUES ($1, $2, $3, 1) ON CONFLICT (call_uuid) DO NOTHING`, [U, Q, `cc/${U}.wav`]);
    const [{ id: uid }] = await q(`INSERT INTO users (username, password_hash, role) VALUES ('rec_sup', 'x', 'supervisor') RETURNING id`);
    await q(`INSERT INTO supervisor_queues (user_id, queue_id) VALUES ($1, $2)`, [uid, qid]);

    // Call History as that supervisor: recording visible, hasRecording filter works.
    const { supervisorCallHistory } = await import('../../../controllers/historyController.js');
    const hist = (user, extra = {}) => new Promise((resolve, reject) => {
      supervisorCallHistory({ query: { queue: Q, ...extra }, user }, { json: resolve }).catch(reject);
    });
    const mine = await hist({ id: uid, role: 'supervisor' }, { hasRecording: '1' });
    expect(mine.total).toBe(1);
    expect(mine.data[0].recording).toMatchObject({ sizeBytes: 100, legalHold: false, deleted: false });
    const other = await hist({ id: 999999, role: 'supervisor' });
    expect(other.data[0].recording).toBeNull();
    expect((await hist({ id: 999999, role: 'supervisor' }, { hasRecording: '1' })).total).toBe(0);

    // Clean-up SQL on the real schema (the file is "missing" → row marked).
    const { purgeExpired } = await import('../../../services/recordingCleanup.js');
    const os = await import('node:os');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-db-')); fs.mkdirSync(path.join(tmp, 'cc'));
    await q(`UPDATE system_settings SET value = '1'::jsonb WHERE key = 'recording_keep_days'`);
    const r = await purgeExpired({ db: (s, p) => pool.query(s, p), baseDir: tmp, audit: async () => 1, log: { log() {}, warn() {}, error() {} } });
    expect(r).toMatchObject({ ran: true, missing: 1 });
    expect((await q(`SELECT delete_reason FROM call_recordings WHERE call_uuid = $1`, [U]))[0].delete_reason).toBe('file_missing');
    await q(`UPDATE system_settings SET value = '90'::jsonb WHERE key = 'recording_keep_days'`);

    // Recording turned off while a call was recorded: the hang-up lookup SQL runs on the real
    // schema and still stores the row (queue rec_q@test has recording_enabled = false).
    const { findAndStoreRecording } = await import('../../../services/recordingService.js');
    const U3 = '11111111-2222-4333-8444-555555555555';
    await q(`INSERT INTO calls (call_uuid, vdn, queue_name, end_time) VALUES ($1, $1, $2, now())`, [U3, Q]);
    fs.writeFileSync(path.join(tmp, 'cc', `${U3}.wav`), Buffer.alloc(16044, 1));
    const found = await findAndStoreRecording(U3, { db: (s, p) => pool.query(s, p), baseDir: tmp, log: { error() {} } });
    expect(found).toEqual({ stored: true, callUuid: U3 });
    expect((await q(`SELECT rel_path, size_bytes FROM call_recordings WHERE call_uuid = $1`, [U3]))[0])
      .toMatchObject({ rel_path: `cc/${U3}.wav`, size_bytes: '16044' });
    await q(`DELETE FROM calls WHERE call_uuid = $1`, [U3]);

    await q(`DELETE FROM users WHERE id = $1`, [uid]);                         // cascade
    expect(await q(`SELECT 1 FROM supervisor_queues WHERE user_id = $1`, [uid])).toEqual([]);
    await q(`DELETE FROM calls WHERE call_uuid = $1`, [U]);                    // cascade
    expect(await q(`SELECT 1 FROM call_recordings WHERE call_uuid = $1`, [U])).toEqual([]);
    await q(`DELETE FROM queues WHERE id = $1`, [qid]);
  });

  it('CN-8 025 recording storage: runs twice; old rows become local with object_key = rel_path; new rows store both', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const sql = fs.readFileSync(path.resolve(import.meta.dirname, '../../../db/migrations/025_recording_storage.sql'), 'utf8');
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT)\b/im);
    // A row as M5 (before 025) left it: no key yet.
    const Q = 'store_q@test';
    const U = '22222222-3333-4444-8555-666666666666';
    await q(`INSERT INTO queues (name, display_name, strategy, max_wait_time, max_queue_size)
             VALUES ($1, 'STORE', 'longest-idle-agent', 0, 10) ON CONFLICT (name) DO NOTHING`, [Q]);
    await q(`INSERT INTO calls (call_uuid, queue_name, end_time) VALUES ($1, $2, now())`, [U, Q]);
    await q(`INSERT INTO call_recordings (call_uuid, queue_name, rel_path, size_bytes) VALUES ($1, $2, $3, 10)`, [U, Q, `cc/${U}.wav`]);
    expect((await q(`SELECT object_key FROM call_recordings WHERE call_uuid = $1`, [U]))[0].object_key).toBeNull();
    await pool.query(sql);
    await pool.query(sql);
    const cols = await q(`SELECT column_name, data_type, character_maximum_length AS len, is_nullable, column_default
                            FROM information_schema.columns WHERE table_name = 'call_recordings' AND column_name IN ('storage','object_key')
                           ORDER BY column_name`);
    expect(cols).toEqual([
      { column_name: 'object_key', data_type: 'character varying', len: 255, is_nullable: 'YES', column_default: null },
      { column_name: 'storage', data_type: 'character varying', len: 16, is_nullable: 'NO', column_default: "'local'::character varying" },
    ]);
    expect((await q(`SELECT storage, object_key FROM call_recordings WHERE call_uuid = $1`, [U]))[0])
      .toEqual({ storage: 'local', object_key: `cc/${U}.wav` });
    expect((await q(`SELECT count(*)::int AS n FROM call_recordings WHERE object_key IS NULL OR object_key <> rel_path`))[0].n).toBe(0);

    // New rows from the hang-up hook store storage + key.
    const { findAndStoreRecording } = await import('../../../services/recordingService.js');
    const os = await import('node:os');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-store-')); fs.mkdirSync(path.join(tmp, 'cc'));
    const U2 = '33333333-4444-4555-8666-777777777777';
    await q(`INSERT INTO calls (call_uuid, vdn, queue_name, end_time) VALUES ($1, $1, $2, now())`, [U2, Q]);
    fs.writeFileSync(path.join(tmp, 'cc', `${U2}.wav`), Buffer.alloc(16044, 1));
    expect(await findAndStoreRecording(U2, { db: (s, p) => pool.query(s, p), baseDir: tmp, log: { error() {} } }))
      .toEqual({ stored: true, callUuid: U2 });
    expect((await q(`SELECT storage, object_key, rel_path FROM call_recordings WHERE call_uuid = $1`, [U2]))[0])
      .toEqual({ storage: 'local', object_key: `cc/${U2}.wav`, rel_path: `cc/${U2}.wav` });
    await q(`DELETE FROM calls WHERE call_uuid = ANY($1)`, [[U, U2]]);
    await q(`DELETE FROM queues WHERE name = $1`, [Q]);
  });

  it('queue_history reports the service level target, not max wait time', async () => {
    await q(`INSERT INTO queues (name, display_name, strategy, max_wait_time, max_queue_size, sla_seconds)
             VALUES ('ops4_q@test', 'OPS4', 'longest-idle-agent', 0, 10, 25) ON CONFLICT (name) DO NOTHING`);
    await q(`INSERT INTO calls (call_uuid, queue_name, queue_enter_time) VALUES (gen_random_uuid()::text, 'ops4_q@test', now())`);
    const rows = await q(`SELECT queue_sla_threshold FROM queue_history WHERE queue_name = 'ops4_q@test'`);
    expect(rows[0].queue_sla_threshold).toBe(25);
  });
  // ── F-1a ──────────────────────────────────────────────────────────────────
  it('F-1a 027 sessions_valid_after: nullable timestamptz on users and agents; re-running is harmless', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const sql = fs.readFileSync(path.resolve(import.meta.dirname, '../../../db/migrations/027_sessions_valid_after.sql'), 'utf8');
    await pool.query(sql); await pool.query(sql);
    const cols = await q(`SELECT table_name, data_type, is_nullable, column_default FROM information_schema.columns
                           WHERE column_name = 'sessions_valid_after' ORDER BY table_name`);
    expect(cols).toEqual([
      { table_name: 'agents', data_type: 'timestamp with time zone', is_nullable: 'YES', column_default: null },
      { table_name: 'users', data_type: 'timestamp with time zone', is_nullable: 'YES', column_default: null },
    ]);
  });

  // ── F-1b ──────────────────────────────────────────────────────────────────
  it('F-1b 028 grants view_caller_id once to existing supervisors only; the runner never re-applies it', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const sql = fs.readFileSync(path.resolve(import.meta.dirname, '../../../db/migrations/028_grant_view_caller_id.sql'), 'utf8');
    const mk = async (u, role, perms) => (await q(
      `INSERT INTO users (username, password_hash, role, permissions) VALUES ($1, 'x', $2, $3)
       ON CONFLICT (username) DO UPDATE SET role = $2, permissions = $3 RETURNING id`, [u, role, perms]))[0].id;
    const s1 = await mk('f1b_sup_plain', 'supervisor', ['view_reports']);
    const s2 = await mk('f1b_sup_has', 'supervisor', ['view_caller_id']);
    const ad = await mk('f1b_adm', 'admin', []);
    await pool.query(sql); await pool.query(sql);   // even a manual second run adds nothing twice
    const perms = async (id) => (await q(`SELECT permissions FROM users WHERE id = $1`, [id]))[0].permissions;
    expect(await perms(s1)).toEqual(['view_reports', 'view_caller_id']);
    expect(await perms(s2)).toEqual(['view_caller_id']);
    expect(await perms(ad)).toEqual([]);
    const applied = await q(`SELECT 1 FROM schema_migrations WHERE version LIKE '028_%'`);
    expect(applied.length).toBe(1);   // recorded once by the runner → never applied again
    await q(`DELETE FROM users WHERE username = ANY($1)`, [['f1b_sup_plain', 'f1b_sup_has', 'f1b_adm']]);
  });

  it('F-1a P4: two parallel demotions of the last two admins → exactly one succeeds (row locks)', async () => {
    const { UPDATE_USER_SQL, DELETE_USER_SQL } = await import('../../../controllers/usersController.js');
    const saved = await q(`SELECT id FROM users WHERE role = 'admin'`);
    await q(`UPDATE users SET role = 'supervisor' WHERE role = 'admin'`);
    const [a, b] = await Promise.all(['f1a_adm_a', 'f1a_adm_b'].map(async (u) => (await q(
      `INSERT INTO users (username, password_hash, role) VALUES ($1, 'x', 'admin')
       ON CONFLICT (username) DO UPDATE SET role = 'admin' RETURNING id`, [u]))[0].id));
    const c1 = await pool.connect(); const c2 = await pool.connect();
    try {
      await c1.query('BEGIN'); await c2.query('BEGIN');
      const r1 = await c1.query(UPDATE_USER_SQL, ['f1a_adm_a', 'supervisor', a]);
      expect(r1.rowCount).toBe(1);
      let settled = false;
      const p2 = c2.query(UPDATE_USER_SQL, ['f1a_adm_b', 'supervisor', b]).finally(() => { settled = true; });
      await new Promise((r) => setTimeout(r, 300));
      expect(settled).toBe(false);                 // waits for the first statement's locks
      await c1.query('COMMIT');
      expect((await p2).rowCount).toBe(0);         // re-counted after the wait: B is the last admin
      await c2.query('COMMIT');
      expect(await q(`SELECT username FROM users WHERE role = 'admin'`)).toEqual([{ username: 'f1a_adm_b' }]);
      // delete is guarded the same way
      expect((await pool.query(DELETE_USER_SQL, [b])).rowCount).toBe(0);
      // and with a second admin it works
      await q(`UPDATE users SET role = 'admin' WHERE id = $1`, [a]);
      expect((await pool.query(UPDATE_USER_SQL, ['f1a_adm_a', 'supervisor', a])).rowCount).toBe(1);
    } finally {
      await c1.query('ROLLBACK').catch(() => {}); await c2.query('ROLLBACK').catch(() => {});
      c1.release(); c2.release();
      await q(`DELETE FROM users WHERE username IN ('f1a_adm_a', 'f1a_adm_b')`);
      await q(`UPDATE users SET role = 'admin' WHERE id = ANY($1::int[])`, [saved.map((r) => r.id)]);
    }
  });

  it('F-1a D3: password reset writes a whole-second cut-off; an own reset ends older sessions and returns a working token', async () => {
    const users = await import('../../../controllers/usersController.js');
    const { checkStaff } = await import('../../../services/principalService.js');
    const { createStaffSession } = await import('../../../services/loginSessionService.js');
    const id = (await q(`INSERT INTO users (username, password_hash, role) VALUES ('f1a_reset', 'x', 'supervisor') RETURNING id`))[0].id;
    try {
      // 0d: tokens carry a sid; the cut-off stays as a second guard on an open session.
      const { sid, expiresAt } = await createStaffSession({ id, username: 'f1a_reset', role: 'supervisor' }, { headers: {} });
      const res = { status() { return this; }, json(b) { this.body = b; return this; } };
      await users.resetPassword({ params: { id: String(id) }, body: { password: 'a-long-password' }, headers: {}, user: { id: 1, username: 'admin', role: 'admin', iat: 1 } }, res);
      expect(res.body).toEqual({ ok: true });
      const [{ cut }] = await q(`SELECT extract(epoch FROM sessions_valid_after)::numeric AS cut FROM users WHERE id = $1`, [id]);
      expect(Number(cut) % 1).toBe(0);
      expect((await checkStaff({ id, role: 'supervisor', iat: Number(cut) - 5, sid })).ok).toBe(false);
      // the admin's reset of someone else ended that user's sessions (0d): re-open one for the next step
      expect((await checkStaff({ id, role: 'supervisor', iat: Number(cut), sid })).reason).toBe('revoked');
      const again = await createStaffSession({ id, username: 'f1a_reset', role: 'supervisor' }, { headers: {} });
      expect((await checkStaff({ id, role: 'supervisor', iat: Number(cut), sid: again.sid })).ok).toBe(true);
      // own reset: every older session ends; the fresh token in the answer is accepted
      const iat = Math.floor(Date.now() / 1000) - 100;
      await users.resetPassword({ params: { id: String(id) }, body: { password: 'a-long-password' }, headers: {},
        user: { id, username: 'f1a_reset', role: 'supervisor', iat, sid: again.sid, exp: Math.floor(expiresAt.getTime() / 1000) } }, res);
      const [{ own }] = await q(`SELECT extract(epoch FROM sessions_valid_after)::bigint AS own FROM users WHERE id = $1`, [id]);
      expect(Number(own)).toBeGreaterThan(iat);
      expect((await checkStaff({ id, role: 'supervisor', iat, sid: again.sid })).ok).toBe(false);   // old token, same (kept) session
      const jwt = (await import('jsonwebtoken')).default;
      const { JWT_SECRET } = await import('../../../middleware/auth.js');
      expect((await checkStaff(jwt.verify(res.body.token, JWT_SECRET))).ok).toBe(true);            // §2a.10: this session kept
      expect(jwt.verify(res.body.token, JWT_SECRET).sid).toBe(again.sid);
    } finally {
      await q(`DELETE FROM users WHERE id = $1`, [id]);
    }
  });
  // ── F-1b P6: time-bounded queue queries ────────────────────────────────────
  // The "old" query is the real new query with ONLY the F-1b bound removed (text inverse),
  // so this test always compares the code as it is. Same seeded data, same answers.
  it('F-1b P6: bounded queue-card / dashboard queries give the same answers; stuck rows no longer make a ghost wait', async () => {
    const actual = await vi.importActual('../../../db/pool.js');
    const seen = [];
    vi.resetModules();
    vi.doMock('../../../db/pool.js', () => ({ ...actual, query: async (sql, p) => { seen.push([sql, p]); return actual.query(sql, p); } }));
    const stats = await import('../../../controllers/statsController.js');
    const desk = await import('../../../controllers/agentDeskController.js');
    const Q = 'p6_q@test'; const A = 'p6_agent';
    const run = async (fn, req) => { const out = {}; await fn(req, { json: (b) => { out.body = b; }, status() { return this; } }); return out.body; };
    const unbound = (sql) => sql
      .replace(/\n\s+AND \(\(c\.start_time >= \$\d AND c\.start_time < \$\d\)\n\s+OR \(c\.end_time IS NULL AND \(c\.start_time > now\(\) - interval '6 hours'\n\s+OR c\.queue_enter_time >= now\(\) - interval '6 hours'\)\)\)/, '')
      .replace(/\n\s+AND c\.queue_enter_time >= now\(\) - interval '6 hours'\), 0\) AS longest_wait_seconds/, '), 0) AS longest_wait_seconds')
      .replace(/LEFT JOIN calls c ON c\.queue_name = q\.name AND c\.start_time >= \$1 AND c\.start_time < \$2/, 'LEFT JOIN calls c ON c.queue_name = q.name');
    const strip = (rows) => rows.map(({ longest_wait_seconds, ...r }) => r);
    try {
      await q(`INSERT INTO queues (name, display_name, strategy, max_wait_time, max_queue_size, sla_seconds)
               VALUES ($1, 'P6', 'longest-idle-agent', 0, 10, 20) ON CONFLICT (name) DO NOTHING`, [Q]);
      const [{ id: aid }] = await q(`INSERT INTO agents (agent_id, full_name, avaya_extension, contact) VALUES ($1, 'P6', '9', 'user/9')
               ON CONFLICT (agent_id) DO UPDATE SET full_name = 'P6' RETURNING id`, [A]);
      await q(`INSERT INTO agent_tiers (agent_id, queue_id) SELECT $1, id FROM queues WHERE name = $2 ON CONFLICT DO NOTHING`, [aid, Q]);
      const ins = (sql) => q(`INSERT INTO calls (call_uuid, vdn, queue_name, start_time, end_time, queue_enter_time, disposition, abandoned, agent_id, wait_seconds)
                              VALUES (gen_random_uuid()::text, 'v', $1, ${sql})`, [Q]);
      await ins(`now() - interval '2 minutes', now() - interval '1 minute', now() - interval '2 minutes', 'answered', false, 'x', 12`);
      await ins(`now() - interval '3 minutes', now() - interval '2 minutes', now() - interval '3 minutes', 'abandoned', true, NULL, 40`);
      await ins(`now() - interval '1 minute', NULL, now() - interval '1 minute', 'waiting', false, NULL, NULL`);           // waiting now
      await ins(`now() - interval '30 seconds', NULL, now() - interval '30 seconds', 'answered', false, 'x', 5`);         // talking now
      await ins(`now() - interval '3 days', now() - interval '3 days', now() - interval '3 days', 'answered', false, 'x', 9`); // history
      for (const [fn, req] of [[stats.getQueueStats, {}], [desk.agentQueues, { agentId: A }]]) {
        seen.length = 0;
        const now = (await run(fn, req)).filter((r) => (r.queue_name || r.name) === Q);
        const [sql, params] = seen.find(([x]) => /longest_wait_seconds/.test(x));
        const old = (await actual.query(unbound(sql), params)).rows.filter((r) => (r.queue_name || r.name) === Q);
        expect(unbound(sql)).not.toBe(sql);
        expect(now).toEqual(old);
        expect(now[0].offered_today).toBeGreaterThanOrEqual(4);
        expect(now[0].waiting).toBe(1);
      }
      seen.length = 0;
      const dash = (await run(stats.getDashboardStats, {})).queueDistribution.filter((r) => r.queue_name === Q);
      expect(dash[0].offered_today).toBeGreaterThanOrEqual(4);
      const [dsql, dparams] = seen.find(([x]) => /abandoned_agent_today/.test(x) && /LEFT JOIN calls c/.test(x));
      expect(unbound(dsql)).not.toBe(dsql);
      expect(dash).toEqual((await actual.query(unbound(dsql), dparams)).rows.filter((r) => r.queue_name === Q));
      // A stuck open row from 2 days ago: the old query reported a ~48 h "longest wait"; the new one ignores it.
      await ins(`now() - interval '2 days', NULL, now() - interval '2 days', 'waiting', false, NULL, NULL`);
      seen.length = 0;
      const after = (await run(stats.getQueueStats, {})).filter((r) => r.queue_name === Q);
      const [s2, p2] = seen.find(([x]) => /longest_wait_seconds/.test(x));
      const oldAfter = (await actual.query(unbound(s2), p2)).rows.filter((r) => r.queue_name === Q);
      expect(oldAfter[0].longest_wait_seconds).toBeGreaterThan(40 * 3600);
      expect(after[0].longest_wait_seconds).toBeLessThan(600);
      expect(strip(after)).toEqual(strip(oldAfter));
    } finally {
      vi.doUnmock('../../../db/pool.js');
      await q(`DELETE FROM calls WHERE queue_name = $1`, [Q]);
      await q(`DELETE FROM agents WHERE agent_id = $1`, [A]);
      await q(`DELETE FROM queues WHERE name = $1`, [Q]);
    }
  });
});
