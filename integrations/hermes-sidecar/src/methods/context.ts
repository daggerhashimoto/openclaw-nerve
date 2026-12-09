/**
 * What every method handler gets: the shared services of one running sidecar.
 */
import type { HermesClient } from '../hermes/client.js';
import type { Logger } from '../log.js';
import type { SessionKeys } from '../mapping/sessionKeys.js';
import type { ConnectionHub } from '../protocol/hub.js';
import type { MethodGroup, MethodHandler } from '../protocol/registry.js';
import type { SidecarState } from '../state/store.js';
import type { RunManager } from '../core/runManager.js';
import type { SessionDirectory } from '../core/sessionDirectory.js';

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
}

export type Handler = MethodHandler<SidecarContext>;
export type Group = MethodGroup<SidecarContext>;

/** Declare a method group (typed; no behaviour of its own). */
export function defineGroup(group: Group): Group {
  return group;
}
