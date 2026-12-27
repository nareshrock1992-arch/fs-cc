import { lazy, Suspense } from 'react';
import { Navigate, Routes, Route, useLocation } from 'react-router-dom';
// PERF-1: pages are loaded on demand (code splitting); Login and Layout stay in the main bundle.
import { useAuth } from './hooks/useAuth.js';
import { noteSessionEnded } from './lib/session.js';
// UI Phase 1B: who may open which page lives in one table (lib/can.js ROUTE_ACCESS).
import RequireAccess from './components/RequireAccess.jsx';

import Layout from './components/layout/Layout.jsx';
import Login from './pages/Login.jsx';
const Dashboard = lazy(() => import('./pages/Dashboard.jsx'));
const Agents = lazy(() => import('./pages/Agents.jsx'));
const Queues = lazy(() => import('./pages/Queues.jsx'));
const LiveCalls = lazy(() => import('./pages/LiveCalls.jsx'));
const QueueStats = lazy(() => import('./pages/QueueStats.jsx'));
const LiveAgents = lazy(() => import('./pages/LiveAgents.jsx'));
const LiveOperations = lazy(() => import('./pages/LiveOperations.jsx'));
const Reports = lazy(() => import('./pages/Reports.jsx'));
const AgentPerformanceDashboard = lazy(() => import('./pages/AgentPerformanceDashboard.jsx'));
const UserManagement = lazy(() => import('./pages/UserManagement.jsx'));
const ActiveSessions = lazy(() => import('./pages/ActiveSessions.jsx'));
const BreakCodes = lazy(() => import('./pages/BreakCodes.jsx'));
const BusinessHours = lazy(() => import('./pages/BusinessHours.jsx'));
const DispositionCodes = lazy(() => import('./pages/DispositionCodes.jsx'));
const ActivityLog = lazy(() => import('./pages/ActivityLog.jsx'));
const Wallboard = lazy(() => import('./pages/Wallboard.jsx'));
const BreakHistoryReport = lazy(() => import('./pages/reports/BreakHistoryReport.jsx'));
const CallHistoryReport = lazy(() => import('./pages/reports/CallHistoryReport.jsx'));
const Callbacks = lazy(() => import('./pages/Callbacks.jsx'));
const SystemHealth = lazy(() => import('./pages/SystemHealth.jsx'));
const CallRecording = lazy(() => import('./pages/CallRecording.jsx'));
const QualityForms = lazy(() => import('./pages/quality/QualityForms.jsx'));
const QualityFormBuilder = lazy(() => import('./pages/quality/QualityFormBuilder.jsx'));
const EvaluateCall = lazy(() => import('./pages/quality/EvaluateCall.jsx'));
const EvaluationDetail = lazy(() => import('./pages/quality/EvaluationDetail.jsx'));
const QualityReport = lazy(() => import('./pages/quality/QualityReport.jsx'));

function ProtectedRoute({ children }) {
  const { isAuth, expired } = useAuth();
  const location = useLocation();
  // F-1a P2: an expired sign-in found on page load gets the same "session ended" message
  // and return-to-page as a 401 from the server.
  if (expired) noteSessionEnded(location.pathname + location.search);
  return isAuth ? children : <Navigate to="/login" replace />;
}

// QM1: scoring a call / an evaluation — admins, "Evaluate calls" or "View reports" (the server
// checks queues and answers 404 outside them). Exported before 1B, so the name is kept.
export function QualityRoute({ children }) {
  return <RequireAccess page="/quality/calls/:callUuid">{children}</RequireAccess>;
}

// `page` = the route pattern in lib/can.js ROUTE_ACCESS (signed out → /login, no access → /).
const guard = (page, element) => <RequireAccess page={page}>{element}</RequireAccess>;

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      {/* Full-screen wallboard for a TV (M2): any signed-in portal user, no sidebar. */}
      <Route path="/wallboard" element={
        <ProtectedRoute>
          <Suspense fallback={<p className="p-4 text-sm text-ink-dim" role="status">Loading…</p>}><Wallboard /></Suspense>
        </ProtectedRoute>
      } />

      <Route
        element={
          <ProtectedRoute>
            <Layout />
          </ProtectedRoute>
        }
      >
        <Route index element={<Dashboard />} />
        {/* Primary supervisor real-time workspace. /live-calls and /live-agents
            are retained below as secondary detail views (deep links preserved). */}
        <Route path="live-operations" element={<LiveOperations />} />
        <Route path="live-calls" element={<LiveCalls />} />
        <Route path="live-agents" element={<LiveAgents />} />
        <Route path="agents" element={<Agents />} />
        <Route path="queues" element={<Queues />} />
        <Route path="queue-stats" element={<QueueStats />} />
        {/* M8 part 3a: callbacks list — admins and supervisors (same rule as the backend). */}
        <Route path="callbacks" element={guard('/callbacks', <Callbacks />)} />
        <Route path="reports" element={guard('/reports', <Reports />)} />
        <Route path="agent-performance" element={guard('/agent-performance', <AgentPerformanceDashboard />)} />
        <Route path="reports/break-history" element={guard('/reports/break-history', <BreakHistoryReport />)} />
        <Route path="reports/call-history" element={guard('/reports/call-history', <CallHistoryReport />)} />
        <Route path="break-codes" element={guard('/break-codes', <BreakCodes />)} />
        <Route path="business-hours" element={guard('/business-hours', <BusinessHours />)} />
        <Route path="disposition-codes" element={guard('/disposition-codes', <DispositionCodes />)} />
        <Route path="activity-log" element={guard('/activity-log', <ActivityLog />)} />
        <Route path="system-health" element={guard('/system-health', <SystemHealth />)} />
        <Route path="call-recording" element={guard('/call-recording', <CallRecording />)} />
        {/* QM1 quality scoring */}
        <Route path="quality-forms" element={guard('/quality-forms', <QualityForms />)} />
        <Route path="quality-forms/:id" element={guard('/quality-forms/:id', <QualityFormBuilder />)} />
        <Route path="reports/quality" element={guard('/reports/quality', <QualityReport />)} />
        <Route path="quality/calls/:callUuid" element={guard('/quality/calls/:callUuid', <EvaluateCall />)} />
        <Route path="quality/evaluations/:id" element={guard('/quality/evaluations/:id', <EvaluationDetail />)} />
        <Route path="users" element={guard('/users', <UserManagement />)} />
        <Route path="security/sessions" element={guard('/security/sessions', <ActiveSessions />)} />
      </Route>

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
