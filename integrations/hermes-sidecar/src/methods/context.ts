/**
 * What every method handler gets: the shared services of one running sidecar.
 */
import type { HermesClient } from '../hermes/client.js';
import type { SettingsStore } from '../settings.js';
import type { Logger } from '../log.js';
import type { SessionKeys } from '../mapping/sessionKeys.js';
import type { ConnectionHub } from '../protocol/hub.js';
import type { MethodGroup, MethodHandler } from '../protocol/registry.js';
import type { SidecarState } from '../state/store.js';
import type { RunManager } from '../core/runManager.js';
import type { SessionDirectory } from '../core/sessionDirectory.js';

/**
 * Called with every `chat.history` answer before it goes out; returns a changed copy (or nothing
 * to keep it). For a card that adds a signal to history answers (HS-01's compaction signal) without
 * editing methods/chat.ts.
 */
export type HistoryAnswerHook = (
  answer: Record<string, unknown>,
  info: { sessionKey: string; cursorRead: boolean },
) => Record<string, unknown> | void;

export interface SidecarHooks {
  history: Set<HistoryAnswerHook>;
}

export interface SidecarContext {
  agentId: string;
  keys: SessionKeys;
  hermes: HermesClient;
  state: SidecarState;
  hub: ConnectionHub;
  directory: SessionDirectory;
  runs: RunManager;
  log: Logger;
  /** Scrubs the Hermes key and the sidecar token out of text. */
  scrub: (text: string) => string;
  startedAt: number;
  /** The Hermes version /health reported, once known. */
  hermesVersion(): string | null;
  /** The parsed settings of every group, the tools, the hardening and the probes (settings.ts). */
  settings: SettingsStore;
  /**
   * Call a registered method from inside the sidecar (the tools facade, say), with every scope.
   * Rejects with `unknown method: <name>` for a method that is not advertised.
   */
  invoke(method: string, params?: Record<string, unknown>): Promise<unknown>;
  /** Hook lists a group fills from its `attach`. */
  hooks: SidecarHooks;
}

export type Handler = MethodHandler<SidecarContext>;
export type Group = MethodGroup<SidecarContext>;

/** Declare a method group (typed; no behaviour of its own). */
export function defineGroup(group: Group): Group {
  return group;
}
