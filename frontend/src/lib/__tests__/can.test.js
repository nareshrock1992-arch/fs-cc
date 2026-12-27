// UI Phase 1B — lib/can.js: the one permission rule and the page access table.
import { describe, expect, it } from 'vitest';
import appSource from '../../App.jsx?raw';
import { PERMISSIONS, ROUTE_ACCESS, allows, can, canOpen, isAdmin, isSupervisorClass } from '../can.js';

const admin = { role: 'admin', permissions: [] };
const sup = (permissions) => ({ role: 'supervisor', permissions });

describe('can(user, permission) — same rule as the backend requirePermission', () => {
  it('admins hold every permission, even with an empty list', () => {
    for (const p of Object.values(PERMISSIONS)) expect(can(admin, p)).toBe(true);
  });
  it('a supervisor needs the exact permission', () => {
    expect(can(sup(['view_reports']), 'view_reports')).toBe(true);
    expect(can(sup(['view_reports']), 'manage_break_codes')).toBe(false);
    expect(can(sup([]), 'view_reports')).toBe(false);
  });
  it('missing or malformed permissions and no user never pass', () => {
    expect(can({ role: 'supervisor' }, 'view_reports')).toBe(false);
    expect(can({ role: 'supervisor', permissions: 'view_reports' }, 'view_reports')).toBe(false);
    expect(can(null, 'view_reports')).toBe(false);
    expect(can(undefined, 'view_reports')).toBe(false);
  });
  it('the 8 permission keys are the ones the user editor offers', () => {
    expect(Object.values(PERMISSIONS).sort()).toEqual(['change_agent_state', 'evaluate_calls', 'manage_break_codes',
      'manage_business_hours', 'manage_dispositions', 'view_activity_log', 'view_caller_id', 'view_reports']);
  });
});

describe('roles', () => {
  it('isAdmin / isSupervisorClass', () => {
    expect([isAdmin(admin), isAdmin(sup([])), isAdmin(null)]).toEqual([true, false, false]);
    expect([isSupervisorClass(admin), isSupervisorClass(sup([])), isSupervisorClass({ role: 'agent' }), isSupervisorClass(null)])
      .toEqual([true, true, false, false]);
  });
});

describe('allows / canOpen', () => {
  it('unknown rules and unknown pages are denied, also for admins', () => {
    expect(allows(admin, 'no_such_rule')).toBe(false);
    expect(canOpen(admin, '/no-such-page')).toBe(false);
    expect(canOpen(admin, 'toString')).toBe(false);
  });
  it('no user opens nothing', () => {
    for (const path of Object.keys(ROUTE_ACCESS)) expect(canOpen(null, path)).toBe(false);
  });
  it('quality pages: evaluate_calls or view_reports', () => {
    expect(canOpen(sup(['evaluate_calls']), '/quality/calls/:callUuid')).toBe(true);
    expect(canOpen(sup(['view_reports']), '/quality/evaluations/:id')).toBe(true);
    expect(canOpen(sup(['view_caller_id']), '/quality/calls/:callUuid')).toBe(false);
  });
  it('every rule in the table is a known rule', () => {
    const known = new Set(['signedIn', 'admin', 'supervisor', 'quality', ...Object.values(PERMISSIONS)]);
    for (const [path, rule] of Object.entries(ROUTE_ACCESS)) expect([path, known.has(rule)]).toEqual([path, true]);
  });
});

describe('App.jsx uses the table', () => {
  it('every guarded route in App.jsx has an entry, and the old per-page guards are gone', () => {
    const guarded = [...appSource.matchAll(/guard\('([^']+)'/g)].map((x) => x[1]);
    expect(guarded.length).toBe(18); // App.jsx routes behind a guard (8 more need only a sign-in); 0d PR 2b added /security/sessions
    for (const p of guarded) expect([p, p in ROUTE_ACCESS]).toEqual([p, true]);
    expect(appSource).not.toMatch(/function (Admin|Reports|BreakCodes|BusinessHours|Outcomes|Activity|Supervisor)Route/);
    expect(appSource).not.toMatch(/permissions\.includes/);
  });
});
