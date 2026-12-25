/**
 * M8 S1 — GET /api/agent-desk/calls/:callUuid/context on a real PostgreSQL (FSCC_REAL_DB=1, DISPOSABLE
 * *_test_* database only, see scripts/test-all.sh suite "cc-db"). Skipped in normal unit runs.
 *
 * Scope: only calls offered to (agent_history) or answered by (calls.agent_id) the signed-in agent;
 * anything else is the same 404. Choices in menu (insert) order; wait = queue entry → answer.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REAL = process.env.FSCC_REAL_DB === '1';
const d = REAL ? describe : describe.skip;

d('Agent call context, on a real database', () => {
  let pool; let ctx;
  const q = async (sql, p) => (await pool.query(sql, p)).rows;
  const Q = 's1ctx_billing@test';
  const ME = 's1ctx_me@default';
  const OTHER = 's1ctx_other@default';
  const U = (n) => `5c000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const call = async (req) => {
    const res = {
      statusCode: 200, body: undefined,
      set() { return res; }, status(c) { res.statusCode = c; return res; }, json(b) { res.body = b; return res; },
    };
    await ctx.agentCallContext(req, res);
    return res;
  };
  const get = (callUuid, agentId = ME) => call({ agentId, params: { callUuid } });

  const cleanup = async () => {
    await q(`DELETE FROM call_tags WHERE call_uuid LIKE '5c000000-%'`);
    await q(`DELETE FROM agent_history WHERE call_uuid LIKE '5c000000-%'`);
    await q(`DELETE FROM calls WHERE call_uuid LIKE '5c000000-%'`);
    await q(`DELETE FROM queues WHERE name = $1`, [Q]);
  };
  const addCall = (n, { queue = Q, agent = null, enterAgo = 100, answerAgo = null } = {}) => q(
    `INSERT INTO calls (call_uuid, ani, queue_name, agent_id, start_time, queue_enter_time, agent_answer_time)
     VALUES ($1, '0501234567', $2, $3, now() - interval '200 seconds',
             CASE WHEN $4::int IS NULL THEN NULL ELSE now() - $4::int * interval '1 second' END,
             CASE WHEN $5::int IS NULL THEN NULL ELSE now() - $5::int * interval '1 second' END)`,
    [U(n), queue, agent, enterAgo, answerAgo]);
  const offer = (n, agent) => q(
    `INSERT INTO agent_history (call_uuid, agent_id, queue_name, ring_start, missed)
     VALUES ($1, $2, $3, now(), false)`, [U(n), agent, Q]);
  // created_at set explicitly: "menu order" = the order the IVR choices were written.
  const tag = (n, key, category, value, menu, at) => q(
    `INSERT INTO call_tags (call_uuid, category_key, category, value, digit, menu_name, created_at)
     VALUES ($1, $2, $3, $4, '1', $5, now() - $6::int * interval '1 second')`,
    [U(n), key, category, value, menu, at]);

  beforeAll(async () => {
    expect(process.env.DB_NAME).toMatch(/_test_/);
    ({ pool } = await import('../../../db/pool.js'));
    const { runMigrations } = await import('../../../db/migrationRunner.js');
    await runMigrations();
    ctx = await import('../../../controllers/agentCallContextController.js');
    await cleanup();
    await q(`INSERT INTO queues (name, display_name) VALUES ($1, 'Billing')`, [Q]);
    // 1: answered by me after 45 s in queue, three choices written in menu order (keys not alphabetical).
    await addCall(1, { agent: ME, enterAgo: 100, answerAgo: 55 });
    await offer(1, ME);
    await tag(1, 'language', 'Language', 'Arabic', 'Main menu', 90);
    await tag(1, 'reason', 'Reason', 'Billing', 'Billing menu', 80);
    await tag(1, 'account', null, 'Business', 'Billing menu', 70);
    // 2: ringing on me (offer only, no answer yet).
    await addCall(2, { enterAgo: 30 });
    await offer(2, ME);
    await tag(2, 'language', 'Language', 'English', 'Main menu', 25);
    // 3: another agent's call, with tags.
    await addCall(3, { agent: OTHER, enterAgo: 60, answerAgo: 50 });
    await offer(3, OTHER);
    await tag(3, 'reason', 'Reason', 'Secret', 'Billing menu', 55);
    // 4: answered by me (calls.agent_id only, no agent_history row), no tags.
    await addCall(4, { agent: ME, enterAgo: 40, answerAgo: 30 });
    // 5: offered to me, not a queue call (no queue_name) — tags are ignored.
    await addCall(5, { queue: null, enterAgo: null });
    await offer(5, ME);
    await tag(5, 'language', 'Language', 'Arabic', 'Main menu', 10);
    // 6: answered by me; tags written by the real ESL writer (saveCallTags) in event order, keys not alphabetical.
    await addCall(6, { agent: ME, enterAgo: 20, answerAgo: 10 });
    const { parseCallTags, saveCallTags } = await import('../../../services/callTags.js');
    await saveCallTags(U(6), parseCallTags({
      variable_cx_tag_zone: 'North', variable_cx_tagname_zone: 'Zone', variable_cx_tagmenu_zone: 'Main menu',
      variable_cx_tag_account: 'Business', variable_cx_tagname_account: 'Account', variable_cx_tagmenu_account: 'Billing',
      variable_cx_tag_mid: 'Late fee', variable_cx_tagname_mid: 'Reason', variable_cx_tagmenu_mid: 'Billing',
    }));
    // 7: answered by me, answer time before queue entry (clock skew).
    await addCall(7, { agent: ME, enterAgo: 20, answerAgo: 30 });
  });

  afterAll(async () => {
    if (!pool) return;
    await cleanup();
    await pool.end();
  });

  it('own answered call: queue display name, choices in menu order, wait = entry → answer', async () => {
    const res = await get(U(1));
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(
      ['answered_at', 'call_uuid', 'choices', 'queue', 'queue_enter_time', 'waited_seconds']);
    expect(res.body.call_uuid).toBe(U(1));
    expect(res.body.queue).toBe('Billing');
    expect(res.body.choices).toEqual([
      { category: 'Language', value: 'Arabic', menu: 'Main menu' },
      { category: 'Reason', value: 'Billing', menu: 'Billing menu' },
      { category: 'account', value: 'Business', menu: 'Billing menu' },   // no name typed → key
    ]);
    expect(res.body.waited_seconds).toBe(45);
    expect(res.body.queue_enter_time).not.toBeNull();
    expect(res.body.answered_at).not.toBeNull();
    expect(JSON.stringify(res.body)).not.toContain('0501234567');          // no caller number
  });

  it('ringing call offered to me: choices present, not answered → waited null', async () => {
    const res = await get(U(2));
    expect(res.statusCode).toBe(200);
    expect(res.body.choices).toEqual([{ category: 'Language', value: 'English', menu: 'Main menu' }]);
    expect(res.body.answered_at).toBeNull();
    expect(res.body.queue_enter_time).not.toBeNull();
    expect(res.body.waited_seconds).toBeNull();
  });

  it('answered by me without an agent_history row, no tags → choices []', async () => {
    const res = await get(U(4));
    expect(res.statusCode).toBe(200);
    expect(res.body.choices).toEqual([]);
    expect(res.body.waited_seconds).toBe(10);
  });

  it('not a queue call → queue null, choices [], waited null', async () => {
    const res = await get(U(5));
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ queue: null, choices: [], waited_seconds: null, answered_at: null });
  });

  it('another agent\'s call and an unknown id give the same 404', async () => {
    const other = await get(U(3));
    const unknown = await get(U(999));
    expect(other.statusCode).toBe(404);
    expect(unknown.statusCode).toBe(404);
    expect(other.body).toEqual({ error: 'Call not found' });
    expect(unknown.body).toEqual(other.body);
    expect((await get(U(3), OTHER)).statusCode).toBe(200);                // the owner can see it
  });

  it('tags written by saveCallTags come back in write order, not key order', async () => {
    const res = await get(U(6));
    expect(res.statusCode).toBe(200);
    expect(res.body.choices.map((c) => [c.category, c.value, c.menu])).toEqual([
      ['Zone', 'North', 'Main menu'], ['Account', 'Business', 'Billing'], ['Reason', 'Late fee', 'Billing']]);
  });

  it('answer before queue entry (clock skew) → waited null, not 0', async () => {
    const res = await get(U(7));
    expect(res.statusCode).toBe(200);
    expect(res.body.answered_at).not.toBeNull();
    expect(res.body.waited_seconds).toBeNull();
  });

  it('a bad call id is a 400, no lookup', async () => {
    for (const id of ['', ' ', 'x'.repeat(65), "a' OR '1'='1", '../calls', undefined]) {
      expect((await get(id)).statusCode).toBe(400);
    }
  });
});
