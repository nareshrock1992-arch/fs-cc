/**
 * Start-up call sync on a real PostgreSQL (FSCC_REAL_DB=1, DISPOSABLE *_test_* database only,
 * dev socket 5433 — see scripts/test-all.sh suite "cc-db"). Skipped in normal unit runs.
 *
 * Lab 2026-12-23 (call 4d7f63cb): a backend restart soon after a caller hung up re-imported
 * the caller (FreeSWITCH still listed it, state Abandoned, until discard-abandoned-after) and
 * rewrote the finished call from 'abandoned' to 'waiting' for good. Covers: a finished call
 * keeps its outcome and agent whatever FreeSWITCH still lists; a caller who left is recorded
 * as abandoned (new row or open row), but an answered call stays answered; open, answered and
 * new calls are still synced; a second sync changes nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REAL = process.env.FSCC_REAL_DB === '1';
const d = REAL ? describe : describe.skip;

d('start-up call sync on a real database', () => {
  let pool; let esl;
  const q = async (sql, p) => (await pool.query(sql, p)).rows;
  const Q = 'syncab_sales@test';
  const U = (n) => `5ab00000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  // One fixed FreeSWITCH "now", so epoch differences are exact (no second boundary in between).
  const T = Math.floor(Date.now() / 1000);
  const nowSec = () => T;
  const member = (uuid, state, extra = {}) => ({
    queue: Q, uuid, session_uuid: uuid, cid_number: '1001', cid_name: 'Caller',
    joined_epoch: String(nowSec() - 30), bridge_epoch: '0', abandoned_epoch: '0',
    serving_agent: '', state, ...extra,
  });
  // FreeSWITCH empties session_uuid and sets abandoned_epoch when the caller hangs up.
  const left = (uuid, extra = {}) => member(uuid, 'Abandoned',
    { session_uuid: '', abandoned_epoch: String(nowSec() - 10), ...extra });

  beforeAll(async () => {
    expect(process.env.DB_NAME).toMatch(/_test_/);
    ({ pool } = await import('../../../db/pool.js'));
    const { runMigrations } = await import('../../../db/migrationRunner.js');
    await runMigrations();
    esl = await import('../../../services/eslService.js');
    await q(`DELETE FROM agent_history WHERE call_uuid LIKE '5ab00000-%'`);
    await q(`DELETE FROM calls WHERE call_uuid LIKE '5ab00000-%'`);
    await q(`DELETE FROM queues WHERE name = $1`, [Q]);
    await q(`INSERT INTO queues (name, display_name) VALUES ($1, 'Sync test')`, [Q]);
  });

  afterAll(async () => {
    if (!pool) return;
    await q(`DELETE FROM agent_history WHERE call_uuid LIKE '5ab00000-%'`);
    await q(`DELETE FROM calls WHERE call_uuid LIKE '5ab00000-%'`);
    await q(`DELETE FROM queues WHERE name = $1`, [Q]);
    await pool.end();
  });

  it('keeps finished calls finished, records callers who left, still syncs calls in progress', async () => {
    // 1, 2: the caller hung up 20 s ago and member-queue-end already saved the call as abandoned
    //       (2 was offered to agent_5 first).
    await q(`INSERT INTO calls (call_uuid, queue_name, agent_id, start_time, queue_enter_time, end_time,
               wait_seconds, abandoned, disposition)
             VALUES ($1, $3, NULL,              now() - interval '40 seconds', now() - interval '40 seconds',
                     now() - interval '20 seconds', 20, true, 'abandoned'),
                    ($2, $3, 'agent_5@default', now() - interval '40 seconds', now() - interval '40 seconds',
                     now() - interval '20 seconds', 20, true, 'abandoned')`, [U(1), U(2), Q]);
    // 3, 4: open calls (an agent ringing; answered while the backend was down).
    // 7: open call whose hang-up the backend missed; agent_6's offer is still open.
    await q(`INSERT INTO calls (call_uuid, queue_name, start_time, queue_enter_time, disposition)
             VALUES ($1, $4, now() - interval '30 seconds', now() - interval '30 seconds', 'waiting'),
                    ($2, $4, now() - interval '30 seconds', now() - interval '30 seconds', 'waiting'),
                    ($3, $4, now() - interval '30 seconds', now() - interval '30 seconds', 'waiting')`,
    [U(3), U(4), U(7), Q]);
    await q(`INSERT INTO agent_history (call_uuid, agent_id, queue_name, ring_start)
             VALUES ($1, 'agent_6@default', $2, now() - interval '25 seconds')`, [U(7), Q]);
    // 8: open call answered by agent_10 15 s after queue entry, yet listed as Abandoned (stale data):
    //    it must stay answered and its talk must not become a missed offer.
    await q(`INSERT INTO calls (call_uuid, queue_name, agent_id, start_time, queue_enter_time,
               agent_answer_time, disposition)
             VALUES ($1, $2, 'agent_10@default', now() - interval '30 seconds', now() - interval '30 seconds',
                     now() - interval '15 seconds', 'answered')`, [U(8), Q]);
    await q(`INSERT INTO agent_history (call_uuid, agent_id, queue_name, ring_start, talk_start)
             VALUES ($1, 'agent_10@default', $2, now() - interval '20 seconds', now() - interval '15 seconds')`,
    [U(8), Q]);
    const endedBefore = (await q(`SELECT call_uuid, end_time, wait_seconds FROM calls
                                  WHERE call_uuid = ANY($1) ORDER BY call_uuid`, [[U(1), U(2)]]));

    esl.cc.queueListMembers = async (name) => (name !== Q ? [] : [
      left(U(1), { abandoned_epoch: String(nowSec() - 20) }),  // the lab case
      // still listed as answered by another agent, but the call has ended
      member(U(2), 'Answered', { serving_agent: 'agent_9@default', bridge_epoch: String(nowSec() - 25) }),
      member(U(3), 'Trying', { serving_agent: 'agent_7@default' }),
      member(U(4), 'Answered', { serving_agent: 'agent_8@default', bridge_epoch: String(nowSec() - 10) }),
      member(U(5), 'Waiting'),            // a call the database never saw
      left(U(6)),                         // came and left while the backend was down
      left(U(7)),                         // the backend missed this hang-up
      left(U(8)),                         // answered call, stale Abandoned entry
    ]);
    await esl.syncActiveCalls();

    const rows = Object.fromEntries((await q(
      `SELECT call_uuid, disposition, abandoned, end_time IS NOT NULL AS ended, agent_id,
              agent_answer_time IS NOT NULL AS has_answer_time, wait_seconds
         FROM calls WHERE call_uuid LIKE '5ab00000-%'`)).map((r) => [r.call_uuid, r]));

    expect(rows[U(1)]).toMatchObject({ disposition: 'abandoned', abandoned: true, ended: true, agent_id: null });
    expect(rows[U(2)]).toMatchObject({ disposition: 'abandoned', abandoned: true, ended: true,
      agent_id: 'agent_5@default', has_answer_time: false });
    expect(rows[U(3)]).toMatchObject({ disposition: 'waiting', ended: false, agent_id: 'agent_7@default' });
    expect(rows[U(4)]).toMatchObject({ disposition: 'answered', ended: false, agent_id: 'agent_8@default',
      has_answer_time: true });
    expect(rows[U(5)]).toMatchObject({ disposition: 'waiting', ended: false });
    expect(rows[U(6)]).toMatchObject({ disposition: 'abandoned', abandoned: true, ended: true,
      agent_id: null, wait_seconds: 20 });
    expect(rows[U(7)]).toMatchObject({ disposition: 'abandoned', abandoned: true, ended: true, wait_seconds: 20 });
    expect(rows[U(8)]).toMatchObject({ disposition: 'answered', abandoned: false, ended: true,
      agent_id: 'agent_10@default', wait_seconds: 15 });
    const [talk] = await q(`SELECT missed FROM agent_history WHERE call_uuid = $1`, [U(8)]);
    expect(talk).toMatchObject({ missed: false });

    // Finished calls keep their end time and wait time exactly.
    const endedAfter = (await q(`SELECT call_uuid, end_time, wait_seconds FROM calls
                                 WHERE call_uuid = ANY($1) ORDER BY call_uuid`, [[U(1), U(2)]]));
    expect(endedAfter).toEqual(endedBefore);

    // The open offer on the call whose hang-up was missed is closed as missed.
    const [offer] = await q(`SELECT missed, ring_end IS NOT NULL AS closed FROM agent_history WHERE call_uuid = $1`, [U(7)]);
    expect(offer).toMatchObject({ missed: true, closed: true });

    // A second sync (e.g. after an ESL reconnect) changes nothing.
    const snap = async () => q(`SELECT * FROM calls WHERE call_uuid LIKE '5ab00000-%' ORDER BY call_uuid`);
    const before = await snap();
    await esl.syncActiveCalls();
    expect(await snap()).toEqual(before);
  });
});
