import { useState } from 'react';
import { api, describe, setSessionToken, type PublicUser } from '../api';

/** Full-page sign-in, shown when the daemon requires a session and this browser has none. */
export function SignIn({ onSignedIn }: { onSignedIn: (u: PublicUser) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const r = await api.login(username, password);
      setSessionToken(r.token);
      onSignedIn(r.user);
    } catch (err) {
      setError(describe(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="signin">
      <form className="signin-card" onSubmit={submit}>
        <div className="brand">
          <span className="logo" aria-hidden>
            ◈
          </span>{' '}
          OpenWITSML
        </div>
        <p className="muted small">Sign in to the OpenWITSML service on this computer.</p>
        <label>
          User name
          <input autoFocus autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} />
        </label>
        <label>
          Password
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error && <div className="unit-warn small">{error}</div>}
        <button type="submit" disabled={busy || !username || !password}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </div>
  );
}
