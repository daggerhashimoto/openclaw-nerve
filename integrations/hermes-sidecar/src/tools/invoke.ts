/**
 * `POST /tools/invoke`: the HTTP tool API Nerve's server calls (server/lib/gateway-client.ts
 * invokeGatewayTool: `{tool, args, sessionKey: 'main'}` with `Authorization: Bearer GATEWAY_TOKEN`,
 * answer `{ok, result}` or `{ok: false, error: {type, message}}`). It answers as OpenClaw
 * 2026.12.2's endpoint does (docs gateway/tools-invoke-http-api.md):
 *
 * | Status | When |
 * |---|---|
 * | 200 | `{ok: true, result}`; a tool's own refusal can be in `result` (`{status: 'error', error}`) |
 * | 400 | a body that cannot be read or is not a JSON object, no tool name, bad `args`, `sessionKey` or `agentId` (`invalid_request`); arguments the tool cannot use (`tool_error`) |
 * | 401 | no sidecar token, or the wrong one (compared in constant time) |
 * | 403 | the method behind the tool refused the call (`tool_call_blocked`) |
 * | 404 | a tool the sidecar does not have (`not_found`): Nerve takes it as "not available on this gateway" |
 * | 405 | not POST |
 * | 413 | a body over 256 KiB |
 * | 500 | the tool failed unexpectedly (`tool_error`, "tool execution failed"; the cause is logged, not sent) |
 * | 503 | Hermes did not answer, or too many tool calls are in flight (`unavailable`) |
 *
 * The tools (HS-08) are the ones Nerve's server uses: `sessions_history` (a run's result, Kanban),
 * `subagents` (run tracking, Kanban), `sessions_list` and `session_status` (a session's model and
 * effort, server/routes/gateway.ts). Each stands for gateway methods and calls them with
 * `ctx.invoke`, so it gets their checks; the sidecar token is the operator's, with every scope, as
 * a shared-secret bearer is on OpenClaw. `memory_store` comes from the workspace files group
 * (src/workspace/memoryStoreTool.ts): Hermes has no memory write API (`memory_write_api: False`,
 * gateway/platforms/api_server.py:55), so it adds to Hermes' MEMORY.md on disk, and answers 503
 * unless HERMES_SIDECAR_HERMES_HOME names a home the sidecar can read.
 *
 * The call runs as the session the body's `sessionKey` names: `main` (what Nerve sends), empty or
 * absent is the agent's main conversation; another key must be one of this agent's.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { HermesError } from '../hermes/http.js';
import type { SidecarContext } from '../methods/context.js';
import { tokenMatches } from '../protocol/handshake.js';
import { ErrorCodes, MethodError } from '../protocol/frames.js';
import { defineSettings } from '../settings.js';
import { shown, ToolInputError, type ToolArgs } from './results.js';
import { sessionStatus } from './sessionStatus.js';
import { sessionsHistory } from './sessionsHistory.js';
import { sessionsList } from './sessionsList.js';
import { subagents } from './subagents.js';
import { WORKSPACE_TOOL_HANDLERS } from '../workspace/memoryStoreTool.js';

/** What a tool knows of the call besides its arguments. */
export interface ToolCall {
  /** The session the call runs as (the body's `sessionKey`; the main conversation by default). */
  sessionKey: string;
}

export type ToolHandler = (args: ToolArgs, ctx: SidecarContext, call: ToolCall) => Promise<unknown>;

export const TOOL_HANDLERS: Readonly<Record<string, ToolHandler>> = {
  sessions_history: sessionsHistory,
  subagents,
  sessions_list: sessionsList,
  session_status: sessionStatus,
  ...WORKSPACE_TOOL_HANDLERS,
};

/** Tools whose arguments take the body's `action` (OpenClaw merges it into `args.action` for them). */
const TAKES_ACTION: ReadonlySet<string> = new Set(['subagents']);

/** The tools facade's own environment settings (settings.ts); read with `ctx.settings.get(toolSettings)`. */
export const toolSettings = defineSettings('tools', (read) => ({
  /** Tool calls answered at once; more get 503 until one ends. Each can make several Hermes requests. */
  maxInFlight: read.integer('HERMES_SIDECAR_TOOLS_MAX_IN_FLIGHT', { default: 8, min: 1, max: 64 }),
}));

const MAX_BODY_BYTES = 256 * 1024;
const MAX_TOOL_NAME = 128;

function reply(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  // The caller may have gone while the tool ran
  if (res.writableEnded || res.destroyed) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store', ...headers });
  res.end(text);
}

function failure(res: ServerResponse, status: number, type: string, message: string, headers?: Record<string, string>): void {
  reply(res, status, { ok: false, error: { type, message } }, headers);
}

function bearer(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  return header.slice(7).trim();
}

/**
 * The body as text, or why it is refused: `too_large` over the cap (read to its end, and dropped);
 * `broken` when it could not be read or the caller went away mid-body, so the read settles rather
 * than waiting.
 */
type BodyRead = { text: string } | { refused: 'too_large' | 'broken' };

function readBody(req: IncomingMessage): Promise<BodyRead> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    let ended = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        over = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      ended = true;
      resolve(over ? { refused: 'too_large' } : { text: Buffer.concat(chunks).toString('utf8') });
    });
    req.on('error', () => resolve({ refused: 'broken' }));
    req.on('close', () => {
      if (!ended) resolve({ refused: 'broken' });
    });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export interface ToolFailure {
  status: number;
  type: string;
  message: string;
}

/**
 * The answer for an error a tool threw. Input errors and the method errors of the gateway methods
 * behind a tool carry messages written for the caller (scrubbed again here); a Hermes error is
 * mapped as the WebSocket maps it (server.ts hermesErrorShape). Anything else is a fault of the
 * sidecar: its text is not sent.
 */
export function toolFailure(err: unknown, scrub: (text: string) => string): ToolFailure | null {
  if (err instanceof ToolInputError) return { status: 400, type: 'tool_error', message: scrub(err.message) };
  if (err instanceof MethodError) {
    switch (err.code) {
      case ErrorCodes.INVALID_REQUEST:
      case ErrorCodes.NOT_FOUND:
        return { status: 400, type: 'tool_error', message: scrub(err.message) };
      case ErrorCodes.UNAUTHORIZED:
      case ErrorCodes.FORBIDDEN:
        return { status: 403, type: 'tool_call_blocked', message: scrub(err.message) };
      case ErrorCodes.UNAVAILABLE:
        return { status: 503, type: 'unavailable', message: scrub(err.message) };
      default:
        return null;
    }
  }
  if (err instanceof HermesError) {
    if (err.kind === 'http' && err.status !== null && err.status >= 400 && err.status < 500 && err.status !== 429) {
      return { status: 400, type: 'tool_error', message: scrub(err.message) };
    }
    return { status: 503, type: 'unavailable', message: scrub(err.message) };
  }
  return null;
}

/** Tool calls going, per running sidecar. */
const inFlight = new WeakMap<SidecarContext, { count: number }>();

export async function handleToolsInvoke(req: IncomingMessage, res: ServerResponse, ctx: SidecarContext, token: string): Promise<void> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    failure(res, 405, 'method_not_allowed', 'use POST');
    return;
  }
  if (!tokenMatches(bearer(req), token)) {
    failure(res, 401, 'unauthorized', 'gateway token missing or invalid');
    return;
  }
  const read = await readBody(req);
  if ('refused' in read) {
    if (read.refused === 'too_large') failure(res, 413, 'too_large', 'request body too large');
    else failure(res, 400, 'invalid_request', 'request body could not be read');
    return;
  }
  let body: unknown;
  try {
    body = JSON.parse(read.text);
  } catch {
    failure(res, 400, 'invalid_request', 'body must be JSON');
    return;
  }
  if (!isRecord(body)) {
    failure(res, 400, 'invalid_request', 'body must be a JSON object');
    return;
  }
  // `name` wins over `tool`, as on OpenClaw
  const named = body.name ?? body.tool;
  const tool = typeof named === 'string' ? named.trim().slice(0, MAX_TOOL_NAME) : '';
  if (!tool) {
    failure(res, 400, 'invalid_request', 'tool is required');
    return;
  }
  const handler = Object.hasOwn(TOOL_HANDLERS, tool) ? TOOL_HANDLERS[tool] : undefined;
  if (!handler) {
    failure(res, 404, 'not_found', `unsupported tool: ${shown(tool, MAX_TOOL_NAME)}`);
    return;
  }

  if (body.args !== undefined && body.args !== null && !isRecord(body.args)) {
    failure(res, 400, 'invalid_request', 'args must be an object');
    return;
  }
  let args: ToolArgs = isRecord(body.args) ? body.args : {};
  if (TAKES_ACTION.has(tool) && typeof body.action === 'string' && args.action === undefined) args = { ...args, action: body.action };
  if (body.agentId !== undefined && body.agentId !== null && body.agentId !== ctx.agentId) {
    const agent = typeof body.agentId === 'string' ? shown(body.agentId, 64) : 'that';
    failure(res, 400, 'invalid_request', `agent id "${agent}" does not match session agent "${ctx.agentId}"`);
    return;
  }
  // Omitted, empty or `main`: the agent's main conversation, as on OpenClaw
  let sessionKey = ctx.keys.mainKey;
  const asked = typeof body.sessionKey === 'string' ? body.sessionKey.trim() : body.sessionKey;
  if (asked !== undefined && asked !== null && asked !== '' && asked !== 'main') {
    try {
      sessionKey = ctx.keys.check(asked);
    } catch (err) {
      failure(res, 400, 'invalid_request', err instanceof Error ? err.message : 'sessionKey is not valid');
      return;
    }
    if (!ctx.keys.owns(sessionKey)) {
      failure(res, 400, 'invalid_request', `session ${shown(sessionKey)} does not belong to agent ${ctx.agentId}`);
      return;
    }
  }

  // Each call can make several Hermes requests: a bounded number run at once
  let going = inFlight.get(ctx);
  if (!going) {
    going = { count: 0 };
    inFlight.set(ctx, going);
  }
  if (going.count >= ctx.settings.get(toolSettings).maxInFlight) {
    failure(res, 503, 'unavailable', 'too many tool calls in flight; try again shortly', { 'Retry-After': '1' });
    return;
  }
  going.count += 1;
  try {
    const result = await handler(args, ctx, { sessionKey });
    reply(res, 200, { ok: true, result });
    ctx.log.debug('tool answered', { tool });
  } catch (err) {
    const known = toolFailure(err, ctx.scrub);
    if (known) {
      ctx.log.debug('tool refused', { tool, status: known.status, error: known.message });
      failure(res, known.status, known.type, known.message);
    } else {
      ctx.log.error('tool failed', { tool, error: err });
      failure(res, 500, 'tool_error', 'tool execution failed');
    }
  } finally {
    going.count -= 1;
  }
}
