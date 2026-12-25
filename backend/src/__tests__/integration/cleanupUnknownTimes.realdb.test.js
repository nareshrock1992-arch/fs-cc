/**
 * Calls the backend closes without having seen them end, on a real PostgreSQL (FSCC_REAL_DB=1,
 * DISPOSABLE *_test_* database only, dev socket 5433 — see scripts/test-all.sh suite "cc-db").
 * Skipped in normal unit runs.
 *
 * Lab 2026-12-23: a call left open when the lab stopped on 20 Dec was closed at the first start on
 * 21 Dec with end = now, so it showed 35 h of wait and Wednesday 35 h of ring (Agent Performance:
 * 36 h of ring in a week, occupancy 116.5 %). The clean-up after a (re)connect, and the one while
 * FreeSWITCH is unreachable, now leave the times that depend on the unseen end unknown; the 30 s
 * clean-up while connected keeps now-based times. Counts and outcomes are unchanged.
 * The tests share the database and run in order; only the last one connects (a fake FreeSWITCH).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

// A fake FreeSWITCH for the reconnect test: mod_callcenter answers "-ERR no reply" until ccReady.
const fake = vi.hoisted(() => ({ ready: null, ccReady: false }));
vi.mock('modesl', () => {
  const reply = (cmd) => ({ getBody: () => (String(cmd).startsWith('callcenter_config queue list') && !fake.ccReady
    ? '-ERR no reply' : '+OK') });
  const answer = (cmd, ...rest) => { const cb = rest.find((f) => typeof f === 'function'); if (cb) cb(reply(cmd)); };
  return {
    default: {
      Connection: class extends EventEmitter {
        constructor(_h, _p, _pw, ready) {
          super(); fake.ready = ready;
          this.api = vi.fn(answer); this.bgapi = vi.fn(answer); this.subscribe = vi.fn(); this.events = vi.fn();
        }
      },
    },
  };
});

const REAL = process.env.FSCC_REAL_DB === '1';
const d = REAL ? describe : describe.skip;

d('clean-up of calls whose end was not seen, on a real database', () => {
  let pool; let esl;
  const q = async (sql, p) => (await pool.query(sql, p)).rows;
  const Q = 'cleanup_sales@test';
  const U = (n) => `c1ea0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const T = Math.floor(Date.now() / 1000);    // one fixed FreeSWITCH "now"
  let members = [];

  const call = async (uuid) => (await q(
    `SELECT disposition, abandoned, end_time IS NOT NULL AS ended, wait_seconds, talk_seconds
       FROM calls WHERE call_uuid = $1`, [uuid]))[0];
  const offer = async (uuid) => (await q(
    `SELECT missed, ring_end IS NOT NULL AS ring_closed, ring_seconds, talk_start IS NOT NULL AS talked
       FROM agent_history WHERE call_uuid = $1`, [uuid]))[0];
  // An open call that entered the queue `ago` ago, with an offer to agent_a that started `ringAgo` ago.
  const openCall = async (uuid, ago, ringAgo, ringSecondsSoFar = null) => {
    await q(`INSERT INTO calls (call_uuid, queue_name, start_time, queue_enter_time, disposition)
             VALUES ($1, $2, now() - $3 * interval '1 second', now() - $3 * interval '1 second', 'waiting')`,
    [uuid, Q, ago]);
    if (ringAgo != null) {
      await q(`INSERT INTO agent_history (call_uuid, agent_id, queue_name, ring_start, ring_seconds)
               VALUES ($1, 'cleanup_a@default', $2, now() - $3 * interval '1 second', $4)`,
      [uuid, Q, ringAgo, ringSecondsSoFar]);
    }
  };
  // The real report and desk handlers, with a stand-in response.
  const handler = async (fn, req) => {
    let body; const res = { json: (b) => { body = b; return res; }, status: () => res, set: () => res, send: (b) => { body = b; return res; } };
    await fn(req, res);
    return body;
  };
  const cleanup = async () => {
    await q(`DELETE FROM agent_history WHERE call_uuid LIKE 'c1ea0000-%'`);
    await q(`DELETE FROM calls WHERE call_uuid LIKE 'c1ea0000-%'`);
    await q(`DELETE FROM queues WHERE name = $1`, [Q]);
  };

  beforeAll(async () => {
    expect(process.env.DB_NAME).toMatch(/_test_/);
    ({ pool } = await import('../../../db/pool.js'));
    const { runMigrations } = await import('../../../db/migrationRunner.js');
    await runMigrations();
    esl = await import('../../../services/eslService.js');
    esl.cc.queueListMembers = async (name) => (name === Q ? members : []);
    await cleanup();
    await q(`INSERT INTO queues (name, display_name) VALUES ($1, 'Clean-up test')`, [Q]);
  });

  afterAll(async () => {
    if (!pool) return;
    await cleanup();
    await pool.end();
  });

  it('after a restart: calls that ended unseen keep counts and outcomes, but their unseen times stay unknown', async () => {
    // 1: offered to agent_a 35 h ago, then the lab went down (lab call db3f6b2a).
    await openCall(U(1), 35 * 3600, 35 * 3600 - 4);
    // 2: answered 15 s after queue entry, 2 h ago; its end was not seen.
    await q(`INSERT INTO calls (call_uuid, queue_name, agent_id, start_time, queue_enter_time, agent_answer_time, disposition)
             VALUES ($1, $2, 'cleanup_b@default', now() - interval '2 hours', now() - interval '2 hours',
                     now() - interval '2 hours' + interval '15 seconds', 'answered')`, [U(2), Q]);
    await q(`INSERT INTO agent_history (call_uuid, agent_id, queue_name, ring_start, ring_end, ring_seconds, talk_start)
             VALUES ($1, 'cleanup_b@default', $2, now() - interval '2 hours' + interval '10 seconds',
                     now() - interval '2 hours' + interval '15 seconds', 5, now() - interval '2 hours' + interval '15 seconds')`,
    [U(2), Q]);
    // 3, 4: the caller left while the backend was down; FreeSWITCH still lists them as Abandoned.
    //       3 has both FreeSWITCH times (wait 20 s), 4 has no leave time.
    await openCall(U(3), 600, 590);
    await openCall(U(4), 600, null);
    // 6: an earlier ring of 60 s is finished; the agent is being rung again when the backend stops.
    await openCall(U(6), 3600, 3500, 60);
    const left = (uuid, abandonedEpoch) => ({ queue: Q, uuid, session_uuid: '', cid_number: '1001', cid_name: 'Caller',
      joined_epoch: String(T - 30), bridge_epoch: '0', abandoned_epoch: String(abandonedEpoch), serving_agent: '', state: 'Abandoned' });
    members = [left(U(3), T - 10), left(U(4), 0)];

    await esl.syncActiveCalls();

    expect(await call(U(1))).toMatchObject({ disposition: 'abandoned', abandoned: true, ended: true,
      wait_seconds: null, talk_seconds: null });
    expect(await offer(U(1))).toMatchObject({ missed: true, ring_closed: true, ring_seconds: null });

    expect(await call(U(2))).toMatchObject({ disposition: 'answered', abandoned: false, ended: true,
      wait_seconds: 15, talk_seconds: null });
    expect(await offer(U(2))).toMatchObject({ missed: false, talked: true, ring_seconds: 5 });

    expect(await call(U(3))).toMatchObject({ disposition: 'abandoned', abandoned: true, ended: true, wait_seconds: 20 });
    expect(await offer(U(3))).toMatchObject({ missed: true, ring_closed: true, ring_seconds: null });
    expect(await call(U(4))).toMatchObject({ disposition: 'abandoned', abandoned: true, ended: true, wait_seconds: null });

    expect(await call(U(6))).toMatchObject({ disposition: 'abandoned', ended: true, wait_seconds: null });
    expect(await offer(U(6))).toMatchObject({ missed: true, ring_closed: true, ring_seconds: 60 });
    members = [];

    // What people see: Call History (and its CSV) and the agent's own call detail show "—", not 35 h.
    const reports = await import('../../../controllers/reportsController.js');
    const desk = await import('../../../controllers/agentDeskController.js');
    const cdr = await handler(reports.getCDRReport, { query: { queue: Q, limit: '100' }, user: { id: 0 } });
    const rows = Object.fromEntries((Array.isArray(cdr) ? cdr : cdr.rows || cdr.data).map((r) => [r.call_uuid, r]));
    expect(rows[U(1)]).toMatchObject({ abandoned_seconds: null, talk_seconds: null });
    expect(rows[U(3)]).toMatchObject({ abandoned_seconds: 20 });
    expect(rows[U(2)]).toMatchObject({ talk_seconds: null });
    const detail = (uuid, agentId) => handler(desk.agentCallHistoryDetail, { params: { callUuid: uuid }, agentId });
    expect(await detail(U(1), 'cleanup_a@default')).toMatchObject({ total_seconds: null, ring_seconds: null });
    expect(await detail(U(2), 'cleanup_b@default')).toMatchObject({ total_seconds: null, talk_seconds: null });
  });

  it('the 30 s clean-up while connected still uses now: it sees a missed hang-up within ~40 s', async () => {
    await openCall(U(5), 120, 100);
    await esl.closeGhostCallsEnhanced(10);
    const c = await call(U(5));
    expect(c).toMatchObject({ disposition: 'abandoned', abandoned: true, ended: true });
    expect(c.wait_seconds).toBeGreaterThanOrEqual(120);
    expect(c.wait_seconds).toBeLessThanOrEqual(121);
    const o = await offer(U(5));
    expect(o).toMatchObject({ missed: true, ring_closed: true });
    expect(o.ring_seconds).toBeGreaterThanOrEqual(100);
    expect(o.ring_seconds).toBeLessThanOrEqual(101);
  });

  it('while FreeSWITCH is unreachable: callers waiting over 30 min are closed with the wait and ring unknown', async () => {
    await openCall(U(7), 40 * 60, 39 * 60);
    await q(`INSERT INTO calls (call_uuid, queue_name, agent_id, start_time, queue_enter_time, agent_answer_time, disposition)
             VALUES ($1, $2, 'cleanup_b@default', now() - interval '40 minutes', now() - interval '40 minutes',
                     now() - interval '39 minutes', 'answered')`, [U(8), Q]);
    await esl.reaperCycle();                     // no connection in tests → the offline fallback
    expect(await call(U(7))).toMatchObject({ disposition: 'abandoned', abandoned: true, ended: true, wait_seconds: null });
    expect(await offer(U(7))).toMatchObject({ missed: true, ring_closed: true, ring_seconds: null });
    expect(await call(U(8))).toMatchObject({ disposition: 'answered', ended: false });   // answered calls: untouched
  });

  it('after a reconnect, the 30 s clean-up waits for the start-up sync, which leaves the outage times unknown', async () => {
    await openCall(U(9), 20 * 60, 19 * 60);    // the caller hung up during a 20 min FreeSWITCH outage
    members = [];
    esl.connectESL();
    await fake.ready();                          // connected; the start-up now waits for mod_callcenter
    expect(esl.isConnected()).toBe(true);
    await esl.reaperCycle();                     // a tick of the 30 s timer inside that window
    expect(await call(U(9))).toMatchObject({ ended: false });
    fake.ccReady = true;                         // mod_callcenter answers: the start-up goes on to its sync
    for (let i = 0; i < 150 && !(await call(U(9))).ended; i++) await new Promise((r) => setTimeout(r, 100));
    expect(await call(U(9))).toMatchObject({ disposition: 'abandoned', abandoned: true, ended: true, wait_seconds: null });
    expect(await offer(U(9))).toMatchObject({ missed: true, ring_closed: true, ring_seconds: null });
  }, 30_000);
});
