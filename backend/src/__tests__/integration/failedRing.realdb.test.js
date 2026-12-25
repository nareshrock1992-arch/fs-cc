/**
 * Agent ring time on a real PostgreSQL (FSCC_REAL_DB=1, DISPOSABLE *_test_* database only,
 * dev socket 5433 — see scripts/test-all.sh suite "cc-db"). Skipped in normal unit runs.
 *
 * Lab 2026-12-23 (batch 8 check 3, call 92c52329): FreeSWITCH reports a ring that timed out or
 * was declined only as bridge-agent-fail. The agent's ring row stayed open, so ring time ran on
 * until the caller hung up (about 14.5 min for 3 rings of 60 s), or for the whole call when another
 * agent answered. Drives the real event handler through a fake FreeSWITCH connection; time passing
 * is simulated by moving the test calls' stored times back.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EventEmitter, once } from 'node:events';

const fake = vi.hoisted(() => ({ conn: null }));
vi.mock('modesl', () => ({
  default: {
    Connection: class extends EventEmitter {
      constructor() { super(); fake.conn = this; this.api = vi.fn(); this.bgapi = vi.fn(); this.subscribe = vi.fn(); this.events = vi.fn(); }
    },
  },
}));

const REAL = process.env.FSCC_REAL_DB === '1';
const d = REAL ? describe : describe.skip;

d('agent ring time on a real database', () => {
  let pool; let esl;
  const q = async (sql, p) => (await pool.query(sql, p)).rows;
  const Q = 'failring_sales@test';
  const U = (n) => `fa1e0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const A = 'ringtest_a@default';
  const B = 'ringtest_b@default';

  // Each handled event ends with a ccEvents emit; wait for it so the database work is done.
  const DONE = {
    'agent-offering': 'agent:offering', 'bridge-agent-fail': 'agent:no-answer',
    'bridge-agent-start': 'call:bridged', 'member-queue-end': 'call:bridge-end',
  };
  const fire = async (action, uuid, agent, extra = {}) => {
    const done = once(esl.ccEvents, DONE[action]);
    const h = { 'Event-Subclass': 'callcenter::info', 'CC-Action': action, 'CC-Member-UUID': uuid,
      'CC-Agent': agent, 'CC-Queue': Q, ...extra };
    fake.conn.emit('esl::event::CUSTOM::*', { getHeader: (k) => h[k] });
    await done;
  };
  // Time passes: every stored time of the test calls moves `sec` seconds into the past.
  const elapse = async (sec) => {
    const i = `make_interval(secs => $1)`;
    await q(`UPDATE calls SET start_time = start_time - ${i}, queue_enter_time = queue_enter_time - ${i},
               agent_answer_time = agent_answer_time - ${i}, end_time = end_time - ${i}
             WHERE call_uuid LIKE 'fa1e0000-%'`, [sec]);
    await q(`UPDATE agent_history SET ring_start = ring_start - ${i}, ring_end = ring_end - ${i},
               talk_start = talk_start - ${i}, talk_end = talk_end - ${i}
             WHERE call_uuid LIKE 'fa1e0000-%'`, [sec]);
  };
  const newCall = (uuid) => q(`INSERT INTO calls (call_uuid, queue_name, start_time, queue_enter_time, disposition)
                               VALUES ($1, $2, now(), now(), 'waiting')`, [uuid, Q]);
  const row = async (uuid, agent) => (await q(
    `SELECT missed, ring_seconds, ring_end IS NOT NULL AS ring_closed, talk_start IS NOT NULL AS talked
       FROM agent_history WHERE call_uuid = $1 AND agent_id = $2`, [uuid, agent]))[0];
  const call = async (uuid) => (await q(
    `SELECT disposition, abandoned, agent_id, end_time IS NOT NULL AS ended,
            EXISTS (SELECT 1 FROM agent_history ah WHERE ah.call_uuid = c.call_uuid AND ah.missed) AS agent_missed
       FROM calls c WHERE call_uuid = $1`, [uuid]))[0];
  // ::INT rounds, and a statement takes a few ms: allow one second.
  const about = (got, want) => { expect(got).toBeGreaterThanOrEqual(want); expect(got).toBeLessThanOrEqual(want + 1); };

  const cleanup = async () => {
    await q(`DELETE FROM agent_history WHERE call_uuid LIKE 'fa1e0000-%'`);
    await q(`DELETE FROM calls WHERE call_uuid LIKE 'fa1e0000-%'`);
    await q(`DELETE FROM queue_stats_hourly WHERE queue_name = $1`, [Q]);
    await q(`DELETE FROM queues WHERE name = $1`, [Q]);
  };

  beforeAll(async () => {
    expect(process.env.DB_NAME).toMatch(/_test_/);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    ({ pool } = await import('../../../db/pool.js'));
    const { runMigrations } = await import('../../../db/migrationRunner.js');
    await runMigrations();
    esl = await import('../../../services/eslService.js');
    esl.connectESL();
    await cleanup();
    await q(`INSERT INTO queues (name, display_name) VALUES ($1, 'Ring test')`, [Q]);
  });

  afterAll(async () => {
    if (!pool) return;
    await cleanup();
    await pool.end();
  });

  it('3 rings of 60 s, then the caller waits and hangs up: 180 s of ring, missed (check 3 call G)', async () => {
    const c = U(1);
    await newCall(c);
    for (let i = 0; i < 3; i++) {
      await fire('agent-offering', c, A);
      await elapse(60);
      await fire('bridge-agent-fail', c, A, { 'CC-Hangup-Cause': 'NO_ANSWER' });
      const r = await row(c, A);
      expect(r.missed).toBe(true);
      expect(r.ring_closed).toBe(true);
      about(r.ring_seconds, 60 * (i + 1));
      await elapse(10);
    }
    await elapse(650);                           // the caller waits with nobody ringing
    await fire('member-queue-end', c, '');
    const r = await row(c, A);
    expect(r.missed).toBe(true);
    about(r.ring_seconds, 180);
    expect(await call(c)).toMatchObject({ disposition: 'abandoned', abandoned: true, ended: true, agent_missed: true });
  });

  it('A\'s ring times out, B answers: A is charged A\'s ring only, B answers with B\'s ring', async () => {
    const c = U(2);
    await newCall(c);
    await fire('agent-offering', c, A);
    await elapse(20);
    await fire('bridge-agent-fail', c, A, { 'CC-Hangup-Cause': 'NO_ANSWER' });
    await fire('agent-offering', c, B);
    await elapse(5);
    await fire('bridge-agent-start', c, B);
    await elapse(120);                           // B talks
    await fire('member-queue-end', c, '');
    const a = await row(c, A); const b = await row(c, B);
    expect(a).toMatchObject({ missed: true, ring_closed: true, talked: false });
    about(a.ring_seconds, 20);
    expect(b).toMatchObject({ missed: false, ring_closed: true, talked: true });
    about(b.ring_seconds, 5);
    expect(await call(c)).toMatchObject({ disposition: 'answered', abandoned: false, agent_id: B });
  });

  it('A misses once, is offered again and answers after 5 s: 65 s of ring, answered', async () => {
    const c = U(3);
    await newCall(c);
    await fire('agent-offering', c, A);
    await elapse(60);
    await fire('bridge-agent-fail', c, A, { 'CC-Hangup-Cause': 'NO_ANSWER' });
    await elapse(10);
    await fire('agent-offering', c, A);
    let r = await row(c, A);
    expect(r).toMatchObject({ missed: false, ring_closed: false });
    about(r.ring_seconds, 60);                   // the earlier ring is kept while the new one rings
    await elapse(5);
    await fire('bridge-agent-start', c, A);
    r = await row(c, A);
    expect(r).toMatchObject({ missed: false, ring_closed: true, talked: true });
    about(r.ring_seconds, 65);
    await elapse(30);
    await fire('member-queue-end', c, '');
    r = await row(c, A);
    expect(r.missed).toBe(false);
    about(r.ring_seconds, 65);
    expect(await call(c)).toMatchObject({ disposition: 'answered', abandoned: false, agent_id: A });
  });

  it('caller hangs up while A rings — with or without bridge-agent-fail: time rung, missed, "while ringing an agent"', async () => {
    const c4 = U(4); const c5 = U(5);
    await newCall(c4); await newCall(c5);
    await fire('agent-offering', c4, A);
    await fire('agent-offering', c5, A);
    await elapse(15);
    await fire('bridge-agent-fail', c4, A, { 'CC-Hangup-Cause': 'ORIGINATOR_CANCEL' });
    await fire('member-queue-end', c4, '');
    await fire('member-queue-end', c5, '');      // no bridge-agent-fail: the call end closes the ring
    for (const c of [c4, c5]) {
      const r = await row(c, A);
      expect(r).toMatchObject({ missed: true, ring_closed: true });
      about(r.ring_seconds, 15);
      expect(await call(c)).toMatchObject({ disposition: 'abandoned', abandoned: true, agent_missed: true });
    }
  });

  it('second ring still open when the caller hangs up: earlier ring + the open ring', async () => {
    const c = U(6);
    await newCall(c);
    await fire('agent-offering', c, A);
    await elapse(60);
    await fire('bridge-agent-fail', c, A, { 'CC-Hangup-Cause': 'NO_ANSWER' });
    await elapse(10);
    await fire('agent-offering', c, A);
    await elapse(20);
    await fire('member-queue-end', c, '');
    const r = await row(c, A);
    expect(r).toMatchObject({ missed: true, ring_closed: true });
    about(r.ring_seconds, 80);
  });

  // Sends the offer and a second event for agent A in the same moment, while another transaction
  // holds the same row unsaved: the offer's insert has to wait, so the second event would run first.
  const sendBehindHeldOffer = async (c, action, extra, doneEvent) => {
    const blocker = await pool.connect();
    let open = false;
    try {
      await blocker.query('BEGIN'); open = true;
      await blocker.query(`INSERT INTO agent_history (call_uuid, agent_id, queue_name, ring_start, missed)
                           VALUES ($1, $2, $3, now(), false)`, [c, A, Q]);
      const done = Promise.all([once(esl.ccEvents, 'agent:offering'), once(esl.ccEvents, doneEvent)]);
      const send = (act, more = {}) => {
        const h = { 'Event-Subclass': 'callcenter::info', 'CC-Action': act, 'CC-Member-UUID': c,
          'CC-Agent': A, 'CC-Queue': Q, ...more };
        fake.conn.emit('esl::event::CUSTOM::*', { getHeader: (k) => h[k] });
      };
      send('agent-offering');
      send(action, extra);                       // same moment
      await new Promise((r) => setTimeout(r, 300));
      await blocker.query('ROLLBACK'); open = false;
      await done;
    } finally {
      if (open) await blocker.query('ROLLBACK').catch(() => {});
      blocker.release();
    }
  };

  it('a phone that fails at once: the failed ring reaches the database before the offer row, and still closes it', async () => {
    const c = U(8);
    await newCall(c);
    await sendBehindHeldOffer(c, 'bridge-agent-fail', { 'CC-Hangup-Cause': 'USER_NOT_REGISTERED' }, 'agent:no-answer');
    const r = await row(c, A);
    expect(r).toMatchObject({ missed: true, ring_closed: true });
    expect(r.ring_seconds).toBeLessThanOrEqual(1);
  });

  it('an answer right behind its offer (uuid-standby agent) is kept as answered', async () => {
    const c = U(9);
    await newCall(c);
    await sendBehindHeldOffer(c, 'bridge-agent-start', {}, 'call:bridged');
    const r = await row(c, A);
    expect(r).toMatchObject({ missed: false, ring_closed: true, talked: true });
    expect(r.ring_seconds).toBeLessThanOrEqual(1);
    expect(await call(c)).toMatchObject({ disposition: 'answered', agent_id: A });
  });

  it('a failed ring with no offer on record changes nothing', async () => {
    const c = U(7);
    await newCall(c);
    await fire('bridge-agent-fail', c, A, { 'CC-Hangup-Cause': 'USER_BUSY' });
    expect(await row(c, A)).toBeUndefined();
  });
});
