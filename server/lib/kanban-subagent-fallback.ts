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
import { GatewayRpcNotSentError, GatewayRpcTransportError, gatewayRpcCall } from './gateway-rpc.js';
import { KanbanPreSendCreateError } from './kanban-launch-retry.js';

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
  /** The send reply was lost; the exact child and send identity are still known. */
  launchUnconfirmed?: true;
}

type ChildSession = { key?: string; sessionKey?: string; sessionId?: string };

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
  beforeSend?: (childSessionKey: string, runId: string) => Promise<void>;
}): Promise<KanbanFallbackLaunchResult> {
  const sessionKey = buildKanbanFallbackRunKey(params.label);
  const childSessionKey = buildChildSessionKey(params.parentSessionKey);

  let createResponse: ChildSession;
  try {
    createResponse = await gatewayRpcCall('sessions.create', {
      key: childSessionKey,
      parentSessionKey: params.parentSessionKey,
      label: params.label,
      ...(params.model ? { model: params.model } : {}),
    }) as ChildSession;
  } catch (error) {
    if (!(error instanceof GatewayRpcTransportError)) throw error;
    // Seeing that exact freshly generated key confirms creation. A matching label alone
    // or an empty/unavailable read doesn't. Don't create again or send to a guessed child.
    const reply = await gatewayRpcCall('sessions.list', { label: params.label, limit: 20 }, 5_000)
      .catch(() => undefined) as { sessions?: ChildSession[] } | undefined;
    const child = Array.isArray(reply?.sessions)
      ? reply.sessions.find(session => (session?.key ?? session?.sessionKey) === childSessionKey)
      : undefined;
    if (!child) {
      throw new KanbanPreSendCreateError(childSessionKey, error);
    }
    createResponse = child;
  }

  const resolvedChildSessionKey = typeof createResponse.key === 'string' && createResponse.key.trim()
    ? createResponse.key
    : typeof createResponse.sessionKey === 'string' && createResponse.sessionKey.trim()
      ? createResponse.sessionKey
      : childSessionKey;

  const launch = {
    sessionKey,
    parentSessionKey: params.parentSessionKey,
    childSessionKey: resolvedChildSessionKey,
    knownSessionKeysBefore: [params.parentSessionKey],
  };
  // Both OpenClaw and the Hermes sidecar use the send idempotency key as the run ID.
  const idempotencyKey = `kanban-subagent:${resolvedChildSessionKey}`;
  let sending = false;
  try {
    await params.beforeSend?.(resolvedChildSessionKey, idempotencyKey);
    sending = true;
    const sendResponse = await gatewayRpcCall('sessions.send', {
      key: resolvedChildSessionKey,
      message: params.task,
      ...(params.thinking ? { thinking: params.thinking } : {}),
      idempotencyKey,
    }) as { runId?: string };
    return { ...launch, runId: sendResponse.runId };
  } catch (error) {
    if (sending && error instanceof GatewayRpcTransportError && !(error instanceof GatewayRpcNotSentError)) {
      // The gateway may already have accepted the task. Keep its link and let the board
      // reconcile through reads; neither a retry nor destructive rollback is safe here.
      return { ...launch, runId: idempotencyKey, launchUnconfirmed: true };
    }
    // Explicit rejection still rolls back the child. Hermes refuses to delete a busy session.
    try {
      if (sending && !(error instanceof GatewayRpcNotSentError)) {
        await gatewayRpcCall('chat.abort', { sessionKey: resolvedChildSessionKey }, 5_000);
      }
    } catch {
      // There may be no run to stop; the delete below is still tried.
    }
    try {
      await gatewayRpcCall('sessions.delete', {
        key: resolvedChildSessionKey,
        ...(createResponse.sessionId ? { expectedSessionId: createResponse.sessionId } : {}),
        deleteTranscript: true,
      });
    } catch {
      // Best-effort cleanup only; preserve the original launch failure.
    }
    throw error;
  }
}
