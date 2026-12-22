import { Navigate } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth.js';
import { canOpen } from '../lib/can.js';

/**
 * Route guard for one page (UI Phase 1B). `page` is the route pattern in lib/can.js ROUTE_ACCESS.
 * Signed out → /login; signed in without access → the dashboard ("/"). Same behaviour as the
 * per-page guards it replaces; the server still checks every API call.
 */
export default function RequireAccess({ page, children }) {
  const { user, isAuth } = useAuth();
  if (!isAuth) return <Navigate to="/login" replace />;
  if (!canOpen(user, page)) return <Navigate to="/" replace />;
  return children;
}
