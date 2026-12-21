/**
 * Shared gateway tool invocation client.
 *
 * Provides a single {@link invokeGatewayTool} function used by route handlers
 * (crons, memories, gateway, etc.) to call OpenClaw gateway tools via its
 * `POST /tools/invoke` HTTP API. Eliminates duplication across route files.
 * @module
 */

import { config } from './config.js';
import { gatewayConnection, gatewayKnownToLack } from './gateway-support.js';

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * The gateway answered 404 for a tool: it has no such tool for this session, or no `/tools/invoke`
 * at all. The message is the one this client always gave for a failed invoke.
 */
export class GatewayToolUnavailableError extends Error {
  readonly tool: string;
  /** What is missing, read by `unsupportedRequirement` in `gateway-support.ts`. */
  readonly gatewayUnsupported: string;
  constructor(tool: string, message: string) {
    super(message);
    this.name = 'GatewayToolUnavailableError';
    this.tool = tool;
    this.gatewayUnsupported = `tool:${tool}`;
  }
}

/** Tools the gateway answered 404 for, with the connect generation it said so on and its answer. */
const absentTools = new Map<string, { generation: number; message: string }>();

interface ToolsInvokeResponse {
  ok: boolean;
  result?: unknown;
  error?: { message: string };
}

/**
 * Invoke a gateway tool via the HTTP API.
 *
 * @param tool - Tool name (e.g. 'cron', 'memory_store', 'sessions_list')
 * @param args - Tool arguments
 * @param timeoutMs - Request timeout in milliseconds (default: 15s)
 * @param sessionKey - Session key to invoke the tool under (default: 'main')
 */
export async function invokeGatewayTool(
  tool: string,
  args: Record<string, unknown>,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  sessionKey = 'main',
): Promise<unknown> {
  // A gateway that lists its methods and answered 404 for this tool on this connection is not
  // asked again until it reconnects: the same refusal comes back at once.
  const connection = gatewayConnection();
  // A gateway that lists tools.invoke has tools, and one it does not offer for this session is an
  // ordinary failure, as it always was. Only a gateway that lists its methods without tools.invoke
  // has no tools at all, and is taken at its word.
  const noTools = gatewayKnownToLack('tools.invoke');
  const absent = absentTools.get(tool);
  if (absent && noTools && absent.generation === connection.generation) {
    throw new GatewayToolUnavailableError(tool, absent.message);
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.gatewayToken) headers['Authorization'] = `Bearer ${config.gatewayToken}`;

  const response = await fetch(`${config.gatewayUrl}/tools/invoke`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ tool, args, sessionKey }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    const text = await response.text();
    const message = `Gateway tool invoke failed: ${response.status} ${text}`;
    if (response.status === 404 && noTools) {
      absentTools.set(tool, { generation: connection.generation, message });
      throw new GatewayToolUnavailableError(tool, message);
    }
    throw new Error(message);
  }

  const result = (await response.json()) as ToolsInvokeResponse;
  if (!result.ok) throw new Error(result.error?.message || 'Tool invocation failed');
  return result.result;
}
