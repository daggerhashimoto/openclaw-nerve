/**
 * Hono app definition + middleware stack.
 *
 * Assembles all middleware (CORS, security headers, body limits, compression,
 * cache-control) and mounts every API route under `/api/`. Also serves the
 * Vite-built SPA from `dist/` with a catch-all fallback to `index.html`.
 * @module
 */

import { Hono } from 'hono';
import { logger } from 'hono/logger';
import { cors } from 'hono/cors';
import { compress } from 'hono/compress';
import { bodyLimit } from 'hono/body-limit';
import { serveStatic } from '@hono/node-server/serve-static';

import { cacheHeaders } from './middleware/cache-headers.js';
import { errorHandler } from './middleware/error-handler.js';
import { securityHeaders } from './middleware/security-headers.js';
import { authMiddleware } from './middleware/auth.js';
import { config } from './lib/config.js';
import { resolveCorsOrigin } from './lib/origin-utils.js';

import healthRoutes from './routes/health.js';
import authRoutes from './routes/auth.js';
import canvasRoutes from './routes/canvas.js';
import ttsRoutes from './routes/tts.js';
import transcribeRoutes from './routes/transcribe.js';
import tokensRoutes from './routes/tokens.js';
import memoriesRoutes from './routes/memories.js';
import eventsRoutes from './routes/events.js';
import serverInfoRoutes from './routes/server-info.js';
import systemResourcesRoutes from './routes/system-resources.js';
import codexLimitsRoutes from './routes/codex-limits.js';
import claudeCodeLimitsRoutes from './routes/claude-code-limits.js';
import versionRoutes from './routes/version.js';
import channelsRoutes from './routes/channels.js';
import versionCheckRoutes from './routes/version-check.js';
import gatewayRoutes from './routes/gateway.js';
import modelSettingsRoutes from './routes/model-settings.js';
import connectDefaultsRoutes from './routes/connect-defaults.js';
import workspaceRoutes from './routes/workspace.js';
import cronsRoutes from './routes/crons.js';
import sessionsRoutes from './routes/sessions.js';
import chatMediaRoutes from './routes/chat-media.js';
import agentAvatarRoutes from './routes/agent-avatar.js';
import chatAttachmentRoutes from './routes/chat-attachment.js';
import apiKeysRoutes from './routes/api-keys.js';
import skillsRoutes from './routes/skills.js';
import filesRoutes from './routes/files.js';
import voicePhrasesRoutes from './routes/voice-phrases.js';
import fileBrowserRoutes from './routes/file-browser.js';
import uploadConfigRoutes from './routes/upload-config.js';
import uploadReferenceRoutes from './routes/upload-reference.js';
import kanbanRoutes from './routes/kanban.js';
import workboardRoutes from './routes/workboard.js';
import beadsRoutes from './routes/beads.js';
import attentionRoutes from './routes/attention.js';
import pushRoutes from './routes/push.js';
import voiceCallRoutes from './routes/voice-call.js';
import callsRoutes from './routes/calls.js';
import nativeRoutes from './routes/native.js';
import scratchpadRoutes from './routes/scratchpad.js';
import notesRoutes from './routes/notes.js';
// activity routes removed — tab dropped from workspace panel

const app = new Hono();

// ── Middleware ────────────────────────────────────────────────────────

app.onError(errorHandler);
app.use('*', logger());
app.use(
  '*',
  cors({
    origin: resolveCorsOrigin,
    credentials: true,
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'X-Nerve-Run-Since'],
  }),
);
app.use('*', securityHeaders);
app.use(
  '/api/*',
  bodyLimit({
    maxSize: config.limits.maxBodyBytes,
    onError: (c) => c.text('Request body too large', 413),
  }),
);
// Authentication — after bodyLimit (reject oversized before auth), before compress/routes
app.use('*', authMiddleware);
// Apply compression to all routes except SSE (compression buffers chunks and breaks streaming)
app.use('*', async (c, next) => {
  if (c.req.path === '/api/events' || c.req.path === '/api/files/raw' || c.req.path === '/api/chat-attachment') return next();
  return compress()(c, next);
});
app.use('*', cacheHeaders);

// ── API routes ───────────────────────────────────────────────────────

const routes = [
  healthRoutes, authRoutes, canvasRoutes, ttsRoutes, transcribeRoutes,
  tokensRoutes, memoriesRoutes, eventsRoutes, serverInfoRoutes, systemResourcesRoutes,
  codexLimitsRoutes, claudeCodeLimitsRoutes, versionRoutes, versionCheckRoutes,
  gatewayRoutes, modelSettingsRoutes, connectDefaultsRoutes,
  workspaceRoutes, cronsRoutes, sessionsRoutes, chatMediaRoutes, agentAvatarRoutes, chatAttachmentRoutes, skillsRoutes, filesRoutes, apiKeysRoutes,
  voicePhrasesRoutes, fileBrowserRoutes, uploadConfigRoutes, uploadReferenceRoutes, channelsRoutes, kanbanRoutes, workboardRoutes, beadsRoutes,
  attentionRoutes,
  pushRoutes,
  voiceCallRoutes, callsRoutes,
  nativeRoutes,
  scratchpadRoutes,
  notesRoutes,
];
for (const route of routes) app.route('/', route);

// ── Static files + SPA fallback ──────────────────────────────────────

app.use('/assets/*', serveStatic({ root: './dist/' }));
// Serve static files but skip API routes
app.use('*', async (c, next) => {
  if (c.req.path.startsWith('/api/')) return next();
  return serveStatic({ root: './dist/' })(c, next);
});
// SPA fallback — serve index.html only for extensionless app routes.
// If a hashed asset or other static file is missing, return 404 instead of
// silently serving index.html. That avoids stale post-upgrade bundles loading
// HTML as JavaScript after a deploy/release switch.
app.get('*', async (c, next) => {
  if (c.req.path.startsWith('/api/')) return next();

  // Match a real file extension at the end of the path (e.g., `.js`, `.css`, `.map`)
  // rather than any dot anywhere in the path. The previous `.includes('.')`
  // would 404 paths like `/.well-known/acme-challenge/<token>` or any future
  // app route with a dot in a directory segment.
  const looksLikeStaticFile = c.req.path.startsWith('/assets/') || /\.[a-zA-Z0-9]+$/.test(c.req.path);
  if (looksLikeStaticFile) {
    return c.notFound();
  }

  return serveStatic({ root: './dist/', path: 'index.html' })(c, next);
});

export default app;
