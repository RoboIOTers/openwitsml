import { lazy, Suspense } from 'react';
import type { AuthStatus } from '../api';
import { THEME_LABEL, type Density, type ThemePreference } from '../theme';
import { Icon } from './Icon';

const UsersPanel = lazy(() => import('./UsersPanel').then((m) => ({ default: m.UsersPanel })));

/** Settings: how the screen looks, who can sign in, and where to read about the program. */
export function SettingsPanel({
  auth,
  theme,
  density,
  onTheme,
  onDensity,
  onAuthChanged,
  onError,
  onHelp,
}: {
  auth: AuthStatus | null;
  theme: ThemePreference;
  density: Density;
  onTheme: (t: ThemePreference) => void;
  onDensity: (d: Density) => void;
  onAuthChanged: () => void;
  onError: (e: unknown) => void;
  onHelp: () => void;
}) {
  return (
    <div className="page settings">
      <p className="lede">Appearance is kept in this browser or window; users apply to everyone who opens this service.</p>

      <section className="card">
        <h2>Appearance</h2>
        <div className="setting-row">
          <div>
            <div className="setting-name">Colour scheme</div>
            <div className="setting-help">Auto follows Windows. Dark suits a dim doghouse or control room.</div>
          </div>
          <div className="segmented" role="radiogroup" aria-label="Colour scheme">
            {(['system', 'light', 'dark'] as ThemePreference[]).map((t) => (
              <button key={t} role="radio" aria-checked={theme === t} className={theme === t ? 'on' : ''} onClick={() => onTheme(t)}>
                <Icon name={t === 'dark' ? 'moon' : t === 'light' ? 'sun' : 'auto'} size={15} />
                {THEME_LABEL[t]}
              </button>
            ))}
          </div>
        </div>
        <div className="setting-row">
          <div>
            <div className="setting-name">Density</div>
            <div className="setting-help">Compact fits more rows on a laptop screen; comfortable is easier on a touch screen.</div>
          </div>
          <div className="segmented" role="radiogroup" aria-label="Density">
            {(['compact', 'comfortable'] as Density[]).map((d) => (
              <button key={d} role="radio" aria-checked={density === d} className={density === d ? 'on' : ''} onClick={() => onDensity(d)}>
                {d === 'compact' ? 'Compact' : 'Comfortable'}
              </button>
            ))}
          </div>
        </div>
      </section>

      <section className="card">
        <h2>{auth?.user && auth.user.role !== 'admin' ? 'Your account' : 'Users and sign-in'}</h2>
        <Suspense fallback={<div className="empty">Loading…</div>}>{auth ? <UsersPanel status={auth} onChanged={onAuthChanged} onError={onError} /> : null}</Suspense>
      </section>

      <section className="card">
        <h2>About</h2>
        <p>
          Version, licence, terms of use and the full guide are under Help.{' '}
          <button className="link" onClick={onHelp}>
            Open Help
          </button>
        </p>
        <p className="muted small">
          Keyboard: <kbd>Ctrl</kbd> <kbd>K</kbd> command palette · <kbd>Ctrl</kbd> <kbd>1</kbd>–<kbd>6</kbd> sections · <kbd>Ctrl</kbd> <kbd>B</kbd> show or hide the
          side panel · <kbd>/</kbd> filter the tree
        </p>
      </section>
    </div>
  );
}
