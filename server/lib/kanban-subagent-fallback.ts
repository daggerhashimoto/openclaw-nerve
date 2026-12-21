/**
 * Server-side Kanban subagent launch helper.
 *
 * Kanban tasks should run as real child sessions under an existing top-level
 * agent root, not as synthetic message conventions that hope the parent will
 * spawn on our behalf.
 *
 * Historical note: the surrounding route code still uses the word “fallback”
 * because assigned-root execution originally existed as a macOS-specific
 * workaround. The transport here is now a first-class session primitive.
 *
 * @module
 */

import { randomUUID } from 'node:crypto';
import { kanbanRootAgentId, resolveKanbanAssigneeRootSessionKey } from './kanban-assignee.js';
import {
  GatewayRpcClosedError,
  GatewayRpcTransportError,
  gatewayRpcCall,
  isGatewayRpcShuttingDown,
} from './gateway-rpc.js';

export interface KanbanFallbackLaunchResult {
  /** Deterministic correlation key stored on the task run link. */
  sessionKey: string;
  /** Existing top-level agent root that owns the spawned child. */
  parentSessionKey: string;
  /** Real worker session created under the selected parent root. */
  childSessionKey: string;
  /** Back-compat snapshot hook for older poller logic. */
  knownSessionKeysBefore: string[];
  /** Optional runId returned by the initial session send. */
  runId?: string;
}

/**
 * Generate a deterministic Kanban run correlation key from a launch label.
 *
 * Historical note: the run link field is still named `sessionKey`, but for
 * Kanban execution this value is only a stable run correlation key. The real
 * worker session key is attached separately as `childSessionKey`.
 */
export function buildKanbanFallbackRunKey(label: string): string {
  const normalized = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  return `kanban-root:${normalized}`;
}

/** Resolve the owning top-level worker root session for a task assignee. */
export function resolveKanbanFallbackParentSessionKey(assignee?: string): string | null {
  return resolveKanbanAssigneeRootSessionKey(assignee);
}

function buildChildSessionKey(parentSessionKey: string): string {
  const agentId = kanbanRootAgentId(parentSessionKey);
  if (!agentId) {
    throw new Error(`Parent agent session must be a top-level root: ${parentSessionKey}`);
  }
  return `agent:${agentId}:subagent:${randomUUID()}`;
}

/**
 * Launch a Kanban task as a real child session under an existing top-level
 * agent root.
 */
export async function launchKanbanFallbackSubagentViaRpc(params: {
  label: string;
  task: string;
  parentSessionKey: string;
  model?: string;
  thinking?: string;
}): Promise<KanbanFallbackLaunchResult> {
  const sessionKey = buildKanbanFallbackRunKey(params.label);
  const childSessionKey = buildChildSessionKey(params.parentSessionKey);

  const createResponse = await gatewayRpcCall('sessions.create', {
    key: childSessionKey,
    parentSessionKey: params.parentSessionKey,
    label: params.label,
    ...(params.model ? { model: params.model } : {}),
  }) as { key?: string; sessionKey?: string; sessionId?: string };

  const resolvedChildSessionKey = typeof createResponse.key === 'string' && createResponse.key.trim()
    ? createResponse.key
    : typeof createResponse.sessionKey === 'string' && createResponse.sessionKey.trim()
      ? createResponse.sessionKey
      : childSessionKey;

  let sendResponse: { runId?: string };
  try {
    sendResponse = await gatewayRpcCall('sessions.send', {
      key: resolvedChildSessionKey,
      message: params.task,
      ...(params.thinking ? { thinking: params.thinking } : {}),
      idempotencyKey: `kanban-subagent-${Date.now()}-${randomUUID().slice(0, 8)}`,
    }) as { runId?: string };
  } catch (error) {
    // Do not delete the child session when the send outcome is ambiguous (timeout,
    // dropped socket, or server shutdown): the gateway may already have accepted the task.
    const errMsg = error instanceof Error ? error.message : String(error);
    const isAmbiguousTransportError =
      error instanceof GatewayRpcClosedError
      || error instanceof GatewayRpcTransportError
      || isGatewayRpcShuttingDown()
      || /timeout|timed out|connection closed|not ready|shutting down|rpc closed|econnreset|econnrefused|epipe/i.test(errMsg);
    if (!isAmbiguousTransportError) {
      try {
        await gatewayRpcCall('sessions.delete', {
          key: resolvedChildSessionKey,
          ...(createResponse.sessionId ? { expectedSessionId: createResponse.sessionId } : {}),
          deleteTranscript: true,
        });
      } catch {
        // Best-effort cleanup only; preserve the original launch failure.
      }
    }
    throw error;
  }

  return {
    sessionKey,
    parentSessionKey: params.parentSessionKey,
    childSessionKey: resolvedChildSessionKey,
    knownSessionKeysBefore: [params.parentSessionKey],
    runId: sendResponse.runId,
  };
}
