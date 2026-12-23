/**
 * Owner decision 2026-12-23: a switched-off agent (agents.active = false) can never be
 * Available or On Break — refused on the API (409, no FreeSWITCH command) and corrected on
 * the FreeSWITCH event path (one 'Logged Out' command, never a hang-up, no loops).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../db/pool.js', () => ({ query: vi.fn() }));
vi.mock('../../../services/eslService.js', () => ({
  cc: { agentSetStatus: vi.fn(async () => '+OK'), agentSetState: vi.fn(), agentDel: vi.fn(), agentAdd: vi.fn() },
  isConnected: vi.fn(() => true),
}));
vi.mock('../../../services/auditService.js', () => ({ writeAudit: vi.fn(async () => {}), staffActor: (req) => ({ actor: req.user?.username, actorRole: req.user?.role }) }));
vi.mock('../../../services/agentSessionService.js', () => ({ handleStatusTransition: vi.fn() }));
vi.mock('../../../services/socketRegistry.js', () => ({ revokeSockets: vi.fn() }));
const presence = { agentLoggedOut: vi.fn() };
vi.mock('../../../services/phonePresenceService.js', () => ({ getPhonePresence: () => presence, phoneStatusOf: () => 'none' }));

const { query } = await import('../../../db/pool.js');
const { cc } = await import('../../../services/eslService.js');
const { writeAudit } = await import('../../../services/auditService.js');
const { setAgentStatus } = await import('../../../controllers/agentsController.js');
const { createSwitchedOffGuard, COOLDOWN_MS, COMMAND_TIMEOUT_MS, MIN_RECHECK_MS } = await import('../../../services/switchedOffGuard.js');

function res() { const r = {}; r.status = vi.fn(() => r); r.json = vi.fn((b) => { r.body = b; return r; }); return r; }
const admin = { username: 'admin', role: 'admin' };
const row = (active) => ({ rows: [{ status: 'Logged Out', active }] });
const writes = () => query.mock.calls.filter(([s]) => !/^SELECT/.test(String(s).trim()));

beforeEach(() => { vi.clearAllMocks(); });

describe('API: PUT/POST /agents/:id/status', () => {
  for (const status of ['Available', 'On Break']) {
    it(`switched-off agent → ${status}: 409 agent_switched_off, no FreeSWITCH command, nothing written`, async () => {
      query.mockResolvedValueOnce(row(false));
      const r = res();
      await setAgentStatus({ params: { agentId: 'a1' }, body: { status }, user: admin }, r);
      expect(r.status).toHaveBeenCalledWith(409);
      expect(r.body.code).toBe('agent_switched_off');
      expect(r.body.error).toMatch(/switched off/i);
      expect(cc.agentSetStatus).not.toHaveBeenCalled();
      expect(writes()).toHaveLength(0);
      expect(writeAudit).not.toHaveBeenCalled();
    });
  }

  it('switched-off agent → Logged Out is still allowed (same as today)', async () => {
    query.mockResolvedValue(row(false));
    const r = res();
    await setAgentStatus({ params: { agentId: 'a1' }, body: { status: 'Logged Out' }, user: admin }, r);
    expect(r.status).not.toHaveBeenCalled();
    expect(cc.agentSetStatus).toHaveBeenCalledWith('a1', 'Logged Out');
    expect(r.body).toEqual({ agentId: 'a1', status: 'Logged Out' });
  });

  it('active agent → Available works exactly as before', async () => {
    query.mockResolvedValue(row(true));
    const r = res();
    await setAgentStatus({ params: { agentId: 'a1' }, body: { status: 'Available' }, user: admin }, r);
    expect(r.status).not.toHaveBeenCalled();
    expect(cc.agentSetStatus).toHaveBeenCalledTimes(1);
    expect(cc.agentSetStatus).toHaveBeenCalledWith('a1', 'Available');
    expect(writeAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'AGENT_STATUS_SET', newValue: { status: 'Available' } }));
  });

  it('switched off in parallel (after the check): database not set Available, 409, no audit or state log', async () => {
    query.mockResolvedValueOnce(row(true))                 // check: still active
      .mockResolvedValueOnce({ rows: [], rowCount: 0 });   // UPDATE: now switched off → 0 rows
    const r = res();
    await setAgentStatus({ params: { agentId: 'a1' }, body: { status: 'Available' }, user: admin }, r);
    expect(r.status).toHaveBeenCalledWith(409);
    const upd = writes()[0];
    expect(String(upd[0])).toMatch(/AND \(active IS NOT FALSE OR \$4::bool\)/);
    expect(upd[1][3]).toBe(false);                         // not Logged Out → the active condition applies
    expect(writes()).toHaveLength(1);                      // no state log row
    expect(writeAudit).not.toHaveBeenCalled();
  });

  it('unknown agent → 404, no FreeSWITCH command', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const r = res();
    await setAgentStatus({ params: { agentId: 'ghost' }, body: { status: 'Available' }, user: admin }, r);
    expect(r.status).toHaveBeenCalledWith(404);
    expect(cc.agentSetStatus).not.toHaveBeenCalled();
  });

  it('invalid status is still 400 before any lookup', async () => {
    const r = res();
    await setAgentStatus({ params: { agentId: 'a1' }, body: { status: 'Busy' }, user: admin }, r);
    expect(r.status).toHaveBeenCalledWith(400);
    expect(query).not.toHaveBeenCalled();
  });
});

describe('FreeSWITCH event path: switchedOffGuard', () => {
  function make({ active = false, missing = false, dbError = false, t = 0 } = {}) {
    const clock = { t };
    const db = vi.fn(async () => { if (dbError) throw new Error('db down'); return { rows: missing ? [] : [{ active }] }; });
    const setStatus = vi.fn(async () => '+OK');
    const audit = vi.fn(async () => {});
    const log = { warn: vi.fn(), error: vi.fn() };
    const timers = [];   // pending timers (re-checks and command time limits): { fn, ms }
    const schedule = vi.fn((fn, ms) => { const t = { fn, ms }; timers.push(t); return t; });
    const cancel = vi.fn((t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); });
    const g = createSwitchedOffGuard({ setStatus, db, audit, now: () => clock.t, log, schedule, cancel });
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const fireNext = async () => { const t = timers.shift(); clock.t += t.ms; t.fn(); await tick(); await tick(); };
    const runTimers = async (max = 20) => { while (timers.length && max-- > 0) await fireNext(); };
    const rechecks = () => timers.filter((t) => t.ms !== COMMAND_TIMEOUT_MS);
    return { g, db, setStatus, audit, log, clock, schedule, timers, runTimers, fireNext, rechecks, tick };
  }

  it('switched-off agent reported Available → exactly one Logged Out command, audit row, status not stored', async () => {
    const { g, setStatus, audit } = make();
    expect(await g.onStatusEvent('a1', 'Available')).toBe(true);
    expect(setStatus).toHaveBeenCalledTimes(1);
    expect(setStatus).toHaveBeenCalledWith('a1', 'Logged Out');
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'AGENT_STATUS_CORRECTED', entityId: 'a1',
      oldValue: { status: 'Available' }, newValue: { status: 'Logged Out', reason: 'agent_switched_off', result: 'ok' } }));
  });

  it('On Break and "Available (On Demand)" are corrected too', async () => {
    for (const s of ['On Break', 'Available (On Demand)']) {
      const { g, setStatus } = make();
      expect(await g.onStatusEvent('a1', s)).toBe(true);
      expect(setStatus).toHaveBeenCalledWith('a1', 'Logged Out');
    }
  });

  it('only a status command is sent — never a hang-up, state or other command', async () => {
    const { g, setStatus } = make();
    await g.onStatusEvent('a1', 'Available');
    expect(setStatus.mock.calls).toEqual([['a1', 'Logged Out']]);
  });

  it('no loop: the correction\'s own Logged Out event needs no lookup and no command', async () => {
    const { g, db, setStatus } = make();
    await g.onStatusEvent('a1', 'Available');
    expect(await g.onStatusEvent('a1', 'Logged Out')).toBe(false);
    expect(db).toHaveBeenCalledTimes(1);
    expect(setStatus).toHaveBeenCalledTimes(1);
  });

  it('no command storm: repeated Available within the cooldown → blocked, ONE re-check scheduled for the cooldown end', async () => {
    const { g, setStatus, log, clock, rechecks } = make();
    await g.onStatusEvent('a1', 'Available');
    clock.t = 1000;
    expect(await g.onStatusEvent('a1', 'Available')).toBe(true);
    expect(await g.onStatusEvent('a1', 'On Break')).toBe(true);
    expect(await g.onStatusEvent('a1', 'Available')).toBe(true);
    expect(setStatus).toHaveBeenCalledTimes(1);          // nothing sent during the cooldown
    expect(rechecks()).toHaveLength(1);                  // at most one pending re-check per agent
    expect(rechecks()[0].ms).toBe(COOLDOWN_MS - 1000);   // runs exactly when the cooldown ends
    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/after the cooldown/));
  });

  it('the re-check corrects a status that arrived during the cooldown (FreeSWITCH would otherwise stay Available)', async () => {
    const { g, setStatus, runTimers } = make();
    await g.onStatusEvent('a1', 'Available');
    await g.onStatusEvent('a1', 'Available');            // set again within 5 s
    await runTimers();
    expect(setStatus.mock.calls).toEqual([['a1', 'Logged Out'], ['a1', 'Logged Out']]);
  });

  it('the re-check does nothing if the agent was switched on meanwhile', async () => {
    const h = make();
    await h.g.onStatusEvent('a1', 'Available');
    await h.g.onStatusEvent('a1', 'Available');
    h.db.mockResolvedValue({ rows: [{ active: true }] });
    await h.runTimers();
    expect(h.setStatus).toHaveBeenCalledTimes(1);
  });

  it('a quiet agent gets no re-check: one event → one command, no timer left', async () => {
    const { g, timers } = make();
    await g.onStatusEvent('a1', 'Available');
    expect(timers).toHaveLength(0);                      // the command time limit was cancelled
  });

  it('re-check never sooner than MIN_RECHECK_MS, even right at the cooldown end', async () => {
    const { g, clock, rechecks } = make();
    await g.onStatusEvent('a1', 'Available');
    clock.t = COOLDOWN_MS - 1;
    await g.onStatusEvent('a1', 'Available');
    expect(rechecks()[0].ms).toBe(MIN_RECHECK_MS);
  });

  it('hanging FreeSWITCH command: times out as failed, no polling loop while in flight, one re-check after', async () => {
    const { g, db, setStatus, audit, rechecks, timers, fireNext } = make();
    setStatus.mockImplementationOnce(() => new Promise(() => {}));   // never answers (ESL dropped)
    const p1 = g.onStatusEvent('a1', 'Available');
    await vi.waitFor(() => expect(setStatus).toHaveBeenCalledTimes(1));
    for (let i = 0; i < 5; i++) expect(await g.onStatusEvent('a1', 'Available')).toBe(true);
    expect(rechecks()).toHaveLength(0);                  // nothing scheduled while the command runs
    const dbBefore = db.mock.calls.length;
    expect(timers.map((t) => t.ms)).toEqual([COMMAND_TIMEOUT_MS]);
    await fireNext();                                    // the time limit fires
    await p1;
    expect(audit.mock.calls[0][0].newValue.result).toBe('failed');
    expect(rechecks()).toHaveLength(1);                  // exactly one re-check, after the flight
    expect(rechecks()[0].ms).toBeGreaterThanOrEqual(MIN_RECHECK_MS);
    expect(db.mock.calls.length).toBe(dbBefore);         // no database polling meanwhile
    await fireNext();                                    // the re-check corrects once more
    expect(setStatus).toHaveBeenCalledTimes(2);
  });

  it('parallel events while a correction is in flight → one command now, one re-check later', async () => {
    const { g, setStatus, timers } = make();
    let release; setStatus.mockImplementationOnce(() => new Promise((r) => { release = r; }));
    const p1 = g.onStatusEvent('a1', 'Available');
    await vi.waitFor(() => expect(setStatus).toHaveBeenCalledTimes(1));
    expect(await g.onStatusEvent('a1', 'On Break')).toBe(true);
    release('+OK'); await p1;
    expect(setStatus).toHaveBeenCalledTimes(1);
    expect(timers).toHaveLength(1);                      // the time limit is cancelled; one re-check, scheduled when the command ended
  });

  it('active agent: no command, event handled as today', async () => {
    const { g, setStatus, audit } = make({ active: true });
    expect(await g.onStatusEvent('a1', 'Available')).toBe(false);
    expect(setStatus).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('unknown agent: no command, existing handling unchanged', async () => {
    const { g, setStatus } = make({ missing: true });
    expect(await g.onStatusEvent('ghost', 'Available')).toBe(false);
    expect(setStatus).not.toHaveBeenCalled();
  });

  it('database error: fail open for calls — no command, event handled as today', async () => {
    const { g, setStatus, log } = make({ dbError: true });
    expect(await g.onStatusEvent('a1', 'Available')).toBe(false);
    expect(setStatus).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalled();
  });

  it('FreeSWITCH command throws: still blocked, logged, audited as failed, no retry storm', async () => {
    const { g, setStatus, log, audit } = make();
    setStatus.mockRejectedValueOnce(new Error('ESL not connected'));
    expect(await g.onStatusEvent('a1', 'Available')).toBe(true);
    expect(log.error).toHaveBeenCalledWith(expect.stringMatching(/could not set/));
    expect(audit.mock.calls[0][0].newValue.result).toBe('failed');
    expect(await g.onStatusEvent('a1', 'Available')).toBe(true);   // within cooldown
    expect(setStatus).toHaveBeenCalledTimes(1);
  });

  it('FreeSWITCH answers -ERR: counted as failed (not logged as corrected)', async () => {
    const { g, setStatus, log, audit } = make();
    setStatus.mockResolvedValueOnce('-ERR Invalid Agent!\n');
    await g.onStatusEvent('a1', 'Available');
    expect(log.error).toHaveBeenCalledWith(expect.stringMatching(/-ERR Invalid Agent/));
    expect(log.warn).not.toHaveBeenCalledWith(expect.stringMatching(/set Logged Out again/));
    expect(audit.mock.calls[0][0].newValue.result).toBe('failed');
  });

  it('a correction hanging longer than the cooldown: a second event still sends no second command', async () => {
    const { g, setStatus, clock } = make();
    let release; setStatus.mockImplementationOnce(() => new Promise((r) => { release = r; }));
    const p1 = g.onStatusEvent('a1', 'Available');
    await vi.waitFor(() => expect(setStatus).toHaveBeenCalledTimes(1));
    clock.t = COOLDOWN_MS * 3;                        // cooldown long over, command still hanging
    expect(await g.onStatusEvent('a1', 'Available')).toBe(true);
    expect(setStatus).toHaveBeenCalledTimes(1);       // in-flight protection, not the cooldown
    release('+OK'); await p1;
  });

  it('agents are independent', async () => {
    const { g, setStatus } = make();
    await g.onStatusEvent('a1', 'Available');
    await g.onStatusEvent('a2', 'Available');
    expect(setStatus.mock.calls).toEqual([['a1', 'Logged Out'], ['a2', 'Logged Out']]);
  });

  it('empty agent or status: ignored', async () => {
    const { g, db } = make();
    expect(await g.onStatusEvent('', 'Available')).toBe(false);
    expect(await g.onStatusEvent('a1', null)).toBe(false);
    expect(db).not.toHaveBeenCalled();
  });
});
