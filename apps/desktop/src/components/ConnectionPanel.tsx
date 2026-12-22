import { useEffect, useState, type FormEvent } from 'react';
import { api, type ConnectionInput, type ConnectionProfile } from '../api';

interface Props {
  connections: ConnectionProfile[];
  /** True once the daemon answered — only then is an empty list really empty. */
  loaded: boolean;
  activeId: string | null;
  onConnect: (id: string, known?: ConnectionProfile) => void;
  /** Closes the open store without removing it. */
  onDisconnect: () => void;
  onChanged: () => Promise<void> | void;
  onError: (e: unknown) => void;
}

const EMPTY: ConnectionInput = { name: '', url: '', username: '', password: '', insecureTls: false, limitsWithoutCurveList: false };

export function ConnectionPanel({ connections, loaded, activeId, onConnect, onDisconnect, onChanged, onError }: Props) {
  const [adding, setAdding] = useState(false);
  /** The saved connection the form is changing; null while the form adds a new one. */
  const [editing, setEditing] = useState<ConnectionProfile | null>(null);
  const [form, setForm] = useState<ConnectionInput>(EMPTY);
  const [busy, setBusy] = useState(false);

  // Open the form for a first-time user, but never over an existing list.
  useEffect(() => {
    if (loaded && connections.length === 0) setAdding(true);
  }, [loaded, connections.length]);

  const set = <K extends keyof ConnectionInput>(k: K, v: ConnectionInput[K]) => setForm((f) => ({ ...f, [k]: v }));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      if (editing) {
        // Password and secret: only sent when typed, so the saved ones stay otherwise.
        const updated = await api.updateConnection(editing.id, {
          name: form.name,
          url: form.url,
          username: form.username || null,
          ...(form.password ? { password: form.password } : {}),
          version: form.version || null,
          etpUrl: form.etpUrl || null,
          etpVersion: form.etpUrl ? form.etpVersion || null : null,
          etpAuth: form.etpUrl ? form.etpAuth || null : null,
          etpTokenUrl: form.etpUrl && form.etpAuth === 'oauth2' ? form.etpTokenUrl || null : null,
          etpClientId: form.etpUrl && form.etpAuth === 'oauth2' ? form.etpClientId || null : null,
          etpScope: form.etpUrl && form.etpAuth === 'oauth2' ? form.etpScope || null : null,
          ...(form.etpSecret ? { etpSecret: form.etpSecret } : {}),
          insecureTls: form.insecureTls ?? false,
          limitsWithoutCurveList: form.limitsWithoutCurveList ?? false,
        });
        setForm(EMPTY);
        setEditing(null);
        setAdding(false);
        await onChanged();
        onConnect(updated.id, updated);
        return;
      }
      const created = await api.createConnection({
        ...form,
        version: form.version || undefined,
        username: form.username || undefined,
        password: form.password || undefined,
        etpAuth: form.etpUrl ? form.etpAuth || undefined : undefined,
        etpTokenUrl: form.etpTokenUrl || undefined,
        etpClientId: form.etpClientId || undefined,
        etpScope: form.etpScope || undefined,
        etpSecret: form.etpSecret || undefined,
      });
      setForm(EMPTY);
      setAdding(false);
      await onChanged();
      onConnect(created.id, created);
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  };

  const startEdit = (c: ConnectionProfile) => {
    setEditing(c);
    setForm({
      name: c.name,
      url: c.url ?? '',
      username: c.username ?? '',
      password: '',
      version: c.version,
      etpUrl: c.etpUrl,
      etpVersion: c.etpVersion,
      etpAuth: c.etpAuth,
      etpTokenUrl: c.etpTokenUrl,
      etpClientId: c.etpClientId,
      etpScope: c.etpScope,
      etpSecret: '',
      insecureTls: c.insecureTls ?? false,
      limitsWithoutCurveList: c.limitsWithoutCurveList ?? false,
    });
    setAdding(true);
  };

  const closeForm = () => {
    setAdding(false);
    setEditing(null);
    setForm(EMPTY);
  };

  const remove = async (id: string) => {
    try {
      await api.deleteConnection(id);
      // Removing the open store closes it: its tree and open object must not stay on screen.
      if (id === activeId) onDisconnect();
      if (editing?.id === id) closeForm();
      await onChanged();
    } catch (err) {
      onError(err);
    }
  };

  return (
    <div className="connections-panel">
      <div className="pane-title">
        <h2>Stores</h2>
        <button className="small" onClick={() => (adding ? closeForm() : setAdding(true))}>
          {adding ? 'Cancel' : '+ Add'}
        </button>
      </div>

      {adding && (
        <form className="form" onSubmit={submit}>
          {editing && <div className="muted small">Editing "{editing.name}". Leave the password empty to keep the saved one.</div>}
          <label>
            Name
            <input required value={form.name} onChange={(e) => set('name', e.target.value)} placeholder="Rig store (EDR)" />
          </label>
          <label>
            Store URL {form.etpUrl ? <span className="muted small">(optional with an ETP URL: a WITSML 2.x store has none)</span> : null}
            <input required={!form.etpUrl} type="url" value={form.url} onChange={(e) => set('url', e.target.value)} placeholder="https://host/witsml/store.asmx" />
          </label>
          <label>
            Username
            <input value={form.username ?? ''} onChange={(e) => set('username', e.target.value)} autoComplete="off" />
          </label>
          <label>
            Password
            <input type="password" value={form.password ?? ''} onChange={(e) => set('password', e.target.value)} autoComplete="new-password" placeholder={editing?.hasPassword ? 'saved; type to change' : ''} />
          </label>
          <label>
            Schema version
            <select value={form.version ?? ''} onChange={(e) => set('version', (e.target.value || undefined) as ConnectionInput['version'])}>
              <option value="">Auto (prefer 1.4.1.1)</option>
              <option value="1.4.1.1">1.4.1.1</option>
              <option value="1.3.1.1">1.3.1.1</option>
            </select>
          </label>
          <label>
            ETP URL (optional, for live push)
            <input value={form.etpUrl ?? ''} onChange={(e) => set('etpUrl', e.target.value || undefined)} placeholder="ws://host/api/etp" />
          </label>
          {form.etpUrl && (
            <label>
              ETP version
              <select value={form.etpVersion ?? ''} onChange={(e) => set('etpVersion', (e.target.value || undefined) as ConnectionInput['etpVersion'])}>
                <option value="">Auto (1.2 when the server has it, else 1.1)</option>
                <option value="1.2">1.2 (current)</option>
                <option value="1.1">1.1 (legacy)</option>
              </select>
            </label>
          )}
          {form.etpUrl && (
            <label>
              ETP sign-in
              <select value={form.etpAuth ?? 'basic'} onChange={(e) => set('etpAuth', e.target.value as ConnectionInput['etpAuth'])}>
                <option value="basic">Store username and password</option>
                <option value="bearer">Bearer token</option>
                <option value="oauth2">OAuth 2.0 client credentials</option>
              </select>
            </label>
          )}
          {form.etpUrl && form.etpAuth === 'bearer' && (
            <label>
              Access token
              <input type="password" required={!editing?.hasEtpSecret} value={form.etpSecret ?? ''} onChange={(e) => set('etpSecret', e.target.value)} autoComplete="off" placeholder={editing?.hasEtpSecret ? 'saved; type to change' : 'eyJhbGciOi…'} />
            </label>
          )}
          {form.etpUrl && form.etpAuth === 'oauth2' && (
            <>
              <label>
                Token endpoint URL
                <input type="url" required value={form.etpTokenUrl ?? ''} onChange={(e) => set('etpTokenUrl', e.target.value)} placeholder="https://login.example.com/oauth2/v2.0/token" />
              </label>
              <label>
                Client id
                <input required value={form.etpClientId ?? ''} onChange={(e) => set('etpClientId', e.target.value)} autoComplete="off" />
              </label>
              <label>
                Client secret
                <input type="password" value={form.etpSecret ?? ''} onChange={(e) => set('etpSecret', e.target.value)} autoComplete="new-password" />
              </label>
              <label>
                Scope (optional)
                <input value={form.etpScope ?? ''} onChange={(e) => set('etpScope', e.target.value)} placeholder="api://etp-store/.default" />
              </label>
            </>
          )}
          <label className="check">
            <input type="checkbox" checked={form.insecureTls ?? false} onChange={(e) => set('insecureTls', e.target.checked)} />
            Accept self-signed TLS certificate
          </label>
          <label className="check">
            <input type="checkbox" checked={form.limitsWithoutCurveList ?? false} onChange={(e) => set('limitsWithoutCurveList', e.target.checked)} />
            Leave the curve list out of log-limits queries (for stores that refuse it)
          </label>
          <button type="submit" disabled={busy}>
            {busy ? 'Saving…' : editing ? 'Save changes & connect' : 'Save & connect'}
          </button>
        </form>
      )}

      <ul className="connection-list">
        {connections.map((c) => (
          <li key={c.id} className={c.id === activeId ? 'active' : ''}>
            <button className="row" onClick={() => onConnect(c.id)} title={c.url}>
              <span className="name">
                {c.name}
                {c.etpUrl && (
                  <span className="pill etp" title={`Live push over ETP: ${c.etpUrl}${c.etpAuth === 'oauth2' ? ' (OAuth 2.0 client credentials)' : c.etpAuth === 'bearer' ? ' (Bearer token)' : ''}`}>
                    ETP
                  </span>
                )}
              </span>
              <span className="muted small">{c.url ? hostOf(c.url) : c.etpUrl ? `${hostOf(c.etpUrl)} (ETP only)` : ''}</span>
              {c.passwordUnreadable && (
                <span className="small pw-unreadable" title="Saved under another Windows account or with a different key file. Edit this store and type the password again.">
                  saved password unreadable
                </span>
              )}
              {c.etpSecretUnreadable && (
                <span className="small pw-unreadable" title="The ETP token or client secret was saved under another Windows account or with a different key file. Remove and re-add this store.">
                  saved ETP secret unreadable
                </span>
              )}
            </button>
            {c.id === activeId && (
              <button className="icon" title="Disconnect (the saved store stays in the list)" onClick={onDisconnect} aria-label={`Disconnect ${c.name}`}>
                ⏏
              </button>
            )}
            <button className="icon" title="Edit (address, user, password, ETP)" onClick={() => startEdit(c)} aria-label={`Edit ${c.name}`}>
              ✎
            </button>
            <button className="icon" title="Remove" onClick={() => remove(c.id)} aria-label={`Remove ${c.name}`}>
              ×
            </button>
          </li>
        ))}
        {connections.length === 0 && !adding && <li className="muted">No stores yet.</li>}
      </ul>
    </div>
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
