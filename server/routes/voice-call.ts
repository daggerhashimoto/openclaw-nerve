/**
 * Voice call API routes — proxy OpenClaw browser realtime Talk.
 *
 * POST /api/voice-call/catalog    — talk.catalog (provider readiness for a call)
 * POST /api/voice-call/create     — talk.client.create (client-owned WebRTC session)
 * POST /api/voice-call/offer      — exchange the browser SDP offer for the provider answer
 * POST /api/voice-call/tool-call  — talk.client.toolCall (agent consult)
 * POST /api/voice-call/wait       — agent.wait (wait for a consult run to finish)
 * POST /api/voice-call/steer      — talk.client.steer (spoken status / steer / cancel)
 * POST /api/voice-call/transcript — talk.client.transcript (final speech into the agent session)
 * POST /api/voice-call/close      — talk.client.close (always called when a call ends)
 *
 * The Gateway creates the provider session. Its response carries a short-lived
 * provider client secret and the provider's SDP offer URL; both stay in this
 * server's memory. The browser only receives an opaque one-use call token and
 * posts its SDP offer here, so provider credentials never reach the page.
 *
 * The routes sit behind the normal /api auth middleware (see app.ts).
 * @module
 */

import { Hono } from 'hono';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { config } from '../lib/config.js';
import { gatewayRpcCall } from '../lib/gateway-rpc.js';
import { gatewayUnsupportedBody, unsupportedRequirement } from '../lib/gateway-support.js';
import { rateLimitGeneral } from '../middleware/rate-limit.js';

const app = new Hono();

const CATALOG_TIMEOUT_MS = 15_000;
const CREATE_TIMEOUT_MS = 30_000;
const MUTATION_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 10_000;
const OFFER_TIMEOUT_MS = 30_000;
const WAIT_DEFAULT_MS = 120_000;
const WAIT_MAX_MS = 120_000;
const MAX_SDP_BYTES = 256 * 1024;
const MAX_ANSWER_BYTES = 512 * 1024;
const MAX_PENDING_CALLS = 64;
/** Browser provider offer tokens are single-use and short lived. */
const OFFER_TOKEN_TTL_MS = 60_000;
const OPENAI_REALTIME_CALLS_URL = 'https://api.openai.com/v1/realtime/calls';

/**
 * Agent-scoped session keys only. The call, its transcripts and the agent work
 * must land in an agent session, so a bare `main` or a gateway-routed key is
 * rejected instead of silently picking the default agent.
 */
const agentSessionKeySchema = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => /^agent:[^:\s]{1,64}:\S{1,200}$/.test(value), {
    message: 'sessionKey must be an agent-scoped key, for example agent:linus:main',
  });

const voiceSessionIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, 'Invalid voice session id');

const catalogSchema = z.object({
  sessionKey: agentSessionKeySchema,
  provider: z.string().max(80).optional(),
  model: z.string().max(160).optional(),
});

const createSchema = z.object({
  sessionKey: agentSessionKeySchema,
  provider: z.string().max(80).optional(),
  model: z.string().max(160).optional(),
  voice: z.string().max(80).optional(),
  vadThreshold: z.number().min(0).max(1).optional(),
  silenceDurationMs: z.number().int().min(1).optional(),
  prefixPaddingMs: z.number().int().min(0).optional(),
  reasoningEffort: z.string().max(40).optional(),
});

const offerSchema = z.object({
  callToken: z.string().min(16).max(128),
  sdp: z.string().min(1).max(MAX_SDP_BYTES),
});

const toolCallSchema = z.object({
  sessionKey: agentSessionKeySchema,
  voiceSessionId: voiceSessionIdSchema.optional(),
  callId: z.string().min(1).max(256),
  name: z.string().min(1).max(80),
  args: z.unknown().optional(),
});

const waitSchema = z.object({
  runId: z.string().min(1).max(256),
  timeoutMs: z.number().int().min(0).max(WAIT_MAX_MS).optional(),
});

const steerSchema = z.object({
  sessionKey: agentSessionKeySchema,
  text: z.string().min(1).max(8000),
  mode: z.enum(['status', 'steer', 'cancel', 'followup']).optional(),
});

const transcriptSchema = z.object({
  sessionKey: agentSessionKeySchema,
  voiceSessionId: voiceSessionIdSchema,
  entryId: voiceSessionIdSchema,
  role: z.enum(['user', 'assistant']),
  text: z.string().min(1).max(20_000),
  timestamp: z.number().optional(),
});

const closeSchema = z.object({
  sessionKey: agentSessionKeySchema,
  voiceSessionId: voiceSessionIdSchema,
  callToken: z.string().min(16).max(128).optional(),
});

// ── Pending provider offers ──────────────────────────────────────────

interface PendingOffer {
  clientSecret: string;
  offerUrl: string;
  offerHeaders?: Record<string, string>;
  sessionKey: string;
  voiceSessionId: string;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

const pendingOffers = new Map<string, PendingOffer>();

/** Test hook: forget all pending provider offers. */
export function resetPendingVoiceOffers(): void {
  for (const pending of pendingOffers.values()) clearTimeout(pending.timer);
  pendingOffers.clear();
}

function rememberOffer(input: Omit<PendingOffer, 'timer' | 'expiresAt'>): string {
  const token = randomBytes(24).toString('base64url');
  const ttl = OFFER_TOKEN_TTL_MS;
  if (pendingOffers.size >= MAX_PENDING_CALLS) {
    const oldest = pendingOffers.keys().next().value;
    if (oldest) {
      const stale = pendingOffers.get(oldest);
      if (stale) clearTimeout(stale.timer);
      pendingOffers.delete(oldest);
    }
  }
  const timer = setTimeout(() => pendingOffers.delete(token), ttl);
  timer.unref?.();
  pendingOffers.set(token, {
    ...input,
    expiresAt: Date.now() + ttl,
    timer,
  });
  return token;
}

function takeOffer(token: string): PendingOffer | null {
  const pending = pendingOffers.get(token);
  if (!pending) return null;
  // Single use: consume even when the provider exchange later fails.
  pendingOffers.delete(token);
  clearTimeout(pending.timer);
  if (pending.expiresAt <= Date.now()) return null;
  return pending;
}

// ── Sanitisation ─────────────────────────────────────────────────────

const SECRET_KEY_RE = /^(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret|password|authorization)$/i;

/** Recursively drop provider credential fields from a Gateway response. */
export function stripSecretFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecretFields);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_RE.test(key)) continue;
    out[key] = stripSecretFields(entry);
  }
  return out;
}

interface GatewayCreateResult {
  provider?: unknown;
  transport?: unknown;
  voiceSessionId?: unknown;
  clientSecret?: unknown;
  offerUrl?: unknown;
  offerHeaders?: unknown;
  model?: unknown;
  voice?: unknown;
  expiresAt?: unknown;
  clientControl?: unknown;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'string' && entry.trim()) out[key] = entry;
  }
  return Object.keys(out).length ? out : undefined;
}

// ── Errors ───────────────────────────────────────────────────────────

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Keep a provider key that slips into an error string out of the browser. */
export function redactCredentialText(text: string): string {
  return text
    .replace(/\b(?:sk|ek|rk)-[A-Za-z0-9_-]{6,}\b/g, '[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, 'Bearer [redacted]');
}

type VoiceErrorCode =
  | 'gateway_unavailable'
  | 'gateway_limit'
  | 'provider_not_ready'
  | 'connection_failed'
  | 'gateway_error';

/** Map Gateway text onto a small client-facing code without hiding its message. */
export function classifyVoiceGatewayError(message: string): VoiceErrorCode {
  if (/gateway rpc timeout|gateway connection|connection not ready|econnrefused|fetch failed|socket hang up/i.test(message)) {
    return 'gateway_unavailable';
  }
  if (/too many|concurren|session limit|limit reached|maximum.*sessions|capacity/i.test(message)) {
    return 'gateway_limit';
  }
  if (/not configured|no realtime|credential|authentication|api key|provider is unavailable|provider.*not ready|realtime.*unavailable|broker is unavailable/i.test(message)) {
    return 'provider_not_ready';
  }
  if (/realtime provider closed|realtime connection|connection closed|failed to connect|sdp/i.test(message)) {
    return 'connection_failed';
  }
  return 'gateway_error';
}

function failGateway(
  c: { json: (body: unknown, status: number) => Response },
  error: unknown,
  fallback: string,
) {
  // A gateway that lists its methods without the talk method this needs has no voice calls.
  const missing = unsupportedRequirement(error);
  if (missing) return c.json(gatewayUnsupportedBody(missing), 501);
  const message = redactCredentialText(errorMessage(error) || fallback);
  const code = classifyVoiceGatewayError(message);
  const status = code === 'gateway_unavailable' ? 504 : 502;
  return c.json({ error: message, code }, status);
}

function badRequest(c: { json: (body: unknown, status: number) => Response }, message: string) {
  return c.json({ error: message, code: 'invalid_request' }, 400);
}

// ── Offer URL guard ──────────────────────────────────────────────────

/**
 * Provider answers are fetched by this server, so never let a Gateway response
 * point it at an arbitrary host. Only the Gateway origin and OpenAI's realtime
 * endpoint are accepted.
 */
export function resolveOfferUrl(offerUrl: string): URL {
  // GATEWAY_URL may use the ws:/wss: form; resolve relative offers against its http(s) twin.
  const base = new URL(config.gatewayUrl.replace(/^ws(s?):/, 'http$1:'));
  const resolved = new URL(offerUrl || OPENAI_REALTIME_CALLS_URL, base);
  if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') {
    throw new Error('Voice provider returned an unsupported offer URL');
  }
  const sameGateway = resolved.origin === base.origin;
  const openAiEndpoint = resolved.hostname.toLowerCase() === 'api.openai.com';
  if (!sameGateway && !openAiEndpoint) {
    throw new Error('Voice provider returned an untrusted offer URL');
  }
  return resolved;
}

async function readLimitedText(response: Response, limit: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    throw new Error('Voice provider answer exceeded the size limit');
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > limit) {
    throw new Error('Voice provider answer exceeded the size limit');
  }
  return text;
}

// ── Routes ───────────────────────────────────────────────────────────

app.post('/api/voice-call/catalog', rateLimitGeneral, async (c) => {
  const parsed = catalogSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return badRequest(c, parsed.error.issues[0]?.message || 'Invalid request');

  try {
    const result = await gatewayRpcCall('talk.catalog', {
      sessionKey: parsed.data.sessionKey,
      ...(parsed.data.provider ? { provider: parsed.data.provider } : {}),
      ...(parsed.data.model ? { model: parsed.data.model } : {}),
    }, CATALOG_TIMEOUT_MS);
    return c.json(stripSecretFields(result));
  } catch (error) {
    return failGateway(c, error, 'Could not read the Gateway voice catalog');
  }
});

app.post('/api/voice-call/create', rateLimitGeneral, async (c) => {
  const parsed = createSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return badRequest(c, parsed.error.issues[0]?.message || 'Invalid request');

  const { sessionKey, provider, model, voice, vadThreshold, silenceDurationMs, prefixPaddingMs, reasoningEffort } = parsed.data;

  try {
    const result = await gatewayRpcCall('talk.client.create', {
      sessionKey,
      mode: 'realtime',
      brain: 'agent-consult',
      transport: 'webrtc',
      provider: provider || 'openai',
      capabilities: ['voice-transcript', 'voice-selection'],
      ...(model ? { model } : {}),
      ...(voice ? { voice } : {}),
      ...(vadThreshold !== undefined ? { vadThreshold } : {}),
      ...(silenceDurationMs !== undefined ? { silenceDurationMs } : {}),
      ...(prefixPaddingMs !== undefined ? { prefixPaddingMs } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    }, CREATE_TIMEOUT_MS) as GatewayCreateResult;

    const transport = stringValue(result.transport);
    const voiceSessionId = stringValue(result.voiceSessionId);
    const clientSecret = stringValue(result.clientSecret);
    if (transport !== 'webrtc' || !voiceSessionId || !clientSecret) {
      return c.json({
        error: `The Gateway started an unsupported voice transport${transport ? ` (${transport})` : ''}. Browser calls need WebRTC.`,
        code: 'provider_not_ready',
      }, 502);
    }

    const offerUrl = stringValue(result.offerUrl) || OPENAI_REALTIME_CALLS_URL;
    const offerHeaders = stringRecord(result.offerHeaders);
    const callToken = rememberOffer({
      clientSecret,
      offerUrl,
      ...(offerHeaders ? { offerHeaders } : {}),
      sessionKey,
      voiceSessionId,
    });

    return c.json({
      provider: stringValue(result.provider) || 'openai',
      transport,
      voiceSessionId,
      callToken,
      ...(stringValue(result.model) ? { model: stringValue(result.model) } : {}),
      ...(stringValue(result.voice) ? { voice: stringValue(result.voice) } : {}),
      ...(numberValue(result.expiresAt) ? { expiresAt: numberValue(result.expiresAt) } : {}),
    });
  } catch (error) {
    return failGateway(c, error, 'Could not start the voice call');
  }
});

app.post('/api/voice-call/offer', rateLimitGeneral, async (c) => {
  const parsed = offerSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return badRequest(c, parsed.error.issues[0]?.message || 'Invalid request');

  const pending = takeOffer(parsed.data.callToken);
  if (!pending) {
    return c.json({ error: 'This call offer expired. Start the call again.', code: 'offer_expired' }, 410);
  }

  let url: URL;
  try {
    url = resolveOfferUrl(pending.offerUrl);
  } catch (error) {
    return c.json({ error: errorMessage(error), code: 'connection_failed' }, 502);
  }

  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(pending.offerHeaders ?? {})) {
    const lower = key.toLowerCase();
    // Never let a provider-supplied header override the bearer or the SDP type.
    if (lower === 'authorization' || lower === 'host' || lower === 'content-type') continue;
    headers[key] = value;
  }
  headers.Authorization = `Bearer ${pending.clientSecret}`;
  headers['Content-Type'] = 'application/sdp';

  try {
    const response = await fetch(url, {
      method: 'POST',
      body: parsed.data.sdp,
      headers,
      signal: AbortSignal.timeout(OFFER_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return c.json({
        error: `The voice provider rejected the connection (${response.status}).`,
        code: 'connection_failed',
      }, 502);
    }
    const sdp = await readLimitedText(response, MAX_ANSWER_BYTES);
    if (!sdp.includes('v=0')) {
      return c.json({ error: 'The voice provider returned an invalid SDP answer.', code: 'connection_failed' }, 502);
    }
    return c.json({ sdp });
  } catch (error) {
    return c.json({ error: `Could not reach the voice provider: ${errorMessage(error)}`, code: 'connection_failed' }, 502);
  }
});

app.post('/api/voice-call/tool-call', rateLimitGeneral, async (c) => {
  const parsed = toolCallSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return badRequest(c, parsed.error.issues[0]?.message || 'Invalid request');

  const { sessionKey, voiceSessionId, callId, name, args } = parsed.data;
  try {
    const result = await gatewayRpcCall('talk.client.toolCall', {
      sessionKey,
      ...(voiceSessionId ? { voiceSessionId } : {}),
      callId,
      name,
      args: args ?? {},
    }, MUTATION_TIMEOUT_MS);
    return c.json(result);
  } catch (error) {
    return failGateway(c, error, 'The agent consult could not start');
  }
});

app.post('/api/voice-call/wait', rateLimitGeneral, async (c) => {
  const parsed = waitSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return badRequest(c, parsed.error.issues[0]?.message || 'Invalid request');

  const timeoutMs = parsed.data.timeoutMs ?? WAIT_DEFAULT_MS;
  try {
    const result = await gatewayRpcCall('agent.wait', {
      runId: parsed.data.runId,
      timeoutMs,
    }, timeoutMs + 10_000) as Record<string, unknown>;

    const terminalReply = result?.terminalReply && typeof result.terminalReply === 'object'
      ? result.terminalReply as Record<string, unknown>
      : undefined;
    const replyText = stringValue(terminalReply?.text);

    return c.json({
      status: stringValue(result?.status),
      ...(stringValue(result?.error) ? { error: stringValue(result?.error) } : {}),
      ...(terminalReply
        ? {
          terminalReply: {
            ...(stringValue(terminalReply.disposition) ? { disposition: stringValue(terminalReply.disposition) } : {}),
            ...(replyText ? { text: replyText } : {}),
          },
        }
        : {}),
    });
  } catch (error) {
    return failGateway(c, error, 'Could not wait for the agent run');
  }
});

app.post('/api/voice-call/steer', rateLimitGeneral, async (c) => {
  const parsed = steerSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return badRequest(c, parsed.error.issues[0]?.message || 'Invalid request');

  try {
    const result = await gatewayRpcCall('talk.client.steer', {
      sessionKey: parsed.data.sessionKey,
      text: parsed.data.text,
      ...(parsed.data.mode ? { mode: parsed.data.mode } : {}),
    }, MUTATION_TIMEOUT_MS);
    return c.json(result);
  } catch (error) {
    return failGateway(c, error, 'The agent could not be steered');
  }
});

app.post('/api/voice-call/transcript', rateLimitGeneral, async (c) => {
  const parsed = transcriptSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return badRequest(c, parsed.error.issues[0]?.message || 'Invalid request');

  try {
    const result = await gatewayRpcCall('talk.client.transcript', {
      sessionKey: parsed.data.sessionKey,
      voiceSessionId: parsed.data.voiceSessionId,
      entryId: parsed.data.entryId,
      role: parsed.data.role,
      text: parsed.data.text,
      timestamp: parsed.data.timestamp ?? Date.now(),
    }, CLOSE_TIMEOUT_MS);
    return c.json(result);
  } catch (error) {
    return failGateway(c, error, 'The voice transcript could not be saved');
  }
});

app.post('/api/voice-call/close', rateLimitGeneral, async (c) => {
  const parsed = closeSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return badRequest(c, parsed.error.issues[0]?.message || 'Invalid request');

  if (parsed.data.callToken) {
    const pending = pendingOffers.get(parsed.data.callToken);
    if (pending) {
      clearTimeout(pending.timer);
      pendingOffers.delete(parsed.data.callToken);
    }
  }

  try {
    const result = await gatewayRpcCall('talk.client.close', {
      sessionKey: parsed.data.sessionKey,
      voiceSessionId: parsed.data.voiceSessionId,
    }, CLOSE_TIMEOUT_MS);
    return c.json(result);
  } catch (error) {
    return failGateway(c, error, 'The voice call could not be closed');
  }
});

export default app;
