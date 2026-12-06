import { DARK_THEME, LIGHT_THEME, type Theme } from '@openwitsml/log-viewer';

/**
 * Light, dark, or whatever the operating system says. The choice lives in `data-theme` on <html>
 * (the stylesheet keys its colour tokens on it) and in localStorage for the next visit.
 *
 * Canvas renderers cannot read CSS variables cheaply, so they ask `canvasTheme()` and subscribe with
 * `onThemeChange`; one media-query listener serves every subscriber.
 */
export type ThemePreference = 'system' | 'light' | 'dark';

const KEY = 'openwitsml.theme';
const media = window.matchMedia('(prefers-color-scheme: dark)');
const listeners = new Set<() => void>();

function notify(): void {
  for (const l of listeners) l();
}

export function themePreference(): ThemePreference {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

/** Sets the attribute the stylesheet reads, remembers the choice and tells the canvases. */
export function applyThemePreference(p: ThemePreference): void {
  const root = document.documentElement;
  if (p === 'system') delete root.dataset.theme;
  else root.dataset.theme = p;
  try {
    if (p === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, p);
  } catch {
    // private window: the choice lasts for this page
  }
  notify();
}

export function isDark(): boolean {
  const t = document.documentElement.dataset.theme;
  return t ? t === 'dark' : media.matches;
}

export function canvasTheme(): Theme {
  return isDark() ? DARK_THEME : LIGHT_THEME;
}

/** Calls `cb` when the preference or the system scheme changes; returns the unsubscribe. */
export function onThemeChange(cb: () => void): () => void {
  if (listeners.size === 0) media.addEventListener('change', notify);
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0) media.removeEventListener('change', notify);
  };
}

export const THEME_CYCLE: ThemePreference[] = ['system', 'light', 'dark'];
export const THEME_LABEL: Record<ThemePreference, string> = { system: 'Auto', light: 'Light', dark: 'Dark' };

/** Row and control height: compact (rig laptops, the default) or comfortable. `data-density` on <html>. */
export type Density = 'compact' | 'comfortable';
const DENSITY_KEY = 'openwitsml.density';

export function densityPreference(): Density {
  try {
    return localStorage.getItem(DENSITY_KEY) === 'comfortable' ? 'comfortable' : 'compact';
  } catch {
    return 'compact';
  }
}

export function applyDensity(d: Density): void {
  document.documentElement.dataset.density = d;
  try {
    localStorage.setItem(DENSITY_KEY, d);
  } catch {
    // private window: the choice lasts for this page
  }
}
