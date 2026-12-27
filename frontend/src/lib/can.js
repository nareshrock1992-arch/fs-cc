// UI Phase 1B — permissions in one place. Who may open which portal page, and the one rule
// "an admin may do everything; anyone else needs the named permission".
//
// The backend is the real lock: every API checks the same rules (backend/middleware/auth.js).
// This file only decides what the portal shows (routes, sidebar, account menu), so it must
// match the backend — never grant more than the server does.
//
// RBAC proof: src/__tests__/rbacProof.test.jsx (every route × every kind of user).

/** The permission keys a supervisor can be given (labels live in UserManagement.jsx). */
export const PERMISSIONS = Object.freeze({
  VIEW_REPORTS: 'view_reports',
  CHANGE_AGENT_STATE: 'change_agent_state',
  MANAGE_BREAK_CODES: 'manage_break_codes',
  MANAGE_DISPOSITIONS: 'manage_dispositions',
  MANAGE_BUSINESS_HOURS: 'manage_business_hours',
  VIEW_ACTIVITY_LOG: 'view_activity_log',
  EVALUATE_CALLS: 'evaluate_calls',
  VIEW_CALLER_ID: 'view_caller_id',
});

const PERMISSION_KEYS = new Set(Object.values(PERMISSIONS));

/** Admins hold every permission. */
export const isAdmin = (user) => user?.role === 'admin';

/** Admin or supervisor (same as the backend's requireSupervisor). */
export const isSupervisorClass = (user) => isAdmin(user) || user?.role === 'supervisor';

/** Admin, or the user holds `permission` (same as the backend's requirePermission). */
export function can(user, permission) {
  return isAdmin(user) || (Array.isArray(user?.permissions) && user.permissions.includes(permission));
}

/**
 * Page access rules, one per route pattern in App.jsx.
 *   'signedIn'   any signed-in portal user
 *   'admin'      admins only
 *   'supervisor' admins and supervisors
 *   'quality'    may score calls or read quality reports
 *   <permission> admin or that permission
 */
export const ROUTE_ACCESS = Object.freeze({
  '/': 'signedIn',
  '/live-operations': 'signedIn',
  '/live-calls': 'signedIn',
  '/live-agents': 'signedIn',
  '/agents': 'signedIn',
  '/queues': 'signedIn',
  '/queue-stats': 'signedIn',
  '/wallboard': 'signedIn',
  '/callbacks': 'supervisor',
  '/reports': PERMISSIONS.VIEW_REPORTS,
  '/agent-performance': PERMISSIONS.VIEW_REPORTS,
  '/reports/break-history': PERMISSIONS.VIEW_REPORTS,
  '/reports/call-history': PERMISSIONS.VIEW_REPORTS,
  '/reports/quality': PERMISSIONS.VIEW_REPORTS,
  '/break-codes': PERMISSIONS.MANAGE_BREAK_CODES,
  '/business-hours': PERMISSIONS.MANAGE_BUSINESS_HOURS,
  '/disposition-codes': PERMISSIONS.MANAGE_DISPOSITIONS,
  '/activity-log': PERMISSIONS.VIEW_ACTIVITY_LOG,
  '/system-health': 'admin',
  '/call-recording': 'admin',
  '/quality-forms': 'admin',
  '/quality-forms/:id': 'admin',
  '/users': 'admin',
  '/security/sessions': 'supervisor',   // 0d: everyone sees at least their own sessions; the server scopes the rest
  '/quality/calls/:callUuid': 'quality',
  '/quality/evaluations/:id': 'quality',
});

/** Does `user` pass `rule` (one of the ROUTE_ACCESS values)? Unknown rules deny. */
export function allows(user, rule) {
  if (!user) return false;
  if (rule === 'signedIn') return true;
  if (rule === 'admin') return isAdmin(user);
  if (rule === 'supervisor') return isSupervisorClass(user);
  if (rule === 'quality') return can(user, PERMISSIONS.EVALUATE_CALLS) || can(user, PERMISSIONS.VIEW_REPORTS);
  if (PERMISSION_KEYS.has(rule)) return can(user, rule);
  return false;
}

/** May `user` open the page at route pattern `path`? A path missing from the table is denied. */
export function canOpen(user, path) {
  return Object.prototype.hasOwnProperty.call(ROUTE_ACCESS, path) && allows(user, ROUTE_ACCESS[path]);
}
