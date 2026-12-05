// M3: supervisor monitoring (listen / whisper / barge).
import { describe, it, expect, vi, beforeEach } from 'vitest';

const query = vi.fn();
const eslApi = vi.fn();
const eslBgapi = vi.fn();
const agentList = vi.fn();
vi.mock('../../../db/pool.js', () => ({ query }));
vi.mock('../../../config/index.js', () => ({ config: { fs: { sipDomain: '192.168.1.124' } } }));
vi.mock('../../../services/eslService.js', () => ({ eslApi, eslBgapi, cc: { agentList } }));

const m = await import('../../../controllers/monitorController.js');
const { config } = await import('../../../config/index.js');

const CALL = 'ab3bffe7-20c2-474c-a3a8-0926e49b5d74';
const AGENT_LEG = '724e107e-05ec-4f8d-b242-97fe0da4ce27';
const SUP = { id: 7, username: 'sara', role: 'supervisor' };
const res = () => { const r = {}; r.status = vi.fn(() => r); r.json = vi.fn(() => r); return r; };
const req = (extra = {}) => ({ params: { callUuid: CALL }, body: {}, user: SUP, ...extra });

// ESL answers by command prefix.
function esl({ exists = {}, answer = '1733390000', dtmf = '+OK', kill = '+OK' } = {}) {
  eslApi.mockImplementation(async (cmd) => {
    if (cmd.startsWith('uuid_exists ')) return exists[cmd.slice(12)] === false ? 'false' : 'true';
    if (cmd.startsWith('uuid_getvar ')) return answer;
    if (cmd.startsWith('uuid_recv_dtmf ')) return dtmf;
    if (cmd.startsWith('uuid_kill ')) return kill;
    return '-ERR unexpected';
  });
}

/** DB: users lookup, then calls lookup, then any INSERTs. */
function db({ ext = '2001', call = { call_uuid: CALL, agent_id: 'wednesday@default', end_time: null } } = {}) {
  query.mockImplementation(async (sql) => {
    if (sql.startsWith('SELECT monitor_extension')) return { rows: ext === undefined ? [] : [{ monitor_extension: ext }] };
    if (sql.startsWith('SELECT call_uuid')) return { rows: call ? [call] : [] };
    return { rows: [] };
  });
}

const audits = () => query.mock.calls.filter((c) => c[0].includes('INSERT INTO supervisor_actions')).map((c) => c[1]);

beforeEach(() => {
  query.mockReset(); eslApi.mockReset(); eslBgapi.mockReset(); agentList.mockReset();
  m.__sessions.clear();
  config.fs.sipDomain = '192.168.1.124';
  agentList.mockResolvedValue([{ name: 'wednesday@default', uuid: AGENT_LEG }]);
  esl(); db();
});

describe('buildOriginate', () => {
  it('rings the supervisor extension and eavesdrops on the agent leg, with safe caller-id text', () => {
    const cmd = m.buildOriginate({ monitorUuid: 'MU', extension: '2001', sipDomain: 'pbx.local',
      agentLeg: AGENT_LEG, agentId: "wed'nes,day}@default x" });
    expect(cmd).toBe(`originate {origination_uuid=MU,origination_caller_id_name='Listen wednesday@defaultx',`
      + `origination_caller_id_number=0000,originate_timeout=30,eavesdrop_enable_dtmf=true,ignore_early_media=true}`
      + `user/2001@pbx.local &eavesdrop(${AGENT_LEG})`);
  });
  it('mode keys: listen 0, whisper 2 (agent only), barge 3', () => {
    expect(m.MODE_DIGIT).toEqual({ listen: '0', whisper: '2', barge: '3' });
  });
});

describe('startMonitor', () => {
  it('rejects a malformed call id before any lookup', async () => {
    const r = res();
    await m.startMonitor(req({ params: { callUuid: 'x; reloadxml' } }), r);
    expect(r.status).toHaveBeenCalledWith(400);
    expect(query).not.toHaveBeenCalled();
    expect(eslBgapi).not.toHaveBeenCalled();
  });

  it('409 with a clear message when no phone for listening is set', async () => {
    db({ ext: null });
    const r = res();
    await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json.mock.calls[0][0].error).toMatch(/phone for listening/i);
    expect(eslBgapi).not.toHaveBeenCalled();
  });

  it('500 when FS_SIP_DOMAIN is missing or unsafe', async () => {
    config.fs.sipDomain = 'pbx local;x';
    const r = res();
    await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(500);
    expect(eslBgapi).not.toHaveBeenCalled();
  });

  it('404 unknown call; 409 ended call; 409 call not with an agent', async () => {
    db({ call: null }); let r = res(); await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(404);
    db({ call: { call_uuid: CALL, agent_id: 'a', end_time: '2026-12-05T10:00:00Z' } }); r = res(); await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json.mock.calls[0][0].error).toBe('Call already ended');
    db({ call: { call_uuid: CALL, agent_id: null, end_time: null } }); r = res(); await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(eslBgapi).not.toHaveBeenCalled();
  });

  it('409 when the agent leg is gone in FreeSWITCH', async () => {
    esl({ exists: { [AGENT_LEG]: false } });
    const r = res();
    await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(eslBgapi).not.toHaveBeenCalled();
  });

  it('starts: one bgapi originate (never a blocking api), session kept, audit row written', async () => {
    const r = res();
    await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(202);
    expect(eslBgapi).toHaveBeenCalledTimes(1);
    const cmd = eslBgapi.mock.calls[0][0];
    expect(cmd).toMatch(/^originate \{origination_uuid=[0-9a-f-]{36},/);
    expect(cmd).toContain(`}user/2001@192.168.1.124 &eavesdrop(${AGENT_LEG})`);
    expect(eslApi.mock.calls.some((c) => c[0].startsWith('originate'))).toBe(false);
    const [row] = audits();
    expect(row[0]).toBe('monitor_listen');
    expect(row.slice(1, 3)).toEqual([CALL, 'wednesday@default']);
    expect(row[3]).toEqual([AGENT_LEG, expect.stringMatching(/^[0-9a-f-]{36}$/)]);
    expect(row[5]).toBe('sara');
    expect(r.json.mock.calls[0][0].session).toMatchObject({ callUuid: CALL, mode: 'listen', extension: '2001' });
  });

  it('refuses a second listen while the first phone leg is still up; allows it after that leg ended', async () => {
    await m.startMonitor(req(), res());
    let r = res();
    await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(409);
    const first = m.__sessions.get('sara').monitorUuid;
    esl({ exists: { [first]: false } });
    r = res();
    await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(202);
    expect(eslBgapi).toHaveBeenCalledTimes(2);
  });

  it('503 when ESL is down', async () => {
    eslBgapi.mockImplementation(() => { throw new Error('ESL not connected'); });
    const r = res();
    await m.startMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(503);
    expect(m.__sessions.size).toBe(0);
  });
});

describe('setMonitorMode', () => {
  beforeEach(async () => { await m.startMonitor(req(), res()); query.mockClear(); });
  const mu = () => m.__sessions.get('sara').monitorUuid;

  it('400 for an unknown mode', async () => {
    const r = res();
    await m.setMonitorMode(req({ body: { mode: 'record' } }), r);
    expect(r.status).toHaveBeenCalledWith(400);
  });

  it('404 when this supervisor is not listening to that call', async () => {
    const r = res();
    await m.setMonitorMode(req({ body: { mode: 'whisper' }, user: { id: 8, username: 'omar', role: 'supervisor' } }), r);
    expect(r.status).toHaveBeenCalledWith(404);
  });

  it('409 "Answer your phone first" before the supervisor answers', async () => {
    esl({ answer: '0' });
    const r = res();
    await m.setMonitorMode(req({ body: { mode: 'whisper' } }), r);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(eslApi.mock.calls.some((c) => c[0].startsWith('uuid_recv_dtmf'))).toBe(false);
  });

  it('whisper → key 2, barge → key 3, listen → key 0, each audited', async () => {
    for (const [mode, key] of [['whisper', '2'], ['barge', '3'], ['listen', '0']]) {
      const r = res();
      await m.setMonitorMode(req({ body: { mode } }), r);
      expect(r.json.mock.calls[0][0].session.mode).toBe(mode);
      expect(eslApi).toHaveBeenCalledWith(`uuid_recv_dtmf ${mu()} ${key}`);
    }
    expect(audits().map((a) => [a[0], a[4]])).toEqual([
      ['monitor_whisper', 'ok'], ['monitor_barge', 'ok'], ['monitor_listen', 'ok']]);
  });

  it('502 and an audit row when FreeSWITCH refuses the key', async () => {
    esl({ dtmf: '-ERR no such channel' });
    const r = res();
    await m.setMonitorMode(req({ body: { mode: 'barge' } }), r);
    expect(r.status).toHaveBeenCalledWith(502);
    expect(m.__sessions.get('sara').mode).toBe('listen');
    expect(audits()[0][4]).toMatch(/^failed/);
  });
});

describe('stopMonitor + currentMonitor', () => {
  it('hangs up only the supervisor leg and audits the stop', async () => {
    await m.startMonitor(req(), res());
    const mu = m.__sessions.get('sara').monitorUuid;
    query.mockClear();
    const r = res();
    await m.stopMonitor(req(), r);
    expect(r.json).toHaveBeenCalledWith({ stopped: true });
    const kills = eslApi.mock.calls.map((c) => c[0]).filter((c) => c.startsWith('uuid_kill'));
    expect(kills).toEqual([`uuid_kill ${mu} NORMAL_CLEARING`]);
    expect(audits()[0][0]).toBe('monitor_stop');
    expect(m.__sessions.size).toBe(0);
  });

  it('404 when nothing to stop', async () => {
    const r = res();
    await m.stopMonitor(req(), r);
    expect(r.status).toHaveBeenCalledWith(404);
  });

  it('current: the live session, or null once the phone leg is gone', async () => {
    await m.startMonitor(req(), res());
    let r = res();
    await m.currentMonitor(req(), r);
    expect(r.json.mock.calls[0][0].session).toMatchObject({ callUuid: CALL, mode: 'listen' });
    esl({ exists: { [m.__sessions.get('sara').monitorUuid]: false } });
    r = res();
    await m.currentMonitor(req(), r);
    expect(r.json).toHaveBeenCalledWith({ session: null });
  });
});
