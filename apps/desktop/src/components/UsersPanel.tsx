import { useCallback, useEffect, useState } from 'react';
import { api, describe, setSessionToken, type AuthStatus, type PublicUser, type Role } from '../api';

interface Props {
  status: AuthStatus;
  onChanged: () => void;
  onError: (e: unknown) => void;
}

const ROLE_TEXT: Record<Role, string> = {
  viewer: 'sees everything, changes nothing',
  operator: 'viewer + start/stop sync jobs and WITS0 feeds',
  editor: 'operator + edit stores, copy, change jobs, feeds and the dictionary',
  admin: 'editor + store connections, alert settings and users',
};

/** Sign-in set-up (first admin), user administration for admins, and "change my password" for everyone. */
export function UsersPanel({ status, onChanged, onError }: Props) {
  if (!status.authRequired) return <FirstAdmin onDone={onChanged} />;
  return (
    <div className="users">
      {status.user?.role === 'admin' && <UserAdmin me={status.user} onError={onError} />}
      <ChangePassword />
    </div>
  );
}

function FirstAdmin({ onDone }: { onDone: () => void }) {
  const [f, setF] = useState({ username: '', displayName: '', password: '', again: '' });
  const [error, setError] = useState('');
  const mismatch = f.again !== '' && f.password !== f.again;
  const create = async () => {
    try {
      const r = await api.setupAdmin(f.username, f.password, f.displayName || undefined);
      setSessionToken(r.token);
      onDone();
    } catch (e) {
      setError(describe(e));
    }
  };
  return (
    <div className="wits-card editing">
      <h3>Sign-in is off</h3>
      <p>
        Anyone who can open this screen on this computer can change stores, sync jobs and connections. Create an <b>admin</b> account to require sign-in; you can then add viewers, operators and
        editors.
      </p>
      <div className="form-grid">
        <label>
          User name
          <input value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} autoComplete="username" />
        </label>
        <label>
          Display name
          <input value={f.displayName} onChange={(e) => setF({ ...f, displayName: e.target.value })} />
        </label>
        <label>
          Password (8+ characters)
          <input type="password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} autoComplete="new-password" />
        </label>
        <label>
          Password again
          <input type="password" value={f.again} onChange={(e) => setF({ ...f, again: e.target.value })} autoComplete="new-password" />
        </label>
      </div>
      {mismatch && <div className="unit-warn small">The passwords differ.</div>}
      {error && <div className="unit-warn small">{error}</div>}
      <div className="toolbar">
        <button disabled={!f.username || f.password.length < 8 || f.password !== f.again} onClick={() => void create()}>
          Create admin and turn sign-in on
        </button>
      </div>
    </div>
  );
}

function UserAdmin({ me, onError }: { me: PublicUser; onError: (e: unknown) => void }) {
  const [users, setUsers] = useState<PublicUser[]>([]);
  const [add, setAdd] = useState({ username: '', displayName: '', role: 'viewer' as Role, password: '' });
  const [reset, setReset] = useState<{ id: string; password: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  const load = useCallback(() => api.users().then(setUsers).catch(onError), [onError]);
  useEffect(() => void load(), [load]);

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await load();
    } catch (e) {
      onError(e);
    }
  };

  return (
    <>
      <h3>Users</h3>
      <table className="grid">
        <thead>
          <tr>
            <th>User</th>
            <th>Role</th>
            <th>Active</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {users.map((u) => (
            <tr key={u.id} className={u.disabled ? 'muted' : ''}>
              <td>
                <b>{u.username}</b> {u.displayName && <span className="muted">{u.displayName}</span>} {u.id === me.id && <span className="pill">you</span>}
              </td>
              <td>
                <select value={u.role} onChange={(e) => void run(() => api.updateUser(u.id, { role: e.target.value as Role }))} title={ROLE_TEXT[u.role]}>
                  {(Object.keys(ROLE_TEXT) as Role[]).map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              </td>
              <td>
                <input type="checkbox" checked={!u.disabled} onChange={(e) => void run(() => api.updateUser(u.id, { disabled: !e.target.checked }))} />
              </td>
              <td className="actions">
                {reset?.id === u.id ? (
                  <>
                    <input type="password" placeholder="new password" value={reset.password} onChange={(e) => setReset({ id: u.id, password: e.target.value })} autoComplete="new-password" />
                    <button className="small" disabled={reset.password.length < 8} onClick={() => void run(() => api.updateUser(u.id, { password: reset.password })).then(() => setReset(null))}>
                      Set
                    </button>
                    <button className="small ghost" onClick={() => setReset(null)}>
                      Cancel
                    </button>
                  </>
                ) : (
                  <button className="small ghost" onClick={() => setReset({ id: u.id, password: '' })}>
                    Reset password
                  </button>
                )}
                {confirmDelete === u.id ? (
                  <button className="small danger" onClick={() => void run(() => api.deleteUser(u.id)).then(() => setConfirmDelete(null))}>
                    Really delete {u.username}
                  </button>
                ) : (
                  <button className="icon" title="Delete user" disabled={u.id === me.id} onClick={() => setConfirmDelete(u.id)}>
                    ×
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="muted small">
        {(Object.keys(ROLE_TEXT) as Role[]).map((r) => (
          <div key={r}>
            <b>{r}</b>: {ROLE_TEXT[r]}
          </div>
        ))}
      </div>

      <h4>Add a user</h4>
      <div className="form-grid">
        <label>
          User name
          <input value={add.username} onChange={(e) => setAdd({ ...add, username: e.target.value })} autoComplete="off" />
        </label>
        <label>
          Display name
          <input value={add.displayName} onChange={(e) => setAdd({ ...add, displayName: e.target.value })} />
        </label>
        <label>
          Role
          <select value={add.role} onChange={(e) => setAdd({ ...add, role: e.target.value as Role })}>
            {(Object.keys(ROLE_TEXT) as Role[]).map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </label>
        <label>
          First password (8+)
          <input type="password" value={add.password} onChange={(e) => setAdd({ ...add, password: e.target.value })} autoComplete="new-password" />
        </label>
      </div>
      <div className="toolbar">
        <button
          disabled={!add.username || add.password.length < 8}
          onClick={() =>
            void run(() => api.createUser({ ...add, displayName: add.displayName || undefined })).then(() => setAdd({ username: '', displayName: '', role: 'viewer', password: '' }))
          }
        >
          Add user
        </button>
      </div>
    </>
  );
}

function ChangePassword() {
  const [f, setF] = useState({ current: '', next: '' });
  const [note, setNote] = useState('');
  const change = async () => {
    try {
      const r = await api.changePassword(f.current, f.next);
      setSessionToken(r.token);
      setF({ current: '', next: '' });
      setNote('Password changed.');
    } catch (e) {
      setNote(describe(e));
    }
  };
  return (
    <>
      <h4>Change my password</h4>
      <div className="form-grid">
        <label>
          Current password
          <input type="password" value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} autoComplete="current-password" />
        </label>
        <label>
          New password (8+)
          <input type="password" value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} autoComplete="new-password" />
        </label>
      </div>
      <div className="toolbar">
        <button className="ghost" disabled={!f.current || f.next.length < 8} onClick={() => void change()}>
          Change password
        </button>
        {note && <span className="muted small">{note}</span>}
      </div>
    </>
  );
}
