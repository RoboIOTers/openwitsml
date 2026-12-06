import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { applyDensity, applyThemePreference, densityPreference, themePreference } from './theme';
import './tokens.css';
import './styles.css';

applyThemePreference(themePreference());
applyDensity(densityPreference());

createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
