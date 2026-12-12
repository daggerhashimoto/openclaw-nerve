/**
 * `POST /tools/invoke`: the HTTP tool API Nerve's server calls (server/lib/gateway-client.ts
 * invokeGatewayTool: `{tool, args, sessionKey: 'main'}` with `Authorization: Bearer GATEWAY_TOKEN`,
 * answer `{ok, result}` or `{ok: false, error: {message}}`).
 *
 * Seam for HS-08: it adds `sessions_history`, `subagents`, `sessions_list` and `session_status` to
 * TOOL_HANDLERS and flips their manifest entries. A tool that stands for a gateway method calls it
 * with `ctx.invoke(method, params)` rather than importing another group's file; settings go in
 * `toolSettings`. Until then every tool answers 404 "unsupported tool", which Nerve's callers
 * already treat as a failed tool call.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SidecarContext } from '../methods/context.js';
import { tokenMatches } from '../protocol/handshake.js';
import { defineSettings } from '../settings.js';

export type ToolHandler = (args: Readonly<Record<string, unknown>>, ctx: SidecarContext) => Promise<unknown>;

export const TOOL_HANDLERS: Readonly<Record<string, ToolHandler>> = {};

/** The tools facade's own environment settings (settings.ts); read with `ctx.settings.get(toolSettings)`. */
export const toolSettings = defineSettings('tools', () => ({}));

const MAX_BODY_BYTES = 256 * 1024;

function reply(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store' });
  res.end(text);
}

function bearer(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  return header.slice(7).trim();
}

function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        over = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(over ? null : Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(null));
  });
}

export async function handleToolsInvoke(req: IncomingMessage, res: ServerResponse, ctx: SidecarContext, token: string): Promise<void> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    reply(res, 405, { ok: false, error: { type: 'method_not_allowed', message: 'use POST' } });
    return;
  }
  if (!tokenMatches(bearer(req), token)) {
    reply(res, 401, { ok: false, error: { type: 'unauthorized', message: 'gateway token missing or invalid' } });
    return;
  }
  const text = await readBody(req);
  if (text === null) {
    reply(res, 413, { ok: false, error: { type: 'too_large', message: 'request body too large' } });
    return;
  }
  let body: { tool?: unknown; args?: unknown };
  try {
    body = JSON.parse(text) as { tool?: unknown; args?: unknown };
  } catch {
    reply(res, 400, { ok: false, error: { type: 'invalid_request', message: 'body must be JSON' } });
    return;
  }
  const tool = typeof body?.tool === 'string' ? body.tool.slice(0, 128) : '';
  if (!tool) {
    reply(res, 400, { ok: false, error: { type: 'invalid_request', message: 'tool is required' } });
    return;
  }
  const handler = Object.hasOwn(TOOL_HANDLERS, tool) ? TOOL_HANDLERS[tool] : undefined;
  if (!handler) {
    reply(res, 404, { ok: false, error: { type: 'not_found', message: `unsupported tool: ${tool}` } });
    return;
  }
  const args = body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? body.args as Record<string, unknown> : {};
  try {
    reply(res, 200, { ok: true, result: await handler(args, ctx) });
  } catch (err) {
    ctx.log.error('tool failed', { tool, error: err });
    reply(res, 500, { ok: false, error: { type: 'tool_error', message: ctx.scrub(err instanceof Error ? err.message : 'tool failed') } });
  }
}
