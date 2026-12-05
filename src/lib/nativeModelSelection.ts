/**
 * Picking a native-agent model (Antigravity's `acp-antigravity/gemini-4-neon`, say): the model runs
 * in the agent's own app, which OpenClaw drives through the acpx plugin.
 *
 * Two things make such a pick different from an ordinary one, both from OpenClaw 2026.12.2:
 *
 * - The gateway finds a native agent's models separately for each OpenClaw agent, and only starts
 *   looking when `models.list` is asked for that agent. Until it has looked, `sessions.patch` for
 *   one of that agent's sessions answers `Unknown provider "acp-antigravity"`. Asking for the
 *   agent's catalog and trying again a moment later is what fixes it.
 * - The native agent runs under its own permissions. When a session's permissions do not allow
 *   that, the gateway refuses with `AGENT_RUNTIME_RESTRICTED`, and its details say whether the
 *   operator may switch this one session to the agent's native permissions.
 * - The native agent picks its own effort. See `nativeAgentChoosesEffort`.
 */

import { isGatewayRefusal } from './gatewayRequestError';

/** The provider a model change was refused for because the session's agent does not know it (yet). */
export function unknownProviderOf(err: unknown): string | null {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return message.match(/Unknown provider "([^"]+)"/)?.[1] ?? null;
}

/** The provider part of a `provider/model` ref, or null for a bare id. */
export function providerOfModelRef(ref: string): string | null {
  const slash = ref.indexOf('/');
  return slash > 0 ? ref.slice(0, slash) : null;
}

/**
 * A catalog row whose model runs in a native agent rather than on OpenClaw's own loop or a CLI
 * harness: the gateway names the agent itself as both the provider and the runtime
 * (`acp-antigravity` for Antigravity).
 */
export function isNativeAgentModel(model: { provider?: string; runtime?: { id: string } } | null | undefined): boolean {
  const runtime = model?.runtime?.id;
  return Boolean(runtime && runtime !== 'openclaw' && runtime === model?.provider);
}

/**
 * Whether the native agent chooses this model's effort itself, so there is no level to offer or send:
 * a native-agent catalog row that publishes no thinking levels.
 *
 * OpenClaw 2026.12.2 publishes none for Antigravity's models. The session row still gets the generic
 * `off`-`high` ladder with `off` as its default, which is where a misleading "off" came from, and
 * `sessions.patch` stores a level picked from it. But the level never reaches Antigravity: its effort
 * option is `thinking_level`, which OpenClaw does not map to, so the agent keeps its own default.
 * When the gateway publishes levels for such a model, they are its real ones and the control is back.
 */
export function nativeAgentChoosesEffort(
  model: { provider?: string; runtime?: { id: string }; thinkingLevels?: readonly { id?: unknown }[] | null } | null | undefined,
): boolean {
  if (!isNativeAgentModel(model)) return false;
  const levels = model?.thinkingLevels;
  return !Array.isArray(levels) || !levels.some((level) => typeof level?.id === 'string' && level.id.trim() !== '');
}

/** What the effort control says, closed, when the native agent chooses the effort. */
export const NATIVE_EFFORT_LABEL = 'Auto';

/** Why the effort control is unavailable for such a model: its tooltip. */
export function nativeEffortText(harness: string | null, modelName: string): string {
  return `${harness ?? 'The native agent'} chooses its own effort. OpenClaw offers no effort levels for ${modelName}.`;
}

export type RuntimeRestrictionReason =
  | 'sandbox-required'
  | 'sandbox'
  | 'workspace-only'
  | 'permission-mode'
  | 'remote-execution'
  | 'tool-policy';

/** The gateway's `AGENT_RUNTIME_RESTRICTED` details: why a native agent cannot run in this session. */
export interface RuntimeRestriction {
  runtimeId: string;
  runtimeLabel: string;
  reason: string;
  /** Present when the operator may switch this one session to the agent's native permissions. */
  recovery?: {
    action: 'use-native-permissions';
    sessionId: string;
    lifecycleRevision?: string;
    expectedPermissionMode: string | null;
    expectedSandboxMode: string | null;
    expectedNativeRuntimeConsent: string | null;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

/** Read a refusal's `AGENT_RUNTIME_RESTRICTED` details; null for any other error. */
export function readRuntimeRestriction(err: unknown): RuntimeRestriction | null {
  if (!isGatewayRefusal(err)) return null;
  const details = err.details;
  if (!isRecord(details) || details.code !== 'AGENT_RUNTIME_RESTRICTED') return null;
  const { runtimeId, runtimeLabel, reason, recovery } = details;
  if (typeof runtimeId !== 'string' || !runtimeId || typeof reason !== 'string') return null;
  const restriction: RuntimeRestriction = {
    runtimeId,
    runtimeLabel: typeof runtimeLabel === 'string' && runtimeLabel.trim() ? runtimeLabel : runtimeId,
    reason,
  };
  if (
    isRecord(recovery)
    && recovery.action === 'use-native-permissions'
    && typeof recovery.sessionId === 'string'
    && recovery.sessionId
    && nullableString(recovery.expectedPermissionMode)
    && nullableString(recovery.expectedSandboxMode)
    && nullableString(recovery.expectedNativeRuntimeConsent)
  ) {
    restriction.recovery = {
      action: 'use-native-permissions',
      sessionId: recovery.sessionId,
      ...(typeof recovery.lifecycleRevision === 'string' && recovery.lifecycleRevision
        ? { lifecycleRevision: recovery.lifecycleRevision }
        : {}),
      expectedPermissionMode: recovery.expectedPermissionMode,
      expectedSandboxMode: recovery.expectedSandboxMode,
      expectedNativeRuntimeConsent: recovery.expectedNativeRuntimeConsent,
    };
  }
  return restriction;
}

/** Why the agent cannot run here, in the Control UI's words. */
export function runtimeRestrictionText(restriction: Pick<RuntimeRestriction, 'runtimeLabel' | 'reason'>): string {
  const runtime = restriction.runtimeLabel;
  switch (restriction.reason) {
    case 'sandbox-required':
      return `${runtime} can’t run because this session requires a sandbox.`;
    case 'sandbox':
      return `${runtime} uses native tools that can’t run inside the OpenClaw sandbox.`;
    case 'workspace-only':
      return `${runtime} can’t enforce this session’s OpenClaw workspace-only restriction.`;
    case 'permission-mode':
      return `${runtime} can’t enforce this session’s current execution permissions.`;
    case 'tool-policy':
      return `${runtime} can’t enforce this session’s OpenClaw native tool restrictions.`;
    case 'remote-execution':
      return `${runtime} can’t use this session’s remote execution target.`;
    default:
      return `${runtime} can’t run under this session’s current restrictions.`;
  }
}

/** Whether the operator may be offered the switch to the agent's native permissions. */
export function canUseNativePermissions(restriction: RuntimeRestriction): boolean {
  return Boolean(restriction.recovery) && restriction.reason !== 'sandbox-required';
}

/**
 * The `sessions.patch` that picks `model` and moves this one session to the native agent's own
 * permissions: what the Control UI sends when the operator accepts "Use <runtime>'s native
 * permissions?". The `expected*` fields make the gateway refuse it if the session changed since the
 * refusal was read.
 */
export function nativePermissionsPatch(
  sessionKey: string,
  model: string,
  restriction: RuntimeRestriction,
): Record<string, unknown> {
  const recovery = restriction.recovery;
  if (!recovery) throw new Error('This refusal does not offer native permissions');
  return {
    key: sessionKey,
    model,
    agentRuntime: restriction.runtimeId,
    nativeRuntimeConsent: restriction.runtimeId,
    sandboxMode: 'off',
    permissionMode: 'full',
    expectedSessionId: recovery.sessionId,
    ...(recovery.lifecycleRevision ? { expectedLifecycleRevision: recovery.lifecycleRevision } : {}),
    expectedPermissionMode: recovery.expectedPermissionMode,
    expectedSandboxMode: recovery.expectedSandboxMode,
    expectedNativeRuntimeConsent: recovery.expectedNativeRuntimeConsent,
  };
}

/** The pause before each new try while the gateway finds an agent's native models. */
export const NATIVE_DISCOVERY_RETRY_DELAYS_MS = [1_500, 3_000, 5_000] as const;

/**
 * Run `attempt` (a `sessions.patch` or `sessions.create` that names a model). When the gateway
 * answers that the model's provider is unknown to the agent, ask for the agent's catalog, which
 * makes the gateway look for its native models, and try again after each delay. Any other error,
 * and the last unknown-provider one, is thrown as it came.
 */
export async function withNativeModelDiscovery<T>(
  attempt: () => Promise<T>,
  opts: {
    provider: string | null;
    /** Asks the gateway for the agent's catalog; its answer is not needed. */
    requestAgentCatalog: () => Promise<unknown>;
    delaysMs?: readonly number[];
    sleep?: (ms: number) => Promise<void>;
    /** Stop trying (the operator moved on); the last error is thrown. */
    isCancelled?: () => boolean;
  },
): Promise<T> {
  const delays = opts.delaysMs ?? NATIVE_DISCOVERY_RETRY_DELAYS_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  try {
    return await attempt();
  } catch (firstErr) {
    let lastErr: unknown = firstErr;
    const isUnknownProvider = (err: unknown) => {
      const unknown = unknownProviderOf(err);
      return Boolean(unknown && (!opts.provider || unknown === opts.provider));
    };
    if (!isUnknownProvider(lastErr)) throw lastErr;
    for (const delay of delays) {
      if (opts.isCancelled?.()) break;
      try {
        await opts.requestAgentCatalog();
      } catch {
        // The catalog answer is not needed: asking is what starts the agent's discovery.
      }
      await sleep(delay);
      if (opts.isCancelled?.()) break;
      try {
        return await attempt();
      } catch (err) {
        lastErr = err;
        if (!isUnknownProvider(err)) throw err;
      }
    }
    throw lastErr;
  }
}
