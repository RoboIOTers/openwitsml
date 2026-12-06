import { describeNetwork } from '@openwitsml/core/node';
import { buildApp } from './app.js';

const port = Number(process.env.OPENWITSML_PORT ?? 7391);
const host = process.env.OPENWITSML_HOST ?? '127.0.0.1';

const { app, state, secrets, jobs, wits, alerts, etp, dataDir, ui } = await buildApp();

const shutdown = async (signal: string) => {
  app.log.info(`${signal} received — stopping sync jobs`);
  // A pass stuck on a dead link must not keep the process alive for ever.
  setTimeout(() => {
    app.log.error('shutdown did not finish within 15 s; exiting');
    process.exit(1);
  }, 15_000).unref();
  await jobs.shutdown();
  await wits.shutdown();
  alerts.stop();
  await etp.shutdown();
  await app.close();
  state.close();
  process.exit(0);
};
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
// Started by the desktop shell: it holds our stdin open, so stdin closing means the shell quit (or
// crashed) and we stop cleanly instead of being killed mid-write.
if (process.env.OPENWITSML_EXIT_WITH_STDIN === '1') {
  process.stdin.resume();
  process.stdin.once('end', () => void shutdown('stdin closed'));
  process.stdin.once('close', () => void shutdown('stdin closed'));
}

try {
  await app.listen({ port, host });
  app.log.info({ dataDir, secretKey: secrets.protection, signIn: state.records('user').length ? 'required' : 'off (no users yet)', screen: ui ? `http://${host}:${port}/` : 'not built (pnpm build)', network: describeNetwork() }, `openwitsml daemon ready on http://${host}:${port}`);
  jobs.startEnabled();
  await wits.startEnabled();
  alerts.start();
} catch (e) {
  app.log.error(e);
  process.exit(1);
}
