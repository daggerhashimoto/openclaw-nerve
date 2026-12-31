/**
 * Nerve server entry point.
 *
 * Starts HTTP and optional HTTPS servers (for secure-context features like
 * microphone access), sets up WebSocket proxying to the OpenClaw gateway,
 * starts file watchers, and registers graceful shutdown handlers.
 * @module
 */

import fs from 'node:fs';
import path from 'node:path';
import type https from 'node:https';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import app from './app.js';
import { releaseWhisperContext } from './services/whisper-local.js';
import { config, validateConfig, printStartupBanner, probeGateway } from './lib/config.js';
import { setupWebSocketProxy, closeAllWebSockets } from './lib/ws-proxy.js';
import { drainAndCloseGatewayRpc } from './lib/gateway-rpc.js';
import { startFileWatcher, stopFileWatcher } from './lib/file-watcher.js';
import { httpsListenerEnabled, startHttpsListener } from './lib/https-listener.js';
import { getCallRequestStore } from './lib/call-requests.js';
import { checkNativePushAtBoot, getNativeDeviceStore } from './lib/native-push/index.js';
import { resetSharedSampler } from './lib/system-resources/shared-sampler.js';
import { closeAllSseConnections } from './routes/events.js';
import { cleanupKanbanPollers, resumeKanbanRuns, startKanbanLaunchRetries } from './routes/kanban.js';

// ── Startup banner + validation ──────────────────────────────────────

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgPath = path.resolve(__dirname, '..', 'package.json');
const pkgVersion: string = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')).version || '0.0.0';

printStartupBanner(pkgVersion);
validateConfig();

// ── Start file watchers ──────────────────────────────────────────────

startFileWatcher();

// Load call requests now so a request that was ringing across a restart is
// expired (or re-armed) without waiting for the first API call.
try {
  getCallRequestStore();
} catch (err) {
  console.warn('[calls] Could not load call requests:', (err as Error).message);
}

// With NERVE_NATIVE_PUSH set, report a broken Firebase setup now, not at the
// first agent call.
checkNativePushAtBoot();

// ── HTTP server ──────────────────────────────────────────────────────

const httpServer = serve(
  {
    fetch: app.fetch,
    port: config.port,
    hostname: config.host,
  },
  (info) => {
    console.log(`\x1b[33m[openclaw-ui]\x1b[0m http://${config.host}:${info.port}`);
  },
);

// Friendly error on port conflict
(httpServer as unknown as import('node:net').Server).on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\x1b[31m[openclaw-ui]\x1b[0m Port ${config.port} is already in use. Is another instance running?`);
    process.exit(1);
  }
  throw err;
});

// Set up WS proxy on HTTP server (for remote access without SSL)
setupWebSocketProxy(httpServer as unknown as import('node:http').Server);

// Non-blocking gateway health check
probeGateway();

// Pick up Kanban runs the previous server left going: their pollers lived in memory, so without
// this a task that was running at the restart stays in In Progress for good. Not awaited, and it
// never rejects.
void resumeKanbanRuns();
startKanbanLaunchRetries();

// ── HTTPS server (for secure context — microphone access, WSS proxy) ─

let sslServer: https.Server | undefined;

// See server/lib/https-listener.ts: certificates start HTTPS unless SSL_PORT is empty.
const certsPresent = fs.existsSync(config.certPath) && fs.existsSync(config.keyPath);
const sslEnabled = httpsListenerEnabled(process.env.SSL_PORT, certsPresent);

if (sslEnabled) {
  sslServer = startHttpsListener(
    {
      fetch: app.fetch,
      port: config.sslPort,
      hostname: config.host,
      cert: fs.readFileSync(config.certPath),
      key: fs.readFileSync(config.keyPath),
    },
    () => {
      console.log(`\x1b[33m[openclaw-ui]\x1b[0m https://${config.host}:${config.sslPort}`);
    },
  );

  sslServer.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\x1b[31m[openclaw-ui]\x1b[0m HTTPS port ${config.sslPort} is already in use. Is another instance running?`);
      process.exit(1);
    }
    throw err;
  });

  setupWebSocketProxy(sslServer);
} else if (certsPresent) {
  console.log('\x1b[33m[openclaw-ui]\x1b[0m HTTPS off: certs/ found but SSL_PORT is empty');
}

// ── Graceful shutdown ────────────────────────────────────────────────

let shuttingDown = false;

function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[openclaw-ui] ${signal} received, shutting down...`);

  stopFileWatcher();
  resetSharedSampler();
  closeAllSseConnections();
  closeAllWebSockets();
  void cleanupKanbanPollers().catch(() => {});
  try {
    getCallRequestStore().dispose();
  } catch {
    // Ignore if call request store was not initialized.
  }
  try {
    void getNativeDeviceStore().flush().catch(() => {});
  } catch {
    // Ignore if native device store was not initialized.
  }
  releaseWhisperContext().catch(() => {});

  httpServer.close(() => {
    console.log('[openclaw-ui] HTTP server closed');
  });

  if (sslServer) {
    sslServer.close(() => {
      console.log('[openclaw-ui] HTTPS server closed');
    });
  }

  // Drain in-flight gateway RPCs before closing the persistent gateway socket.
  void drainAndCloseGatewayRpc(4000);

  // Give connections 5s to drain, then force exit
  setTimeout(() => {
    console.log('[openclaw-ui] Force exit');
    process.exit(0);
  }, 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
