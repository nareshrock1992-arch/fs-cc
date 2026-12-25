/**
 * Agent Performance queue filter, on a real PostgreSQL (FSCC_REAL_DB=1, DISPOSABLE *_test_* database only,
 * see scripts/test-all.sh suite "cc-db"). Skipped in normal unit runs.
 *
 * Owner 2026-12-25: supervisors need one queue's numbers and an agent's numbers per queue. The report
 * endpoints take an optional exact `queue`; without it the result is unchanged.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REAL = process.env.FSCC_REAL_DB === '1';
const d = REAL ? describe : describe.skip;

d('Agent Performance queue filter, on a real database', () => {
  let pool; let reports;
  const q = async (sql, p) => (await pool.query(sql, p)).rows;
  const QA = 'apf_sales@test';
  const QB = 'apf_support@test';
  const U = (n) => `af000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const handler = async (fn, query) => {
    let body; const res = { json: (b) => { body = b; return res; }, status: () => res, set: () => res };
    await fn({ query }, res);
    return body;
  };
  const cleanup = async () => {
    await q(`DELETE FROM agent_history WHERE call_uuid LIKE 'af000000-%'`);
    await q(`DELETE FROM queues WHERE name IN ($1, $2)`, [QA, QB]);
  };
  // One offer: agent, queue, answered (talk s) or missed, rung `ago` seconds ago.
  const offer = (n, agent, queue, talk, ago = 3600) => q(
    `INSERT INTO agent_history (call_uuid, agent_id, queue_name, ring_start, ring_end, ring_seconds,
                                talk_start, talk_end, talk_seconds, missed)
     VALUES ($1, $2, $3, now() - $4 * interval '1 second', now() - ($4 - 5) * interval '1 second', 5,
             CASE WHEN $5::int IS NULL THEN NULL ELSE now() - ($4 - 5) * interval '1 second' END,
             CASE WHEN $5::int IS NULL THEN NULL ELSE now() - ($4 - 5 - $5::int) * interval '1 second' END,
             $5::int, $5::int IS NULL)`,
    [U(n), agent, queue, ago, talk]);

  beforeAll(async () => {
    expect(process.env.DB_NAME).toMatch(/_test_/);
    ({ pool } = await import('../../../db/pool.js'));
    const { runMigrations } = await import('../../../db/migrationRunner.js');
    await runMigrations();
    reports = await import('../../../controllers/reportsController.js');
    await cleanup();
    await offer(1, 'apf_a@default', QA, 60);
    await offer(2, 'apf_a@default', QA, null);
    await offer(3, 'apf_a@default', QB, 30);
    await offer(4, 'apf_b@default', QB, 20);
    await offer(5, 'apf_b@default', QB, null);
  });

  afterAll(async () => {
    if (!pool) return;
    await cleanup();
    await pool.end();
  });

  const mine = (rows) => rows.filter((r) => r.agent_id.startsWith('apf_')).sort((a, b) => a.agent_id.localeCompare(b.agent_id));

  it('without a queue, every queue counts (unchanged behaviour)', async () => {
    const rows = mine(await handler(reports.agentPerformance, {}));
    expect(rows.map((r) => [r.agent_id, r.calls_offered, r.calls_answered, r.calls_missed])).toEqual([
      ['apf_a@default', 3, 2, 1], ['apf_b@default', 2, 1, 1]]);
  });

  it('with a queue, only that queue\'s offers count; queues add up to the total', async () => {
    const a = mine(await handler(reports.agentPerformance, { queue: QA }));
    const b = mine(await handler(reports.agentPerformance, { queue: QB }));
    expect(a.map((r) => [r.agent_id, r.calls_offered, r.calls_answered, r.calls_missed, r.total_talk_seconds]))
      .toEqual([['apf_a@default', 2, 1, 1, 60]]);
    expect(b.map((r) => [r.agent_id, r.calls_offered, r.calls_answered, r.calls_missed, r.total_talk_seconds]))
      .toEqual([['apf_a@default', 1, 1, 0, 30], ['apf_b@default', 2, 1, 1, 20]]);
  });

  it('the daily breakdown follows the same queue and agent filters', async () => {
    const all = mine(await handler(reports.agentPerformanceDaily, { agent: 'apf_a@default' }));
    const qa = mine(await handler(reports.agentPerformanceDaily, { agent: 'apf_a@default', queue: QA }));
    const sum = (rows, k) => rows.reduce((s, r) => s + Number(r[k]), 0);
    expect(sum(all, 'calls_offered')).toBe(3);
    expect(sum(qa, 'calls_offered')).toBe(2);
    expect(sum(qa, 'calls_answered')).toBe(1);
  });

  it('an unknown queue or a hostile value gives an empty result, not an error', async () => {
    expect(mine(await handler(reports.agentPerformance, { queue: 'nope@nowhere' }))).toEqual([]);
    expect(mine(await handler(reports.agentPerformance, { queue: "x' OR '1'='1" }))).toEqual([]);
    expect(mine(await handler(reports.agentPerformance, { queue: '   ' })).length).toBe(2);   // blank = no filter
  });
});
