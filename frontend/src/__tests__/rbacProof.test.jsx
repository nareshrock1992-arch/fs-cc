/**
 * UI Phase 1B — RBAC proof. Records who can open which portal page, which sidebar items and
 * headings they see, and whether the account menu offers User Management — for every route ×
 * every kind of user. Written against the unchanged baseline (main a7a5d98b) BEFORE permissions
 * were centralised; it must pass unchanged after (owner condition "RBAC identical").
 *
 * Two independent checks per case:
 *   1. an oracle written from the baseline App.jsx / Sidebar.jsx / Topbar.jsx rules (below);
 *   2. a snapshot of the whole matrix taken on the baseline (__snapshots__/rbacProof.test.jsx.snap).
 * The real App, Layout, Sidebar and Topbar are rendered; only the pages are stubs (each renders
 * "PAGE:<name>") and the network/socket are faked. The backend stays the real lock (not tested here).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';

const m = vi.hoisted(() => ({ auth: { user: null, isAuth: false } }));

vi.mock('../hooks/useAuth.js', () => ({
  useAuth: () => m.auth, clearToken: () => {}, getToken: () => null, setToken: () => {},
}));
vi.mock('../api/socket.js', () => ({ socket: { connected: false, emit: () => {} }, useSocketEvent: () => {} }));
vi.mock('../api/client.js', () => ({ Stats: { businessDate: () => Promise.resolve({ business_timezone: 'Asia/Riyadh' }) } }));

// Page stubs — one per page module App.jsx loads.
vi.mock('../pages/Login.jsx', () => ({ default: () => 'PAGE:Login' }));
vi.mock('../pages/Dashboard.jsx', () => ({ default: () => 'PAGE:Dashboard' }));
vi.mock('../pages/Agents.jsx', () => ({ default: () => 'PAGE:Agents' }));
vi.mock('../pages/Queues.jsx', () => ({ default: () => 'PAGE:Queues' }));
vi.mock('../pages/LiveCalls.jsx', () => ({ default: () => 'PAGE:LiveCalls' }));
vi.mock('../pages/QueueStats.jsx', () => ({ default: () => 'PAGE:QueueStats' }));
vi.mock('../pages/LiveAgents.jsx', () => ({ default: () => 'PAGE:LiveAgents' }));
vi.mock('../pages/LiveOperations.jsx', () => ({ default: () => 'PAGE:LiveOperations' }));
vi.mock('../pages/Reports.jsx', () => ({ default: () => 'PAGE:Reports' }));
vi.mock('../pages/AgentPerformanceDashboard.jsx', () => ({ default: () => 'PAGE:AgentPerformance' }));
vi.mock('../pages/UserManagement.jsx', () => ({ default: () => 'PAGE:UserManagement' }));
vi.mock('../pages/ActiveSessions.jsx', () => ({ default: () => 'PAGE:ActiveSessions' }));
vi.mock('../pages/BreakCodes.jsx', () => ({ default: () => 'PAGE:BreakCodes' }));
vi.mock('../pages/BusinessHours.jsx', () => ({ default: () => 'PAGE:BusinessHours' }));
vi.mock('../pages/DispositionCodes.jsx', () => ({ default: () => 'PAGE:DispositionCodes' }));
vi.mock('../pages/ActivityLog.jsx', () => ({ default: () => 'PAGE:ActivityLog' }));
vi.mock('../pages/Wallboard.jsx', () => ({ default: () => 'PAGE:Wallboard' }));
vi.mock('../pages/reports/BreakHistoryReport.jsx', () => ({ default: () => 'PAGE:BreakHistory' }));
vi.mock('../pages/reports/CallHistoryReport.jsx', () => ({ default: () => 'PAGE:CallHistory' }));
vi.mock('../pages/Callbacks.jsx', () => ({ default: () => 'PAGE:Callbacks' }));
vi.mock('../pages/SystemHealth.jsx', () => ({ default: () => 'PAGE:SystemHealth' }));
vi.mock('../pages/CallRecording.jsx', () => ({ default: () => 'PAGE:CallRecording' }));
vi.mock('../pages/quality/QualityForms.jsx', () => ({ default: () => 'PAGE:QualityForms' }));
vi.mock('../pages/quality/QualityFormBuilder.jsx', () => ({ default: () => 'PAGE:QualityFormBuilder' }));
vi.mock('../pages/quality/EvaluateCall.jsx', () => ({ default: () => 'PAGE:EvaluateCall' }));
vi.mock('../pages/quality/EvaluationDetail.jsx', () => ({ default: () => 'PAGE:EvaluationDetail' }));
vi.mock('../pages/quality/QualityReport.jsx', () => ({ default: () => 'PAGE:QualityReport' }));

const { default: App } = await import('../App.jsx');
const { default: appSource } = await import('../App.jsx?raw');

// ── The baseline rules, written out by hand (oracle) ──────────────────────────
const PERMS = ['view_reports', 'change_agent_state', 'manage_break_codes', 'manage_dispositions',
  'manage_business_hours', 'view_activity_log', 'evaluate_calls', 'view_caller_id'];

// [url, page it shows when allowed, rule]. Rules: 'public' | 'auth' | 'admin' | 'sup' | 'quality' | <permission>
const ROUTES = [
  ['/', 'Dashboard', 'auth'],
  ['/live-operations', 'LiveOperations', 'auth'],
  ['/live-calls', 'LiveCalls', 'auth'],
  ['/live-agents', 'LiveAgents', 'auth'],
  ['/agents', 'Agents', 'auth'],
  ['/queues', 'Queues', 'auth'],
  ['/queue-stats', 'QueueStats', 'auth'],
  ['/wallboard', 'Wallboard', 'auth'],
  ['/callbacks', 'Callbacks', 'sup'],
  ['/reports', 'Reports', 'view_reports'],
  ['/agent-performance', 'AgentPerformance', 'view_reports'],
  ['/reports/break-history', 'BreakHistory', 'view_reports'],
  ['/reports/call-history', 'CallHistory', 'view_reports'],
  ['/reports/quality', 'QualityReport', 'view_reports'],
  ['/break-codes', 'BreakCodes', 'manage_break_codes'],
  ['/business-hours', 'BusinessHours', 'manage_business_hours'],
  ['/disposition-codes', 'DispositionCodes', 'manage_dispositions'],
  ['/activity-log', 'ActivityLog', 'view_activity_log'],
  ['/system-health', 'SystemHealth', 'admin'],
  ['/call-recording', 'CallRecording', 'admin'],
  ['/quality-forms', 'QualityForms', 'admin'],
  ['/quality-forms/7', 'QualityFormBuilder', 'admin'],
  ['/users', 'UserManagement', 'admin'],
  ['/security/sessions', 'ActiveSessions', 'sup'],   // 0d: every staff user (own sessions at least); the server scopes the rest
  ['/quality/calls/abc-123', 'EvaluateCall', 'quality'],
  ['/quality/evaluations/5', 'EvaluationDetail', 'quality'],
  ['/login', 'Login', 'public'],
  ['/no-such-page', null, 'unknown'],
];

const sup = (permissions) => ({ id: 2, username: 'priya', role: 'supervisor', permissions });
// [name, useAuth() result]
const USERS = [
  ['signed out', { user: null, isAuth: false }],
  ['admin', { user: { id: 1, username: 'admin', role: 'admin', permissions: [] }, isAuth: true }],
  ['supervisor, no permissions', { user: sup([]), isAuth: true }],
  ...PERMS.map((p) => [`supervisor + ${p}`, { user: sup([p]), isAuth: true }]),
  ['supervisor, all permissions', { user: sup([...PERMS]), isAuth: true }],
  ['supervisor, permissions missing', { user: { id: 3, username: 'old', role: 'supervisor' }, isAuth: true }],
  ['agent token', { user: { id: 9, username: '1004', role: 'agent', permissions: [] }, isAuth: true }],
  // Odd token contents (security review): none of these may count as admin or as holding a permission.
  ['role in wrong case (Admin)', { user: { id: 4, username: 'x', role: 'Admin', permissions: [] }, isAuth: true }],
  ['permissions as a string', { user: { id: 5, username: 'y', role: 'supervisor', permissions: 'view_reports' }, isAuth: true }],
  ["'admin' listed as a permission", { user: { id: 6, username: 'z', role: 'supervisor', permissions: ['admin'] }, isAuth: true }],
  // QA review: more shapes seen or possible in real tokens.
  ['admin, permissions missing', { user: { id: 7, username: 'a2', role: 'admin' }, isAuth: true }],
  ['agent token holding view_reports', { user: { id: 8, username: '1005', role: 'agent', permissions: ['view_reports'] }, isAuth: true }],
  ['supervisor + view_reports + evaluate_calls', { user: sup(['view_reports', 'evaluate_calls']), isAuth: true }],
];

function allowed(rule, u) {
  const isAdmin = u?.role === 'admin';
  const has = (p) => isAdmin || (Array.isArray(u?.permissions) && u.permissions.includes(p));
  if (rule === 'auth') return true;
  if (rule === 'admin') return isAdmin;
  if (rule === 'sup') return isAdmin || u?.role === 'supervisor';
  if (rule === 'quality') return has('evaluate_calls') || has('view_reports');
  return has(rule);
}
/** Where a user lands: [pathname, page shown]. */
function expectedLanding(url, page, rule, auth) {
  if (rule === 'public') return [url, page];
  if (!auth.isAuth) return ['/login', 'Login'];
  if (rule === 'unknown' || !allowed(rule, auth.user)) return ['/', 'Dashboard'];
  return [url, page];
}

const BASE = ['Dashboard', 'Live Operations', 'Queue Stats', 'Wallboard', 'Agents', 'Queues'];
function expectedSidebar(u) {
  const isAdmin = u?.role === 'admin';
  const has = (p) => isAdmin || (Array.isArray(u?.permissions) && u.permissions.includes(p));
  const operations = [...BASE, ...(isAdmin || u?.role === 'supervisor' ? ['Callbacks'] : [])];
  const management = [
    ...(has('view_reports') ? ['Reports', 'Agent Performance', 'Break History', 'Call History', 'Quality'] : []),
    ...(has('manage_break_codes') ? ['Break Codes'] : []),
    ...(has('manage_business_hours') ? ['Business hours'] : []),
    ...(has('manage_dispositions') ? ['Call Outcomes'] : []),
    ...(has('view_activity_log') ? ['Activity Log'] : []),
    ...(isAdmin ? ['Quality forms', 'User Management', 'Active sessions', 'Call recording', 'System health'] : []),
    ...(!isAdmin && u?.role === 'supervisor' ? ['Active sessions'] : []),   // 0d: own sessions at least
  ];
  return { operations, management, managementHeading: management.length > 0 };
}

// ── Rendering helpers ─────────────────────────────────────────────────────────
let host; let root; let loc;
function Probe() { loc = useLocation().pathname; return null; }
async function settle() {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function open(url) {
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: [url] },
    createElement(App), createElement(Probe))));
  await settle();
  const pages = (document.body.textContent.match(/PAGE:\w+/g) || []).map((s) => s.slice(5));
  return { path: loc, pages };
}
function sidebar() {
  const aside = document.querySelector('aside[aria-label="Main navigation"]');
  if (!aside) return null;
  const nav = aside.querySelector('nav');
  const headings = [...nav.querySelectorAll(':scope > p')].map((p) => p.textContent.trim());
  const groups = [...nav.querySelectorAll(':scope > div')].map((d) => [...d.querySelectorAll('a')]);
  const labels = (g) => (g || []).map((a) => a.textContent.trim());
  const links = [...nav.querySelectorAll('a')].map((a) => `${a.textContent.trim()} → ${a.getAttribute('href')}`);
  return { headings, operations: labels(groups[0]), management: labels(groups[1]), links };
}
async function accountMenu() {
  const btn = document.querySelector('button[aria-haspopup="menu"]');
  if (!btn) return null;
  await act(async () => { btn.click(); });
  return [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((b) => b.textContent.trim());
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  host = document.createElement('div'); document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); document.body.innerHTML = ''; document.documentElement.className = ''; });

// ── 1. Route × user matrix ────────────────────────────────────────────────────
describe('RBAC proof — every route × every kind of user lands where it does on the baseline', () => {
  const matrix = {};
  for (const [who, auth] of USERS) {
    it(`${who}`, async () => {
      m.auth = auth;
      const got = {};
      for (const [url, page, rule] of ROUTES) {
        act(() => root.unmount()); root = createRoot(host);
        const r = await open(url);
        const [path, shown] = expectedLanding(url, page, rule, auth);
        expect({ url, path: r.path, pages: r.pages }).toEqual({ url, path, pages: [shown] });
        got[url] = `${r.path} → ${r.pages.join(',')}`;
      }
      matrix[who] = got;
      expect(got).toMatchSnapshot();
    });
  }
  it('covers every route App.jsx defines (read from its source) and 20 kinds of user', () => {
    const paths = [...appSource.matchAll(/<Route\s[^>]*path="([^"]+)"/g)].map((x) => x[1])
      .map((p) => (p.startsWith('/') || p === '*' ? p : `/${p}`)).filter((p) => p !== '*');
    const toRe = (p) => new RegExp(`^${p.replace(/:[^/]+/g, '[^/]+')}$`);
    for (const p of [...paths, '/']) {
      expect([p, ROUTES.some(([url]) => toRe(p).test(url))]).toEqual([p, true]);
    }
    expect(paths.length + 1).toBe(ROUTES.length - 1); // + index route "/", − the unknown-url case
    expect(USERS).toHaveLength(20);
  });
});

// ── 2. Sidebar, Management heading, account menu ──────────────────────────────
describe('RBAC proof — sidebar items, Management heading and account menu per user', () => {
  for (const [who, auth] of USERS.filter(([, a]) => a.isAuth)) {
    it(`${who}`, async () => {
      m.auth = auth;
      await open('/');
      const s = sidebar();
      const want = expectedSidebar(auth.user);
      expect(s.operations).toEqual(want.operations);
      expect(s.management).toEqual(want.management);
      expect(s.headings).toEqual(want.managementHeading ? ['Operations', 'Management'] : ['Operations']);
      const menu = await accountMenu();
      expect(menu.includes('User Management')).toBe(auth.user.role === 'admin');
      expect(menu).toContain('Sign out');
      // Every visible link points at the page of the same name (label → href is in the snapshot too).
      expect(s.links).toHaveLength(want.operations.length + want.management.length);
      expect({ sidebar: s, menu }).toMatchSnapshot();
    });
  }
});
