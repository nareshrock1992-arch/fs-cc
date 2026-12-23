import { useEffect } from 'react';
import { useAgentAuth }     from './hooks/useAgentAuth.js';
import { useTheme }         from './hooks/useTheme.js';
import { authenticateAgent, cancelAuthRetry } from './api/socket.js';
import Login     from './pages/Login.jsx';
import Dashboard from './pages/Dashboard.jsx';

export default function App() {
  const auth  = useAgentAuth();
  const theme = useTheme();

  useEffect(() => {
    authenticateAgent(auth.token || null);
    // Unmount / token change: no pending 'agent:auth-error' retry outlives this session.
    return () => cancelAuthRetry();
  }, [auth.token]);

  if (!auth.isAuthenticated) {
    return <Login onLogin={auth.login} theme={theme} notice={auth.notice} />;
  }

  return <Dashboard auth={auth} theme={theme} />;
}
