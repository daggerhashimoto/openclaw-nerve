/**
 * CLI entry: `npm run hermes-sidecar` from a Nerve checkout (or `tsx src/index.ts` here).
 * Reads the environment (see README.md), starts the sidecar, and stops it cleanly on SIGTERM or
 * SIGINT, also while it is still starting. A second signal exits at once.
 */
import { ConfigError } from './config.js';
import { createLogger, redact } from './log.js';
import { isStartAborted, loadConfiguration, startSidecar, type RunningSidecar } from './server.js';

async function main(): Promise<void> {
  let config;
  let settings;
  try {
    // The core's settings and every group's, checked together: all problems in one report
    ({ config, settings } = loadConfiguration(process.env));
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`[hermes-sidecar] ${err.message}\n`);
      process.exit(2);
    }
    throw err;
  }
  const log = createLogger({ level: config.logLevel, secrets: [config.hermesApiKey, config.token] });

  process.on('unhandledRejection', (reason) => {
    log.error('unhandled rejection', { error: reason });
  });
  process.on('uncaughtException', (err) => {
    log.error('uncaught exception; exiting', { error: err });
    process.exit(1);
  });

  // Signals are taken from the start: one that arrives while the sidecar starts stops the start
  // (it closes what it opened); after start it closes the sidecar. A second signal exits at once.
  const controller = new AbortController();
  let sidecar: RunningSidecar | null = null;
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) {
      log.warn(`${signal} again; exiting now`);
      process.exit(1);
    }
    stopping = true;
    log.info(`${signal}: shutting down`);
    if (!sidecar) {
      controller.abort();
      return;
    }
    sidecar.close().then(
      () => process.exit(0),
      (err) => {
        log.error('shutdown failed', { error: err });
        process.exit(1);
      },
    );
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));

  try {
    sidecar = await startSidecar({ config, log, settings, signal: controller.signal });
  } catch (err) {
    // Only the start's own stop is a clean exit: a failure after the signal is still a failure
    if (controller.signal.aborted && isStartAborted(err)) {
      log.info('stopped while starting');
      process.exit(0);
    }
    throw err;
  }
  log.info(`listening on ${sidecar.url}`, {
    hermes: config.hermesUrl.origin,
    agentId: config.agentId,
    stateDir: config.stateDir,
  });
}

main().catch((err) => {
  const secrets = [process.env.HERMES_API_KEY ?? '', process.env.HERMES_SIDECAR_TOKEN ?? ''];
  const message = redact(err instanceof Error ? err.message : String(err), secrets);
  process.stderr.write(`[hermes-sidecar] failed to start: ${String(message)}\n`);
  process.exit(1);
});
