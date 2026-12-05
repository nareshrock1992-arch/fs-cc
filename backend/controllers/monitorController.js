// M3 — Supervisor monitoring: listen / whisper / barge (owner decisions 2026-12-05).
//
//   GET    /api/calls/monitor/current      → this supervisor's live monitor session (or null)
//   POST   /api/calls/:callUuid/monitor    → ring the supervisor's "phone for listening" and,
//                                            on answer, eavesdrop on the AGENT's call leg
//   PUT    /api/calls/:callUuid/monitor    → { mode: 'listen' | 'whisper' | 'barge' }
//   DELETE /api/calls/:callUuid/monitor    → hang up the supervisor's leg only
//
// Supervisor/admin only (router: requireSupervisor). Every start / mode change / stop is a
// row in supervisor_actions, so it appears in the Activity Log.
//
// FreeSWITCH: uses only ESL commands — `originate … &eavesdrop(<agent leg>)` (sent with bgapi so
// the shared ESL connection is never blocked while the supervisor's phone rings), `uuid_recv_dtmf`
// for the eavesdrop mode keys, `uuid_exists`, `uuid_getvar`, `uuid_kill`. No dialplan or
// mod_callcenter change; the customer's and the agent's legs are never modified.
//
// Eavesdrop keys (pressed on / injected into the supervisor's leg):
//   2 = talk to the eavesdropped leg (the agent) → whisper
//   3 = three-way (agent and customer hear the supervisor) → barge
//   0 = back to listen only
// We eavesdrop on the AGENT leg so that "2" can never reach the customer.
import { randomUUID } from 'crypto';
import { query } from '../db/pool.js';
import { config } from '../config/index.js';
import { eslApi, eslBgapi, cc } from '../services/eslService.js';
import { isUuid } from './callControlController.js';

export const MODE_DIGIT = Object.freeze({ listen: '0', whisper: '2', barge: '3' });

// supervisor username → { monitorUuid, callUuid, agentId, agentLeg, extension, mode, startedAt }
const sessions = new Map();
export const __sessions = sessions; // tests only

const actorOf = (req) => String(req.user?.username || req.user?.id || 'unknown');

/** Text that is safe inside an originate {var=value} list (no quotes, commas, braces, spaces). */
export function safeLabel(s) {
  return String(s ?? '').replace(/[^A-Za-z0-9_.@-]/g, '').slice(0, 40) || 'agent';
}

/** The originate command for a monitor leg. All inputs are validated by the caller. */
export function buildOriginate({ monitorUuid, extension, sipDomain, agentLeg, agentId }) {
  const vars = [
    `origination_uuid=${monitorUuid}`,
    `origination_caller_id_name='Listen ${safeLabel(agentId)}'`,
    'origination_caller_id_number=0000',
    'originate_timeout=30',
    'eavesdrop_enable_dtmf=true',
    'ignore_early_media=true',
  ].join(',');
  return `originate {${vars}}user/${extension}@${sipDomain} &eavesdrop(${agentLeg})`;
}

async function legAlive(uuid) {
  try { return (await eslApi(`uuid_exists ${uuid}`)).trim() === 'true'; } catch { return false; }
}

async function legAnswered(uuid) {
  try { return Number((await eslApi(`uuid_getvar ${uuid} answer_epoch`)).trim()) > 0; } catch { return false; }
}

async function audit(action, s, result, req) {
  await query(
    `INSERT INTO supervisor_actions (action, call_uuid, agent_id, channels, result, performed_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [action, s.callUuid, s.agentId, [s.agentLeg, s.monitorUuid].filter(isUuid), result, actorOf(req)]);
}

const publicView = (s) => s && ({
  callUuid: s.callUuid, agentId: s.agentId, extension: s.extension, mode: s.mode, startedAt: s.startedAt,
});

/** The session of this supervisor if their phone leg still exists; drops a stale one. */
async function liveSessionOf(req) {
  const who = actorOf(req);
  const s = sessions.get(who);
  if (!s) return null;
  if (await legAlive(s.monitorUuid)) return s;
  sessions.delete(who);
  return null;
}

export async function currentMonitor(req, res) {
  const s = await liveSessionOf(req);
  res.json({ session: publicView(s) ?? null });
}

export async function startMonitor(req, res) {
  const { callUuid } = req.params;
  if (!isUuid(callUuid)) return res.status(400).json({ error: 'Invalid call id' });

  const userId = Number(req.user?.id);
  const { rows: urows } = Number.isInteger(userId)
    ? await query('SELECT monitor_extension FROM users WHERE id = $1', [userId])
    : { rows: [] };
  const extension = urows[0]?.monitor_extension;
  if (!extension || !/^[0-9]{2,15}$/.test(extension)) {
    return res.status(409).json({ error: 'No phone for listening is set for your account. Ask an admin to set it in User Management.' });
  }
  const sipDomain = config.fs.sipDomain;
  if (!sipDomain || !/^[A-Za-z0-9.-]+$/.test(sipDomain)) {
    return res.status(500).json({ error: 'FS_SIP_DOMAIN is not configured — cannot ring the listening phone' });
  }

  const existing = await liveSessionOf(req);
  if (existing) {
    return res.status(409).json({ error: 'You are already listening to a call. Stop it first.', session: publicView(existing) });
  }

  const { rows } = await query('SELECT call_uuid, agent_id, end_time FROM calls WHERE call_uuid = $1', [callUuid]);
  const call = rows[0];
  if (!call) return res.status(404).json({ error: 'Call not found' });
  if (call.end_time) return res.status(409).json({ error: 'Call already ended' });
  if (!call.agent_id) return res.status(409).json({ error: 'This call is not with an agent yet' });

  let agentRow = null;
  try { agentRow = (await cc.agentList()).find((a) => a.name === call.agent_id) || null; }
  catch { return res.status(503).json({ error: 'FreeSWITCH is not reachable' }); }
  const agentLeg = agentRow?.uuid;
  if (!isUuid(agentLeg) || !(await legAlive(agentLeg))) {
    return res.status(409).json({ error: 'Call already ended' });
  }

  const s = {
    monitorUuid: randomUUID(), callUuid, agentId: call.agent_id, agentLeg, extension,
    mode: 'listen', startedAt: new Date().toISOString(),
  };
  try { eslBgapi(buildOriginate({ ...s, sipDomain })); }
  catch { return res.status(503).json({ error: 'FreeSWITCH is not reachable' }); }
  sessions.set(actorOf(req), s);
  await audit('monitor_listen', s, `ringing extension ${extension}`, req);
  console.warn(`[supervisor] ${actorOf(req)} started listening to ${callUuid} (agent ${s.agentId}) on ext ${extension}`);
  res.status(202).json({ session: publicView(s) });
}

export async function setMonitorMode(req, res) {
  const { callUuid } = req.params;
  const mode = req.body?.mode;
  if (!isUuid(callUuid)) return res.status(400).json({ error: 'Invalid call id' });
  if (!Object.hasOwn(MODE_DIGIT, mode)) return res.status(400).json({ error: 'mode must be listen, whisper or barge' });

  const s = await liveSessionOf(req);
  if (!s || s.callUuid !== callUuid) return res.status(404).json({ error: 'You are not listening to this call' });
  if (!(await legAnswered(s.monitorUuid))) return res.status(409).json({ error: 'Answer your phone first' });
  if (s.mode === mode) return res.json({ session: publicView(s) });

  let result;
  try { result = (await eslApi(`uuid_recv_dtmf ${s.monitorUuid} ${MODE_DIGIT[mode]}`)).trim(); }
  catch { return res.status(503).json({ error: 'FreeSWITCH is not reachable' }); }
  if (!result.startsWith('+OK')) {
    await audit(`monitor_${mode}`, s, `failed: ${result.slice(0, 200)}`, req);
    return res.status(502).json({ error: 'FreeSWITCH did not accept the change' });
  }
  s.mode = mode;
  await audit(`monitor_${mode}`, s, 'ok', req);
  res.json({ session: publicView(s) });
}

export async function stopMonitor(req, res) {
  const { callUuid } = req.params;
  if (!isUuid(callUuid)) return res.status(400).json({ error: 'Invalid call id' });
  const who = actorOf(req);
  const s = sessions.get(who);
  if (!s || s.callUuid !== callUuid) return res.status(404).json({ error: 'You are not listening to this call' });
  sessions.delete(who);
  let result = 'already ended';
  if (await legAlive(s.monitorUuid)) {
    try { result = (await eslApi(`uuid_kill ${s.monitorUuid} NORMAL_CLEARING`)).trim() || 'ok'; }
    catch (err) { result = err.message; }
  }
  await audit('monitor_stop', s, result, req);
  res.json({ stopped: true });
}
