// ─────────────────────────────────────────────────────────────────────────────
// Route-access matrix — the reviewed, expected outcome of every HTTP route for
// every kind of caller (F-1 safety net, brief fscc-f1-trust-safety.md §4).
//
// Every F-1 access change must show up as a deliberate diff of THIS file.
// Read by routeAccessMatrix.test.js, which mounts the real route files and the real
// middleware in server.js order and stubs only the handlers.
//
// Cell values:  H   = the request reached the route handler (no access guard stopped it)
//               401 / 403 = stopped by the auth middleware with that status
// Handlers may still refuse later (e.g. quality and recordings check queues in the
// handler itself) — this matrix is about the route-level guards.
//
// Identities (columns, in this order):
//   anon       no token
//   agent      Agent Desktop token (role agent, active agent)
//   sup        supervisor, no permissions
//   rep..evc   supervisor with exactly ONE permission:
//              rep=view_reports  cas=change_agent_state  mbc=manage_break_codes
//              mdi=manage_dispositions  vci=view_caller_id  val=view_activity_log
//              mbh=manage_business_hours  evc=evaluate_calls
//   admin      admin
//   -- revocation cases (D3). The token itself is valid and unexpired; the database changed:
//   supDel     supervisor token, the user was deleted
//   admDem     token says admin, the database says supervisor without permissions (demoted)
//   supPerm    token has view_reports, the database has no permissions (permission removed)
//   admReset   admin token issued before the password reset (iat < sessions_valid_after)
//   agInact    agent token, the agent was deactivated (active = false)
//   agDel      agent token, the agent was deleted
//   agReset    agent token issued before the PIN reset (iat < sessions_valid_after)
//   -- 0d sign-in sessions: a valid, unexpired token from before 0d (no sid claim):
//   admOld     admin token without sid      agOld      agent token without sid
// ─────────────────────────────────────────────────────────────────────────────

export const COLUMNS = [
  'anon', 'agent', 'sup', 'rep', 'cas', 'mbc', 'mdi', 'vci', 'val', 'mbh', 'evc', 'admin',
  'supDel', 'admDem', 'supPerm', 'admReset', 'agInact', 'agDel', 'agReset', 'admOld', 'agOld',
];

// One row per access rule. Columns as above.
// F-1a (D3, immediate revocation) changed ONLY the revocation columns, deliberately:
//   supDel / admReset → 401 session_revoked on every staff route (were: H or 403 like a valid token)
//   admDem           → treated as the supervisor the database says (admin routes 403; were H)
//   supPerm          → the live permissions (PERM_view_reports 403; was H)
//   agInact / agDel / agReset → 401 session_revoked on every desk route (were H)
// 0d added the two "Old" columns: tokens without a session id are refused (401 no_session)
// where their kind of token is accepted; the other kind keeps its 403.
//                             anon agent sup  rep  cas  mbc  mdi  vci  val  mbh  evc  admin | supDel admDem supPerm admReset | agInact agDel agReset | admOld agOld
export const POLICIES = {
  PUBLIC:                     'H    H     H    H    H    H    H    H    H    H    H    H       H      H      H       H          H       H     H   H      H',
  // recordings stream/download: no login on the route (<audio> can't send it); the handler checks the play ticket.
  TICKET:                     'H    H     H    H    H    H    H    H    H    H    H    H       H      H      H       H          H       H     H   H      H',
  INTERNAL:                   '401  401   401  401  401  401  401  401  401  401  401  401     401    401    401     401        401     401   401   401    401',
  AGENT:                      '401  H     403  403  403  403  403  403  403  403  403  403     403    403    403     403        401     401   401   403    401',
  STAFF:                      '401  403   H    H    H    H    H    H    H    H    H    H       401    H      H       401        403     403   403   401    403',
  SUPERVISOR:                 '401  403   H    H    H    H    H    H    H    H    H    H       401    H      H       401        403     403   403   401    403',
  ADMIN:                      '401  403   403  403  403  403  403  403  403  403  403  H       401    403    403     401        403     403   403   401    403',
  PERM_view_reports:          '401  403   403  H    403  403  403  403  403  403  403  H       401    403    403     401        403     403   403   401    403',
  PERM_change_agent_state:    '401  403   403  403  H    403  403  403  403  403  403  H       401    403    403     401        403     403   403   401    403',
  PERM_manage_break_codes:    '401  403   403  403  403  H    403  403  403  403  403  H       401    403    403     401        403     403   403   401    403',
  PERM_manage_dispositions:   '401  403   403  403  403  403  H    403  403  403  403  H       401    403    403     401        403     403   403   401    403',
  PERM_view_activity_log:     '401  403   403  403  403  403  403  403  H    403  403  H       401    403    403     401        403     403   403   401    403',
  PERM_manage_business_hours: '401  403   403  403  403  403  403  403  403  H    403  H       401    403    403     401        403     403   403   401    403',
};

// Every route the backend serves (method + full path) → its rule.
export const ROUTES = {
  // ── server.js (app level) ──
  'GET /api/health':                                   'PUBLIC',
  'GET /api/health/ready':                             'PUBLIC',
  'GET /api/telephony/config':                         'STAFF',

  // ── /api/agent-desk ──
  'POST /api/agent-desk/login':                        'PUBLIC',
  'GET /api/agent-desk/me':                            'AGENT',
  'POST /api/agent-desk/status':                       'AGENT',
  'POST /api/agent-desk/logout':                       'AGENT',
  'GET /api/agent-desk/sessions':                      'AGENT',
  'POST /api/agent-desk/sessions/end-others':          'AGENT',
  'GET /api/agent-desk/queues':                        'AGENT',
  'GET /api/agent-desk/calls':                         'AGENT',
  'GET /api/agent-desk/performance':                   'AGENT',
  'GET /api/agent-desk/esl-status':                    'AGENT',
  'GET /api/agent-desk/colleagues':                    'AGENT',
  'GET /api/agent-desk/caller-history':                'AGENT',
  'GET /api/agent-desk/callbacks':                     'AGENT',
  'POST /api/agent-desk/callbacks':                    'AGENT',
  'POST /api/agent-desk/callbacks/:id/claim':          'AGENT',
  'POST /api/agent-desk/callbacks/:id/attempt':        'AGENT',
  'POST /api/agent-desk/callbacks/:id/cancel':         'AGENT',
  'POST /api/agent-desk/webrtc/ticket':                'AGENT',
  'POST /api/agent-desk/webrtc/page-reload':           'AGENT',
  'GET /api/agent-desk/break-codes':                   'AGENT',
  'GET /api/agent-desk/break-history':                 'AGENT',
  'GET /api/agent-desk/wrapup':                        'AGENT',
  'POST /api/agent-desk/wrapup/ready':                 'AGENT',
  'POST /api/agent-desk/calls/:callUuid/wrapup':       'AGENT',
  'GET /api/agent-desk/calls/:callUuid/context':       'AGENT',
  'GET /api/agent-desk/call-history':                  'AGENT',
  'GET /api/agent-desk/call-history/:callUuid':        'AGENT',
  'GET /api/agent-desk/evaluations':                   'AGENT',
  'GET /api/agent-desk/evaluations/new-count':         'AGENT',
  'GET /api/agent-desk/evaluations/:id':               'AGENT',
  'POST /api/agent-desk/evaluations/:id/acknowledge':  'AGENT',
  'POST /api/agent-desk/evaluations/:id/dispute':      'AGENT',

  // ── /internal/v1 (fs-enrs, X-Internal-Key; no sign-in token opens it) ──
  'GET /internal/v1/schedules':                        'INTERNAL',
  'GET /internal/v1/schedules/:id/status':             'INTERNAL',
  'PUT /internal/v1/schedule-usage/:app':              'INTERNAL',
  'GET /internal/v1/system-health':                    'INTERNAL',

  // ── /api/auth ──
  'POST /api/auth/login':                              'PUBLIC',
  'POST /api/auth/logout':                             'STAFF',
  'GET /api/auth/sessions':                            'STAFF',
  'POST /api/auth/sessions/end-others':                'STAFF',
  'GET /api/auth/me':                                  'STAFF',

  // ── /api/recordings (mounted before the global requireAuth) ──
  'POST /api/recordings/:callUuid/ticket':             'STAFF',
  'PUT /api/recordings/:callUuid/hold':                'STAFF',
  'GET /api/recordings/:callUuid/stream':              'TICKET',
  'GET /api/recordings/:callUuid/download':            'TICKET',

  // ── /api/users ──
  'GET /api/users':                                    'ADMIN',
  'POST /api/users':                                   'ADMIN',
  'PUT /api/users/:id':                                'ADMIN',
  'DELETE /api/users/:id':                             'ADMIN',
  'POST /api/users/:id/reset-password':                'ADMIN',
  'PATCH /api/users/:id/permissions':                  'ADMIN',
  'PUT /api/users/:id/monitor-extension':              'ADMIN',
  'GET /api/users/:id/queues':                         'ADMIN',
  'PUT /api/users/:id/queues':                         'ADMIN',

  // ── /api/agents ──
  'GET /api/agents':                                   'STAFF',
  'GET /api/agents/:agentId':                          'STAFF',
  'GET /api/agents/:agentId/history':                  'STAFF',
  'GET /api/agents/:agentId/live':                     'STAFF',
  'POST /api/agents/:agentId/status':                  'PERM_change_agent_state',
  'POST /api/agents/:agentId/state':                   'ADMIN',
  'POST /api/agents':                                  'ADMIN',
  'PUT /api/agents/:agentId':                          'ADMIN',
  'DELETE /api/agents/:agentId':                       'ADMIN',
  'POST /api/agents/:agentId/set-pin':                 'ADMIN',

  // ── /api/queues ──
  'GET /api/queues':                                   'STAFF',
  'GET /api/queues/drift':                             'STAFF',
  'GET /api/queues/preview-xml':                       'ADMIN',
  'POST /api/queues/export-xml':                       'ADMIN',
  'GET /api/queues/:queueName':                        'STAFF',
  'GET /api/queues/:queueName/callback-settings':      'STAFF',
  'GET /api/queues/:queueName/hours':                  'STAFF',
  'GET /api/queues/:queueName/overflow':               'STAFF',
  'POST /api/queues':                                  'ADMIN',
  'PUT /api/queues/:queueName':                        'ADMIN',
  'DELETE /api/queues/:queueName':                     'ADMIN',
  'POST /api/queues/:queueName/tiers':                 'ADMIN',
  'PUT /api/queues/:queueName/tiers/:agentId':         'ADMIN',
  'DELETE /api/queues/:queueName/tiers/:agentId':      'ADMIN',
  'PUT /api/queues/:queueName/callback-settings':      'ADMIN',
  'PUT /api/queues/:queueName/hours':                  'ADMIN',
  'PUT /api/queues/:queueName/overflow':               'ADMIN',

  // ── /api/calls ──
  'GET /api/calls/live':                               'STAFF',
  'GET /api/calls/prequeue':                           'SUPERVISOR',
  'GET /api/calls/live/:queueName/members':            'STAFF',
  'POST /api/calls/:callUuid/force-hangup':            'SUPERVISOR',
  'GET /api/calls/monitor/current':                    'SUPERVISOR',
  'POST /api/calls/:callUuid/monitor':                 'SUPERVISOR',
  'PUT /api/calls/:callUuid/monitor':                  'SUPERVISOR',
  'DELETE /api/calls/:callUuid/monitor':               'SUPERVISOR',
  'GET /api/calls/recent':                             'PERM_view_reports',   // F-1b (was STAFF: any login)

  // ── /api/stats ──
  'GET /api/stats/dashboard':                          'STAFF',
  'GET /api/stats/queues':                             'STAFF',
  'GET /api/stats/business-date':                      'STAFF',
  'GET /api/stats/live-agents':                        'STAFF',
  'GET /api/stats/calls-trend':                        'STAFF',
  'GET /api/stats/utilization-today':                  'STAFF',

  // ── /api/reports ──
  'GET /api/reports/queue-performance':                'PERM_view_reports',
  'GET /api/reports/agent-performance':                'PERM_view_reports',
  'GET /api/reports/agent-daily':                      'PERM_view_reports',
  'GET /api/reports/ivr-paths':                        'PERM_view_reports',
  'GET /api/reports/call-reasons':                     'PERM_view_reports',
  'GET /api/reports/call-volume':                      'PERM_view_reports',
  'GET /api/reports/export':                           'PERM_view_reports',
  'GET /api/reports/cdr':                              'PERM_view_reports',
  'GET /api/reports/agent-sessions':                   'PERM_view_reports',
  'GET /api/reports/agent-sessions/:agentId':          'PERM_view_reports',
  'GET /api/reports/agent-activity':                   'PERM_view_reports',
  'GET /api/reports/agent-activity/:agentId':          'PERM_view_reports',
  'GET /api/reports/agent-state-events/:agentId':      'PERM_view_reports',
  'GET /api/reports/break-history':                    'PERM_view_reports',
  'GET /api/reports/call-history':                     'PERM_view_reports',

  // ── /api/break-codes ──
  'GET /api/break-codes':                              'PERM_manage_break_codes',
  'POST /api/break-codes':                             'PERM_manage_break_codes',
  'PUT /api/break-codes/:id':                          'PERM_manage_break_codes',
  'PATCH /api/break-codes/:id/status':                 'PERM_manage_break_codes',

  // ── /api/disposition-codes ──
  'GET /api/disposition-codes':                        'PERM_manage_dispositions',
  'POST /api/disposition-codes':                       'PERM_manage_dispositions',
  'PUT /api/disposition-codes/:id':                    'PERM_manage_dispositions',
  'PATCH /api/disposition-codes/:id/status':           'PERM_manage_dispositions',
  'PUT /api/disposition-codes/queues/:queueId':        'PERM_manage_dispositions',

  // ── /api/activity ──
  'GET /api/activity':                                 'PERM_view_activity_log',

  // ── /api/callbacks ──
  'GET /api/callbacks':                                'SUPERVISOR',
  'POST /api/callbacks/:id/cancel':                    'SUPERVISOR',
  'POST /api/callbacks/:id/release':                   'SUPERVISOR',

  // ── /api/schedules ──
  'GET /api/schedules':                                'SUPERVISOR',
  'GET /api/schedules/queue-status':                   'SUPERVISOR',
  'GET /api/schedules/phone-status':                   'SUPERVISOR',
  'GET /api/schedules/:id':                            'SUPERVISOR',
  'GET /api/schedules/:id/check':                      'SUPERVISOR',
  'POST /api/schedules':                               'PERM_manage_business_hours',
  'PUT /api/schedules/:id':                            'PERM_manage_business_hours',
  'DELETE /api/schedules/:id':                         'PERM_manage_business_hours',
  'POST /api/schedules/:id/closures':                  'PERM_manage_business_hours',
  'PUT /api/schedules/:id/closures/:cid':              'PERM_manage_business_hours',
  'DELETE /api/schedules/:id/closures/:cid':           'PERM_manage_business_hours',

  // ── /api/system-health, /api/settings ──
  'GET /api/system-health':                            'ADMIN',
  'GET /api/settings/recording':                       'ADMIN',
  'PUT /api/settings/recording':                       'ADMIN',

  // ── /api/security (0d PR 2a: staff only; what each caller sees and may end is checked in the handlers) ──
  'GET /api/security/sessions':                        'SUPERVISOR',
  'GET /api/security/sessions/:sid':                   'SUPERVISOR',
  'POST /api/security/sessions/:sid/end':              'SUPERVISOR',
  'POST /api/security/people/:kind/:id/end-sessions':  'SUPERVISOR',
  // ── /api/quality (role, permission and queue checked in each handler: qmService.loadStaff) ──
  'GET /api/quality/forms':                            'STAFF',
  'POST /api/quality/forms':                           'STAFF',
  'GET /api/quality/forms/:id':                        'STAFF',
  'PUT /api/quality/forms/:id':                        'STAFF',
  'DELETE /api/quality/forms/:id':                     'STAFF',
  'POST /api/quality/forms/:id/publish':               'STAFF',
  'POST /api/quality/forms/:id/retire':                'STAFF',
  'DELETE /api/quality/forms/:id/draft':               'STAFF',
  'GET /api/quality/forms/:id/versions/:version':      'STAFF',
  'GET /api/quality/calls/:callUuid':                  'STAFF',
  'GET /api/quality/evaluations':                      'STAFF',
  'POST /api/quality/evaluations':                     'STAFF',
  'GET /api/quality/evaluations/:id':                  'STAFF',
  'PUT /api/quality/evaluations/:id':                  'STAFF',
  'DELETE /api/quality/evaluations/:id':               'STAFF',
  'POST /api/quality/evaluations/:id/dispute-reply':   'STAFF',
  'GET /api/quality/report':                           'STAFF',
  'GET /api/quality/report/export':                    'STAFF',
};
