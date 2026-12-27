import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Radio, Eye, EyeOff, LogIn, AlertCircle, Info } from 'lucide-react';
import { Auth } from '../api/client.js';
import { setToken } from '../hooks/useAuth.js';
import { peekSessionNotice, clearSessionNotice, takeReturnPath } from '../lib/session.js';
import { setSessionExpiry } from '../lib/sessionExpiry.js';

export default function Login() {
  const navigate = useNavigate();

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPw,   setShowPw]   = useState(false);
  const [error,    setError]    = useState('');
  const [loading,  setLoading]  = useState(false);
  // F-1a P2: "Your session has ended" — shown once after the server ended the session.
  const [notice,   setNotice]   = useState(() => peekSessionNotice());
  useEffect(() => { clearSessionNotice(); }, []);

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    setNotice('');
    if (!username.trim() || !password) {
      setError('Please enter your username and password.');
      return;
    }
    setLoading(true);
    try {
      const { token, session } = await Auth.login(username.trim().toLowerCase(), password);
      setToken(token);
      if (session?.expiresAt) setSessionExpiry(session.expiresAt);   // FS-CC 0d: time-limit warning
      navigate(takeReturnPath(), { replace: true });   // back to the page the session ended on
    } catch (err) {
      const msg = err.response?.data?.error || err.message || 'Login failed.';
      setError(msg);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen bg-panel-bg flex items-center justify-center p-4"
         style={{ backgroundImage: 'radial-gradient(circle at 30% 20%, rgba(37,99,235,0.06), transparent 50%), radial-gradient(circle at 70% 80%, rgba(76,142,245,0.04), transparent 50%)' }}>

      <div className="w-full max-w-sm animate-slide-in-up">

        {/* Brand */}
        <div className="text-center mb-8">
          <div className="inline-flex items-center justify-center h-14 w-14 rounded-2xl bg-brand mb-5">
            <Radio size={24} className="text-white" />
          </div>
          <h1 className="font-display font-bold text-2xl text-ink">Switchboard</h1>
          <p className="text-sm text-ink-faint mt-1">SIPCommunication Contact Center</p>
        </div>

        {/* Card */}
        <div className="bg-panel-surface border border-panel-border rounded-2xl shadow-card-dark p-7">
          <p className="text-sm font-semibold text-ink-dim mb-5">Sign in to your account</p>

          {/* Session ended (polite: it is information, not an error the user made) */}
          {notice && !error && (
            <div role="status" aria-live="polite" className="mb-5 flex items-start gap-2.5 rounded-lg bg-info/10 border border-info/25 px-3.5 py-3">
              <Info size={15} className="text-info shrink-0 mt-0.5" aria-hidden="true" />
              <p className="text-sm text-ink leading-snug">{notice}</p>
            </div>
          )}

          {/* Error */}
          {error && (
            <div role="alert" className="mb-5 flex items-start gap-2.5 rounded-lg bg-lamp-alert/10 border border-lamp-alert/25 px-3.5 py-3">
              <AlertCircle size={15} className="text-lamp-alert shrink-0 mt-0.5" aria-hidden="true" />
              <p className="text-sm text-lamp-alert leading-snug">{error}</p>
            </div>
          )}

          <form onSubmit={handleSubmit} noValidate className="space-y-4">
            {/* Username */}
            <div>
              <label htmlFor="login-username" className="block text-[0.6875rem] font-semibold text-ink-faint mb-1.5">
                Username
              </label>
              <input
                id="login-username"
                type="text"
                autoComplete="username"
                autoFocus
                value={username}
                onChange={e => setUsername(e.target.value)}
                placeholder="admin"
                className="field-input"
              />
            </div>

            {/* Password */}
            <div>
              <label htmlFor="login-password" className="block text-[0.6875rem] font-semibold text-ink-faint mb-1.5">
                Password
              </label>
              <div className="relative">
                <input
                  id="login-password"
                  type={showPw ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={password}
                  onChange={e => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className="field-input pr-10"
                />
                <button
                  type="button"
                  onClick={() => setShowPw(v => !v)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 h-7 w-7 inline-flex items-center justify-center rounded text-ink-faint hover:text-ink-dim transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/50"
                  aria-label={showPw ? 'Hide password' : 'Show password'}
                  aria-controls="login-password"
                >
                  {showPw ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={loading}
              className="btn-primary w-full py-2.5 mt-1"
            >
              {loading
                ? <span className="h-4 w-4 rounded-full border-2 border-white/30 border-t-white animate-spin" />
                : <LogIn size={15} />}
              {loading ? 'Signing in…' : 'Sign In'}
            </button>
          </form>
        </div>

        <p className="text-center text-[0.6875rem] text-ink-faint mt-5">
          SIPCommunication ACD · Avaya Aura Gateway
        </p>
      </div>
    </div>
  );
}
