// F-1b D1 — one caller-number rule, applied on the server at every staff reply boundary.
import { describe, it, expect, vi } from 'vitest';
import {
  maskNumber, maskName, canSeeCallerId, maskRow, maskDeep, maskCallerReplies, forUser,
} from '../../../services/callerMask.js';

vi.mock('../../../db/pool.js', () => ({ query: vi.fn(async () => ({ rows: [] })) }));

const RAW = '+971501234567';
const SUP = { id: 2, role: 'supervisor', permissions: ['view_reports'] };
const SUP_VCI = { id: 3, role: 'supervisor', permissions: ['view_caller_id'] };
const ADMIN = { id: 1, role: 'admin', permissions: [] };

describe('maskNumber — last four digits', () => {
  it.each([
    [RAW, '•••• 4567'], ['+971 50 123 4567', '•••• 4567'], ['0501234567', '•••• 4567'],
    ['12345', '•••• 2345'], ['1234', '••••'], ['1001', '••••'], ['anonymous', '••••'],
    [9715012345, '•••• 2345'], ['', null], [null, null], [undefined, null],
  ])('%s → %s', (input, out) => expect(maskNumber(input)).toBe(out));
});

describe('who sees full numbers', () => {
  it('admin and view_caller_id yes; others, agents and nobody no', () => {
    expect(canSeeCallerId(ADMIN)).toBe(true);
    expect(canSeeCallerId(SUP_VCI)).toBe(true);
    expect(canSeeCallerId(SUP)).toBe(false);
    expect(canSeeCallerId({ role: 'agent', permissions: ['view_caller_id'] })).toBe(false);
    expect(canSeeCallerId(null)).toBe(false);
  });
});

describe('names', () => {
  it('a number copied into the name is masked; a real name stays', () => {
    expect(maskName(RAW)).toBe('•••• 4567');
    expect(maskName('Priya Sharma')).toBe('Priya Sharma');
    expect(maskRow({ ani: RAW, caller_name: RAW, queue: 'sales' })).toEqual({ ani: '•••• 4567', caller_name: '•••• 4567', queue: 'sales' });
  });
});

describe('maskDeep — nested replies', () => {
  it('masks every caller field at any depth and leaves everything else', () => {
    const body = {
      data: [{ call_uuid: 'u1', ani: RAW, dnis: '5000', cid_name: RAW, agent: { currentCall: { callerNumber: RAW } } }],
      meta: { total: 1, at: new Date(0) },
    };
    const out = maskDeep(body);
    expect(JSON.stringify(out)).not.toContain('501234567');
    expect(out.data[0].dnis).toBe('5000');
    expect(out.data[0].agent.currentCall.callerNumber).toBe('•••• 4567');
    expect(out.meta.at).toBeInstanceOf(Date);
    expect(body.data[0].ani).toBe(RAW);   // the original is not changed
  });
  it('route-specific number fields (callbacks: number)', () => {
    expect(maskDeep({ number: RAW }, { numberFields: ['number'] })).toEqual({ number: '•••• 4567' });
    expect(maskDeep({ number: 3 })).toEqual({ number: 3 });
  });
  it('forUser leaves rows unchanged only for allowed users', () => {
    expect(forUser(ADMIN, [{ ani: RAW }])).toEqual([{ ani: RAW }]);
    expect(forUser(SUP, [{ ani: RAW }])).toEqual([{ ani: '•••• 4567' }]);
  });
});

describe('maskCallerReplies middleware', () => {
  const run = (user, body, opts) => {
    const sent = [];
    const res = { json: (b) => { sent.push(b); return res; } };
    maskCallerReplies(opts)({ user }, res, () => {});
    res.json(body);
    return sent[0];
  };
  it('masks for a supervisor without view_caller_id; full for admin and view_caller_id', () => {
    const body = { rows: [{ ani: RAW, caller_name: 'Priya' }] };
    expect(run(SUP, body).rows[0].ani).toBe('•••• 4567');
    expect(run(SUP_VCI, body).rows[0].ani).toBe(RAW);
    expect(run(ADMIN, body).rows[0].ani).toBe(RAW);
  });
  it('callbacks number field', () => {
    expect(run(SUP, [{ number: RAW }], { extraNumberFields: ['number'] })[0].number).toBe('•••• 4567');
  });
});

describe('every staff call-data router masks before any route runs', () => {
  it.each(['calls', 'stats', 'reports', 'callbacks', 'quality'])('/api/%s', async (name) => {
    const router = (await import(`../../../routes/${name}.js`)).default;
    const first = router.stack.findIndex((l) => l.route);
    const mask = router.stack.findIndex((l) => !l.route && l.handle?.length === 3 && /canSeeCallerId/.test(String(l.handle)));
    expect(mask).toBeGreaterThanOrEqual(0);
    expect(mask).toBeLessThan(first);
  });
});

describe('Call History search by caller number needs view_caller_id', () => {
  it('without it the search covers dialled number and call id only', async () => {
    const { query } = await import('../../../db/pool.js');
    const { supervisorCallHistory } = await import('../../../controllers/historyController.js');
    const res = { json: () => res, status: () => res, setHeader: () => {} };
    for (const [user, hasAni] of [[SUP, false], [SUP_VCI, true], [ADMIN, true]]) {
      query.mockClear();
      await supervisorCallHistory({ user, query: { search: '4567' } }, res).catch(() => {});
      const sql = query.mock.calls.map((c) => String(c[0])).join('\n');
      expect(sql).toContain('c.dnis ILIKE');
      expect(/c\.ani ILIKE/.test(sql)).toBe(hasAni);
    }
  });
});

describe('F-1b review fixes', () => {
  it('mod_callcenter member rows (cid_number / cid_name) are masked', () => {
    expect(maskDeep([{ uuid: 'm1', cid_number: RAW, cid_name: RAW, state: 'Waiting' }]))
      .toEqual([{ uuid: 'm1', cid_number: '•••• 4567', cid_name: '•••• 4567', state: 'Waiting' }]);
  });
  it('fails closed below the depth limit (nothing deep goes out unmasked)', () => {
    let deep = { ani: RAW };
    for (let i = 0; i < 12; i++) deep = { next: deep };
    expect(JSON.stringify(maskDeep(deep))).not.toContain('4567');
  });
});

describe('F-1b follow-up tests', () => {
  const runLayer = async (name, user, body) => {
    const router = (await import(`../../../routes/${name}.js`)).default;
    const layer = router.stack.find((l) => !l.route && /canSeeCallerId/.test(String(l.handle)));
    const sent = [];
    const res = { json: (b) => { sent.push(b); return res; } };
    layer.handle({ user }, res, () => {});
    res.json(body);
    return sent[0];
  };
  it('/api/callbacks masks the callback number for a masked supervisor; full for view_caller_id and admin', async () => {
    const body = { callbacks: [{ id: 7, number: RAW, ani: RAW, status: 'pending' }] };
    expect(await runLayer('callbacks', SUP, body)).toEqual({ callbacks: [{ id: 7, number: '•••• 4567', ani: '•••• 4567', status: 'pending' }] });
    expect((await runLayer('callbacks', SUP_VCI, body)).callbacks[0].number).toBe(RAW);
    expect((await runLayer('callbacks', ADMIN, body)).callbacks[0].number).toBe(RAW);
  });
  it('only callbacks treats `number` as a caller number (calls router leaves a plain `number` alone)', async () => {
    expect((await runLayer('calls', SUP, { number: 12 })).number).toBe(12);
  });
  it('caller_id_name holding a number is masked; a real name stays', () => {
    expect(maskDeep({ caller_id_name: RAW })).toEqual({ caller_id_name: '•••• 4567' });
    expect(maskDeep({ caller_id_name: 'Priya Sharma' })).toEqual({ caller_id_name: 'Priya Sharma' });
  });
});
