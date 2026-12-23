import { describe, expect, it } from 'vitest';
import { describeActivity } from '../activityText.js';

describe('Activity log sentences (plain words, not field names)', () => {
  it('agent status with before and after', () => {
    expect(describeActivity({ action: 'AGENT_STATUS_SET', entity_id: 'sunday@default',
      old_value: { status: 'Available' }, new_value: { status: 'On Break' } }))
      .toBe('Agent sunday@default set to On Break (was Available)');
  });
  it('updates list only real changes, never bookkeeping columns', () => {
    const s = describeActivity({ action: 'BREAK_CODE_UPDATED', entity_id: 'LUNCH',
      old_value: { name: 'Lunch', max_duration_seconds: 1800, updated_at: 'a', id: 1 },
      new_value: { name: 'Lunch', max_duration_seconds: 2700, updated_at: 'b', id: 1 } });
    expect(s).toBe('Break code "Lunch" changed (max duration seconds: 1800 → 2700)');
  });
  it('permissions in admin words', () => {
    expect(describeActivity({ action: 'USER_PERMISSIONS_SET', entity_id: 'sup1',
      new_value: { permissions: ['view_reports', 'view_activity_log'] } }))
      .toBe('User sup1 may now: view reports, view activity log');
  });
  it('queue added / removed use the display name and the queue id', () => {
    expect(describeActivity({ action: 'QUEUE_CREATED', entity_id: 'sales@default', new_value: { display_name: 'Sales' } }))
      .toBe('Queue "Sales" (sales@default) added');
    expect(describeActivity({ action: 'QUEUE_DELETED', entity_id: 'sales@default', old_value: { display_name: 'Sales' } }))
      .toBe('Queue "Sales" (sales@default) removed');
  });
  it('queue change in the Queues page words, only what changed', () => {
    expect(describeActivity({ action: 'QUEUE_UPDATED', entity_id: 'sales@default',
      old_value: { display_name: 'Sales', strategy: 'ring-all', sla_seconds: 20, max_wait_time: 300, active: true },
      new_value: { display_name: 'Sales', strategy: 'top-down', sla_seconds: 30, max_wait_time: 0, active: false } }))
      .toBe('Queue "Sales" (sales@default) changed (call distribution: Ring All → Top Down (by tier); '
        + 'max wait: 300 s → no limit; service level target: 20 s → 30 s; active: yes → no)');
  });
  it('agents in a queue', () => {
    expect(describeActivity({ action: 'QUEUE_AGENT_ADDED', entity_id: 'sales@default',
      new_value: { agent_id: 'alice@default', level: 1, position: 2 } }))
      .toBe('Agent alice@default added to queue sales@default (level 1, position 2)');
    expect(describeActivity({ action: 'QUEUE_AGENT_UPDATED', entity_id: 'sales@default',
      old_value: { agent_id: 'alice@default', level: 1, position: 2 }, new_value: { agent_id: 'alice@default', level: 3, position: 2 } }))
      .toBe('Agent alice@default in queue sales@default: level 1, position 2 → level 3, position 2');
    expect(describeActivity({ action: 'QUEUE_AGENT_STATE_SET', entity_id: 'sales@default',
      new_value: { agent_id: 'alice@default', state: 'Standby' } }))
      .toBe('Agent alice@default in queue sales@default set to "Standby"');
    expect(describeActivity({ action: 'QUEUE_AGENT_REMOVED', entity_id: 'sales@default',
      old_value: { agent_id: 'alice@default', level: 1, position: 2 } }))
      .toBe('Agent alice@default removed from queue sales@default');
  });
  it('queue outcome list: empty list means all active outcomes', () => {
    expect(describeActivity({ action: 'QUEUE_DISPOSITIONS_SET', entity_id: 'support@default', new_value: { code_ids: [] } }))
      .toBe('Queue support@default now offers: all active outcomes');
    expect(describeActivity({ action: 'QUEUE_DISPOSITIONS_SET', entity_id: 'support@default', new_value: { code_ids: [3, 5] } }))
      .toBe('Queue support@default now offers: 2 chosen outcomes');
  });
  it('supervisor force hang-up', () => {
    expect(describeActivity({ action: 'force_hangup', entity_type: 'call', new_value: { agent_id: 'sunday@default' }, result: 'ok' }))
      .toBe('Ended a call of agent sunday@default (force hang-up)');
  });
  it('business hours: schedule, holiday and queue opening hours (M4a)', () => {
    expect(describeActivity({ action: 'SCHEDULE_CREATED', entity_type: 'schedule', entity_id: '4', new_value: { name: 'Main office hours' } }))
      .toBe('Business hours "Main office hours" created');
    expect(describeActivity({ action: 'SCHEDULE_UPDATED', entity_type: 'schedule', entity_id: '4',
      old_value: { name: 'Main', timezone: 'Asia/Dubai' }, new_value: { name: 'Main', timezone: 'Asia/Riyadh' } }))
      .toBe('Business hours "Main" updated (timezone: Asia/Dubai → Asia/Riyadh)');
    expect(describeActivity({ action: 'SCHEDULE_DELETED', entity_type: 'schedule', entity_id: '4', old_value: { name: 'Main' } }))
      .toBe('Business hours "Main" deleted');
    expect(describeActivity({ action: 'SCHEDULE_CLOSURE_CREATED', entity_type: 'schedule_closure', entity_id: '9',
      new_value: { name: 'Eid', schedule_name: 'Main', start_date: '2027-03-30', end_date: '2027-04-01' } }))
      .toBe('Holiday "Eid" created on business hours "Main" (2027-03-30 to 2027-04-01, closed all day)');
    expect(describeActivity({ action: 'SCHEDULE_CLOSURE_CREATED', entity_type: 'schedule_closure', entity_id: '9',
      new_value: { name: 'Eid', schedule_id: 1, start_date: '2027-03-30', end_date: '2027-03-30' } }))
      .toBe('Holiday "Eid" created on business hours #1 (2027-03-30, closed all day)');
    expect(describeActivity({ action: 'SCHEDULE_CLOSURE_DELETED', entity_type: 'schedule_closure', entity_id: '9',
      old_value: { name: 'Staff event', start_date: '2026-12-24', end_date: '2026-12-24', open: '08:00', close: '12:00' } }))
      .toBe('Holiday "Staff event" deleted (2026-12-24, open 08:00–12:00 only)');
    expect(describeActivity({ action: 'QUEUE_HOURS_UPDATED', entity_type: 'queue_hours', entity_id: 'billing@default',
      new_value: { schedule_id: 4, schedule_name: 'Main', closed_action: 'queue', closed_target: 'overnight@default' } }))
      .toBe('Queue billing@default: opening hours set to "Main"; when closed: go to another queue overnight@default');
    expect(describeActivity({ action: 'QUEUE_HOURS_REMOVED', entity_type: 'queue_hours', entity_id: 'billing@default', new_value: { schedule_id: null } }))
      .toBe('Queue billing@default: opening hours removed (always open)');
    // Only the changed fields are logged: a closed-action change alone must not read as "removed".
    expect(describeActivity({ action: 'QUEUE_HOURS_UPDATED', entity_type: 'queue_hours', entity_id: 'billing@default',
      new_value: { closed_action: 'number', closed_target: '+97142223333' } }))
      .toBe('Queue billing@default: when closed: go to a number +97142223333');
    expect(describeActivity({ action: 'USER_PERMISSIONS_SET', entity_id: 'sara', new_value: { permissions: ['manage_business_hours'] } }))
      .toBe('User sara may now: manage business hours');
  });
  it('unknown actions still read as words', () => {
    expect(describeActivity({ action: 'QUEUE_TIER_ADDED', entity_type: 'queue', entity_id: 'q1' }))
      .toBe('Queue tier added — queue q1');
    expect(describeActivity({})).toBe('Change');
  });
});

describe('F-1a P7 — new activity events in plain words, never secrets', () => {
  it('portal sign-in and failed sign-in', () => {
    expect(describeActivity({ action: 'SIGN_IN', entity_type: 'user', entity_id: 'zz-sup', new_value: { ip: '10.0.0.5' } }))
      .toBe('Signed in from 10.0.0.5');
    expect(describeActivity({ action: 'SIGN_IN', entity_id: 'zz-sup' })).toBe('Signed in');
    expect(describeActivity({ action: 'SIGN_IN_FAILED', new_value: { username: 'zz-sup', reason: 'wrong_password', password: 'hunter2' } }))
      .toBe('Sign-in failed for "zz-sup" (wrong password)');
  });
  it('agent desk sign-in and failed sign-in', () => {
    expect(describeActivity({ action: 'AGENT_SIGN_IN', entity_id: 'zz1001@default' }))
      .toBe('Agent zz1001@default signed in to the agent desk');
    expect(describeActivity({ action: 'AGENT_SIGN_IN_FAILED', entity_id: 'zz1001@default', new_value: { reason: 'inactive', pin: '1234' } }))
      .toBe('Agent desk sign-in failed for zz1001@default (inactive)');
  });
  it('report export with type, range and row count', () => {
    expect(describeActivity({ action: 'REPORT_EXPORTED', entity_type: 'report',
      new_value: { type: 'cdr', from: '2026-12-01T00:00:00Z', to: '2026-12-21', rows: 42 } }))
      .toBe('Exported a report (call details (CDR)), 2026-12-01 to 2026-12-21, 42 rows');
    expect(describeActivity({ action: 'REPORT_EXPORTED', new_value: { type: 'agent_daily', row_count: 1 } }))
      .toBe('Exported a report (agent daily), 1 row');
    expect(describeActivity({ action: 'REPORT_EXPORTED' })).toBe('Exported a report');
  });
  it('queue configuration applied to FreeSWITCH, with a failure shown', () => {
    expect(describeActivity({ action: 'QUEUE_CONFIG_APPLIED', entity_type: 'queue', result: 'ok' }))
      .toBe('Applied queue configuration to FreeSWITCH');
    expect(describeActivity({ action: 'QUEUE_CONFIG_APPLIED', result: 'failed: reload refused' }))
      .toBe('Could not apply queue configuration to FreeSWITCH (reload refused)');
  });
  it('config applied: reads the backend shape (result inside new_value)', () => {
    expect(describeActivity({ action: 'QUEUE_CONFIG_APPLIED', entity_type: 'queue', new_value: { result: 'ok', reloaded: true } }))
      .toBe('Applied queue configuration to FreeSWITCH');
    expect(describeActivity({ action: 'QUEUE_CONFIG_APPLIED', entity_type: 'queue',
      new_value: { result: 'failed', reloaded: false, reason: 'reload error', queues_not_live: ['sales@default'] } }))
      .toBe('Could not apply queue configuration to FreeSWITCH (reload error) — queues not live: sales@default');
    // Reloaded, but one queue did not come up: partly applied, not a failure sentence.
    expect(describeActivity({ action: 'QUEUE_CONFIG_APPLIED',
      new_value: { result: 'failed', reloaded: true, queues_not_live: ['sales@default'] } }))
      .toBe('Applied queue configuration to FreeSWITCH — some queues not live: sales@default');
    // A bare 'error' reads as a server error.
    expect(describeActivity({ action: 'QUEUE_CONFIG_APPLIED', new_value: { result: 'failed', reason: 'error' } }))
      .toBe('Could not apply queue configuration to FreeSWITCH (server error)');
  });
  it('report exports use the type names the server writes', () => {
    expect(describeActivity({ action: 'REPORT_EXPORTED', new_value: { type: 'quality-agents', rows: 3 } }))
      .toBe('Exported a report (quality scores by agent), 3 rows');
    expect(describeActivity({ action: 'REPORT_EXPORTED', new_value: { type: 'queue-performance' } }))
      .toBe('Exported a report (queue performance)');
  });
  it('agent changed: only real changes, PIN and password never shown', () => {
    const s = describeActivity({ action: 'AGENT_UPDATED', entity_id: 'zz1001@default',
      old_value: { full_name: 'ZZ Test', pin: '1111', pin_hash: 'x', password: 'a', contact: '1001' },
      new_value: { full_name: 'ZZ Test Two', pin: '2222', pin_hash: 'y', password: 'b', contact: '1001' } });
    expect(s).toBe('Agent zz1001@default changed (full name: ZZ Test → ZZ Test Two)');
    expect(s).not.toMatch(/1111|2222|pin|password/i);
  });
  it('agent state set, with what it was', () => {
    expect(describeActivity({ action: 'AGENT_STATE_SET', entity_id: 'zz1001@default',
      old_value: { state: 'Idle' }, new_value: { state: 'Waiting' } }))
      .toBe('Agent zz1001@default state set to "Waiting" (was "Idle")');
  });
  it('the events that existed before keep their sentences', () => {
    expect(describeActivity({ action: 'AGENT_CREATED', entity_id: 'zz1001@default' })).toBe('Agent zz1001@default added');
    expect(describeActivity({ action: 'AGENT_DELETED', entity_id: 'zz1001@default' })).toBe('Agent zz1001@default removed');
    expect(describeActivity({ action: 'AGENT_PIN_SET', entity_id: 'zz1001@default', new_value: { pin: '9999' } }))
      .toBe('Agent zz1001@default: sign-in PIN changed');
  });
});
