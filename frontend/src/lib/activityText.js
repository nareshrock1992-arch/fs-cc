// Activity log (M2 Part B): one plain-language sentence per recorded change.
// Admin's words, not field names (TASTE). Unknown actions fall back to a readable form.

import { QUALITY_SENTENCES } from './quality.js';

const q = (v) => (v == null || v === '' ? '' : `"${v}"`);
const list = (arr) => (Array.isArray(arr) && arr.length ? arr.join(', ') : 'none');
const onOff = (b) => (b ? 'on' : 'off');

const PERMISSION_WORDS = {
  view_reports: 'view reports',
  change_agent_state: 'change agent state',
  manage_break_codes: 'manage break codes',
  manage_dispositions: 'manage call outcomes',
  manage_business_hours: 'manage business hours',
  view_caller_id: 'see full caller ID',
  view_activity_log: 'view activity log',
  evaluate_calls: 'evaluate calls',
};
const perms = (arr) => list((arr || []).map((p) => PERMISSION_WORDS[p] || p));

// Bookkeeping columns that change on every save and mean nothing to an admin.
const IGNORED_FIELDS = new Set(['id', 'created_at', 'updated_at', 'updated_by', 'created_by']);
// Never shown, even if a server ever sent one (PINs, passwords, hashes, tokens).
const SECRET_FIELD = /(^|_)(pin|password|passwd|secret|token|hash)(_|$)/i;

function diffFields(oldV, newV) {
  if (!oldV || !newV) return '';
  const changes = Object.keys(newV)
    .filter((k) => !IGNORED_FIELDS.has(k) && !SECRET_FIELD.test(k) && JSON.stringify(oldV[k]) !== JSON.stringify(newV[k]))
    .map((k) => `${k.replace(/_/g, ' ')}: ${oldV[k] ?? '—'} → ${newV[k] ?? '—'}`);
  return changes.length ? ` (${changes.join('; ')})` : '';
}

// Queue settings in the words of the Queues page.
const STRATEGY_WORDS = {
  'longest-idle-agent': 'Longest Idle Agent', 'agent-with-least-talk-time': 'Least Talk Time',
  'round-robin': 'Round Robin', 'top-down': 'Top Down (by tier)', 'ring-all': 'Ring All',
  'agent-with-fewest-calls': 'Fewest Calls', 'sequentially-by-agent-order': 'Sequential by Agent Order',
  'ring-progressively': 'Ring Progressively', random: 'Random',
};
const QUEUE_FIELD_WORDS = {
  display_name: ['name', q],
  strategy: ['call distribution', (v) => STRATEGY_WORDS[v] || v],
  max_wait_time: ['max wait', (v) => (Number(v) === 0 ? 'no limit' : `${v} s`)],
  max_queue_size: ['max callers waiting', (v) => v],
  agent_no_answer_status: ['after missed calls the agent is set to', (v) => v],
  sla_seconds: ['service level target', (v) => `${v} s`],
  active: ['active', (v) => (v ? 'yes' : 'no')],
};
const shown = (fmt, v) => (v == null ? '—' : fmt(v));

/** "call distribution: Ring All → Top Down (by tier); service level target: 20 s → 30 s" */
function queueDiff(oldV = {}, newV = {}) {
  // Known fields in the page's words first, then any other setting (FreeSWITCH options) by its name.
  const keys = [...Object.keys(QUEUE_FIELD_WORDS), ...Object.keys(newV).filter((k) => !(k in QUEUE_FIELD_WORDS) && !IGNORED_FIELDS.has(k) && !SECRET_FIELD.test(k))];
  const plain = [(k) => k.replace(/_/g, ' '), (v) => (typeof v === 'boolean' ? onOff(v) : v)];
  const parts = keys
    .filter((k) => k in newV && JSON.stringify(oldV[k]) !== JSON.stringify(newV[k]))
    .map((k) => {
      const [word, fmt] = QUEUE_FIELD_WORDS[k] || [plain[0](k), plain[1]];
      return `${word}: ${shown(fmt, oldV[k])} → ${shown(fmt, newV[k])}`;
    });
  return parts.length ? ` (${parts.join('; ')})` : '';
}
const queueName = (r) => {
  const dn = r.new_value?.display_name || r.old_value?.display_name;
  return dn ? `${q(dn)} (${r.entity_id})` : r.entity_id;
};
const tier = (v) => (v ? `level ${v.level ?? '—'}, position ${v.position ?? '—'}` : '');

// F-1a P7: sign-in, export and FreeSWITCH-apply events.
const words = (v) => String(v).replace(/[_-]+/g, ' ').trim();
const fromIp = (r) => (r.new_value?.ip || r.ip ? ` from ${r.new_value?.ip || r.ip}` : '');
const because = (r) => {
  const why = r.new_value?.reason || (r.result && r.result !== 'failed' ? r.result : '');
  return why ? ` (${words(why)})` : '';
};
// 'error' alone says nothing to an admin: show it as "server error".
const reasonWords = (s) => (/^error$/i.test(String(s).trim()) ? 'server error' : words(s));
function configApplied(r) {
  const res = r.new_value?.result || r.result;
  if (!res || /^(ok|success|applied)$/i.test(res)) return 'Applied queue configuration to FreeSWITCH';
  const notLive = Array.isArray(r.new_value?.queues_not_live) ? r.new_value.queues_not_live : [];
  // Older rows kept the reason in `result` itself ("failed: reload refused").
  const reason = r.new_value?.reason || String(res).replace(/^failed:?\s*/i, '');
  // Written and reloaded, only some queues not live = partly applied.
  if (r.new_value?.reloaded === true && !r.new_value?.reason && notLive.length) {
    return `Applied queue configuration to FreeSWITCH — some queues not live: ${notLive.join(', ')}`;
  }
  const why = reason ? ` (${reasonWords(reason)})` : '';
  const nl = notLive.length ? ` — queues not live: ${notLive.join(', ')}` : '';
  return `Could not apply queue configuration to FreeSWITCH${why}${nl}`;
}
// Keyed by the report types the server writes (reportsController / qualityController).
const REPORT_WORDS = {
  'queue-performance': 'queue performance', 'agent-performance': 'agent performance',
  'call-volume': 'call volume', cdr: 'call details (CDR)',
  'call-history': 'call history', 'break-history': 'break history',
  'ivr-paths': 'IVR paths', 'call-reasons': 'call reasons',
  'quality-agents': 'quality scores by agent', 'quality-queues': 'quality scores by queue',
  'quality-weeks': 'quality scores by week', 'quality-questions': 'weakest quality questions',
};
const day = (v) => String(v).slice(0, 10);
function exported(r) {
  const v = r.new_value || {};
  const type = v.type || v.report || r.entity_id;
  const what = type ? ` (${REPORT_WORDS[type] || words(type)})` : '';
  const range = v.from && v.to ? `, ${day(v.from)} to ${day(v.to)}` : v.from ? `, from ${day(v.from)}` : '';
  const n = v.rows ?? v.row_count;
  const rows = n != null ? `, ${n} ${Number(n) === 1 ? 'row' : 'rows'}` : '';
  return `Exported a report${what}${range}${rows}`;
}
const who = (r) => (r.entity_type === 'agent' ? `Agent ${r.entity_id}` : `User ${r.entity_id}`);
const why = (r) => (r.new_value?.reason ? ` — ${r.new_value.reason}` : '');
function sessionEnded(r) {
  const v = r.new_value || {};
  if (v.end_kind === 'revoked') return `${who(r)}: signed out everywhere (${({ password_reset: 'password changed', pin_reset: 'PIN changed', deactivated: 'switched off' })[v.reason] || 'access changed'})`;
  const app = v.app === 'desk' ? 'desk ' : v.app === 'portal' ? 'portal ' : '';
  return `${who(r)}: ${app}session ended${v.on_call ? ' (on a call — the call continued)' : ''}${v.logged_out ? ', set to Logged Out' : ''}${why(r)}${fromIp(r)}`;
}
function sessionsEndedAll(r) {
  const v = r.new_value || {};
  const n = Number(v.count) || 0;
  if (v.self) return `${who(r)} signed out ${n} other device${n === 1 ? '' : 's'}${fromIp(r)}`;
  return `${who(r)}: all sessions ended (${n})${v.logged_out ? ', set to Logged Out' : ''}${why(r)}${fromIp(r)}`;
}
const signInName = (r) => r.new_value?.username || r.new_value?.agent_id || r.entity_id;

const SENTENCES = {
  SIGN_IN:              (r) => `Signed in${fromIp(r)}`,
  SIGN_IN_FAILED:       (r) => `Sign-in failed${signInName(r) ? ` for ${q(signInName(r))}` : ''}${because(r)}${fromIp(r)}`,
  AGENT_SIGN_IN:        (r) => `Agent ${signInName(r)} signed in to the agent desk${fromIp(r)}`,
  AGENT_SIGN_IN_FAILED: (r) => `Agent desk sign-in failed${signInName(r) ? ` for ${signInName(r)}` : ''}${because(r)}${fromIp(r)}`,
  REPORT_EXPORTED:      exported,
  QUEUE_CONFIG_APPLIED: configApplied,
  AGENT_UPDATED:        (r) => `Agent ${r.entity_id} changed${diffFields(r.old_value, r.new_value)}`,
  AGENT_STATE_SET:      (r) => `Agent ${r.entity_id} state set to ${q(r.new_value?.state)}${r.old_value?.state ? ` (was ${q(r.old_value.state)})` : ''}`,
  AGENT_CREATED:        (r) => `Agent ${r.entity_id} added`,
  AGENT_DELETED:        (r) => `Agent ${r.entity_id} removed`,
  AGENT_STATUS_SET:     (r) => `Agent ${r.entity_id} set to ${r.new_value?.status}${r.old_value?.status ? ` (was ${r.old_value.status})` : ''}`,
  AGENT_PIN_SET:        (r) => `Agent ${r.entity_id}: sign-in PIN changed`,
  AGENT_WEBRTC_CHANGED: (r) => `Agent ${r.entity_id}: browser phone turned ${onOff(r.new_value?.webrtc_enabled)}`,
  USER_CREATED:         (r) => `User ${r.entity_id} added as ${r.new_value?.role}`,
  USER_UPDATED:         (r) => `User ${r.entity_id} changed${diffFields(r.old_value, r.new_value)}`,
  USER_DELETED:         (r) => `User ${r.entity_id} removed`,
  USER_PERMISSIONS_SET: (r) => `User ${r.entity_id} may now: ${perms(r.new_value?.permissions)}`,
  USER_PASSWORD_RESET:  (r) => `User ${r.entity_id}: password reset`,
  // 0d sign-in sessions
  SIGN_OUT:             (r) => `Signed out${fromIp(r)}`,
  AGENT_SIGN_OUT:       (r) => `Agent ${r.entity_id} signed out of the agent desk${r.new_value?.logged_out ? ' (set to Logged Out)' : ''}`,
  SESSION_ENDED:        sessionEnded,
  SESSIONS_ENDED_ALL:   sessionsEndedAll,
  SESSION_RENEWED:      (r) => `${r.entity_type === 'agent' ? `Agent ${r.entity_id}` : `User ${r.entity_id}`} signed in again before the time limit`,
  SESSION_EXPIRED:      (r) => `${r.entity_type === 'agent' ? `Agent ${r.entity_id}` : `User ${r.entity_id}`}: signed out — ${(r.new_value?.reason ?? r.new_value?.end_kind) === 'idle' ? 'idle too long' : 'time limit reached'}`,
  AGENT_LOGGED_OUT:     (r) => `Agent ${r.entity_id} set to Logged Out (last desk session ended)${r.new_value?.result === 'failed' ? ' — could not log out in the phone system' : ''}`,
  USER_MONITOR_EXTENSION_SET: (r) => r.new_value?.monitor_extension
    ? `User ${r.entity_id}: phone for listening set to ${listenPhone(r.new_value)}${r.old_value?.monitor_extension ? ` (was ${listenPhone(r.old_value)})` : ''}`
    : `User ${r.entity_id}: phone for listening removed`,
  BREAK_CODE_CREATED:   (r) => `Break code ${q(r.new_value?.name || r.entity_id)} added`,
  BREAK_CODE_UPDATED:   (r) => `Break code ${q(r.new_value?.name || r.old_value?.name || r.entity_id)} changed${diffFields(r.old_value, r.new_value)}`,
  BREAK_CODE_ACTIVATED:   (r) => `Break code ${r.entity_id} switched on`,
  BREAK_CODE_DEACTIVATED: (r) => `Break code ${r.entity_id} switched off`,
  DISPOSITION_CODE_ACTIVATED:   (r) => `Call outcome ${r.entity_id} switched on`,
  DISPOSITION_CODE_DEACTIVATED: (r) => `Call outcome ${r.entity_id} switched off`,
  DISPOSITION_CODE_CREATED: (r) => `Call outcome ${q(r.new_value?.name || r.entity_id)} added`,
  DISPOSITION_CODE_UPDATED: (r) => `Call outcome ${q(r.new_value?.name || r.old_value?.name || r.entity_id)} changed${diffFields(r.old_value, r.new_value)}`,
  QUEUE_DISPOSITIONS_SET: (r) => `Queue ${r.entity_id} now offers: ${
    Array.isArray(r.new_value?.names) ? list(r.new_value.names)
      : Array.isArray(r.new_value?.code_ids) && r.new_value.code_ids.length === 0 ? 'all active outcomes'
      : `${r.new_value?.code_ids?.length ?? 'some'} chosen outcomes`}`,
  QUEUE_CREATED:        (r) => `Queue ${queueName(r)} added`,
  QUEUE_UPDATED:        (r) => `Queue ${queueName(r)} changed${queueDiff(r.old_value, r.new_value)}`,
  QUEUE_DELETED:        (r) => `Queue ${queueName(r)} removed`,
  QUEUE_OVERFLOW_UPDATED: (r) => `Queue ${r.entity_id}: steps for when nobody answers changed${diffFields(r.old_value, r.new_value)}`,
  QUEUE_AGENT_ADDED:    (r) => `Agent ${r.new_value?.agent_id} added to queue ${r.entity_id} (${tier(r.new_value)})`,
  QUEUE_AGENT_UPDATED:  (r) => `Agent ${r.new_value?.agent_id} in queue ${r.entity_id}: ${tier(r.old_value)} → ${tier(r.new_value)}`,
  QUEUE_AGENT_STATE_SET: (r) => `Agent ${r.new_value?.agent_id} in queue ${r.entity_id} set to ${q(r.new_value?.state)}`,
  QUEUE_AGENT_REMOVED:  (r) => `Agent ${r.old_value?.agent_id} removed from queue ${r.entity_id}`,
  monitor_listen:  (r) => `${r.result?.startsWith('ringing') ? 'Started listening to' : 'Back to listening on'} a call${ofAgent(r)}${failed(r)}`,
  monitor_whisper: (r) => `Whispered to the agent on a call${ofAgent(r)}${failed(r)}`,
  monitor_barge:   (r) => `Joined (barged into) a call${ofAgent(r)}${failed(r)}`,
  monitor_stop:    (r) => `${r.result === 'phone leg ended' ? 'Listening ended (phone hung up or call over)' : 'Stopped listening'} — call${ofAgent(r)}${failed(r)}`,
  monitor_refused: (r) => `Listening refused${ofAgent(r)}: ${r.result || 'no reason given'}`,
  // QM1 quality scoring (forms, evaluations, disputes)
  ...QUALITY_SENTENCES,
  force_hangup:         (r) => `Ended a call${r.new_value?.agent_id ? ` of agent ${r.new_value.agent_id}` : ''} (force hang-up)${r.result && r.result !== 'ok' ? ` — ${r.result}` : ''}`,
};

function ofAgent(r) { return r.new_value?.agent_id ? ` of agent ${r.new_value.agent_id}` : ''; }
// M3: "2001" on this system, or "5001 via avaya_gw" on another phone system.
function listenPhone(v) { return `${v.monitor_extension}${v.monitor_gateway ? ` via ${v.monitor_gateway}` : ''}`; }
function failed(r) { return r.result?.startsWith('failed') ? ` — ${r.result}` : ''; }

// M4a: business hours. The backend names the actions; we read the entity type and the verb in the action.
const verbOf = (action) => {
  const a = String(action || '').toLowerCase();
  if (/creat|add/.test(a)) return 'created';
  if (/delet|remov/.test(a)) return 'deleted';
  return 'updated';
};
const dayRange = (v) => {
  if (!v?.start_date) return '';
  const s = String(v.start_date).slice(0, 10); const e = String(v.end_date || v.start_date).slice(0, 10);
  const when = s === e ? s : `${s} to ${e}`;
  return ` (${when}${v.open && v.close ? `, open ${v.open}–${v.close} only` : ', closed all day'})`;
};
const CLOSED_ACTION_WORDS = { message: 'closed message then end', queue: 'go to another queue', number: 'go to a number' };
const HOURS_ENTITY = {
  schedule: (r) => {
    const name = r.new_value?.name || r.old_value?.name || r.entity_id;
    const v = verbOf(r.action);
    const changed = v === 'updated' ? diffFields(
      { name: r.old_value?.name, timezone: r.old_value?.timezone },
      { name: r.new_value?.name, timezone: r.new_value?.timezone }) : '';
    return `Business hours ${q(name)} ${v}${changed}`;
  },
  schedule_closure: (r) => {
    const n = r.new_value || r.old_value || {};
    // Older entries carry only the schedule number.
    const sched = n.schedule_name ? q(n.schedule_name) : n.schedule_id != null ? `#${n.schedule_id}` : '';
    return `Holiday ${q(n.name || r.entity_id)} ${verbOf(r.action)}${sched ? ` on business hours ${sched}` : ''}${dayRange(n)}`;
  },
  queue_hours: (r) => {
    // The backend logs only the fields that changed (QUEUE_HOURS_UPDATED), or QUEUE_HOURS_REMOVED.
    const nv = r.new_value || {};
    if (verbOf(r.action) === 'deleted') return `Queue ${r.entity_id}: opening hours removed (always open)`;
    const parts = [];
    if (nv.schedule_id != null || nv.schedule_name) parts.push(`opening hours set to ${q(nv.schedule_name || `schedule ${nv.schedule_id}`)}`);
    const act = CLOSED_ACTION_WORDS[nv.closed_action];
    if (act) parts.push(`when closed: ${act}${nv.closed_target ? ` ${nv.closed_target}` : ''}`);
    else if (nv.closed_target) parts.push(`closed target ${nv.closed_target}`);
    if ('closed_message' in nv) parts.push('closed message changed');
    return `Queue ${r.entity_id}: ${parts.length ? parts.join('; ') : 'opening hours updated'}`;
  },
};

/** Plain-language description of one activity row. */
export function describeActivity(row) {
  const fn = SENTENCES[row?.action] || HOURS_ENTITY[row?.entity_type];
  if (fn) {
    try { return fn(row); } catch { /* fall through to the generic text */ }
  }
  const what = String(row?.action || 'change').toLowerCase().replace(/_/g, ' ');
  return `${what.charAt(0).toUpperCase()}${what.slice(1)}${row?.entity_id ? ` — ${row.entity_type || 'item'} ${row.entity_id}` : ''}`;
}
