import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/** Ships docs/TUTORIAL.html with the screen as dist/tutorial.html, so Help → Full tutorial works offline. */
function tutorial(): Plugin {
  const src = resolve(__dirname, '..', '..', 'docs', 'TUTORIAL.html');
  return {
    name: 'openwitsml-tutorial',
    closeBundle() {
      if (existsSync(src)) copyFileSync(src, resolve(__dirname, 'dist', 'tutorial.html'));
    },
    configureServer(server) {
      server.middlewares.use('/tutorial.html', (_req, res) => {
        res.setHeader('content-type', 'text/html; charset=utf-8');
        res.end(existsSync(src) ? readFileSync(src) : 'docs/TUTORIAL.html not found');
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tutorial()],
  server: { port: 5173, strictPort: true },
});
