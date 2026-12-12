/**
 * Status (HS-02): `status`. (`agent`, the one-shot model runs, is its own group: methods/agentRuns.ts.)
 *
 * `status` is polled by Nerve every 10 s per open tab (src/contexts/GatewayContext.tsx
 * `updateStatus`), which reads `agent.model || model || config.model || defaultModel` and a thinking
 * level, and uses its regular session refresh to fill in missing fields. It reports only what is known:
 * - `model` / `defaultModel`: the model Hermes runs when a run names none, the configured default
 *   from Hermes' model options (`<provider>/<model>`, methods/modelCatalog.ts). Absent when Hermes
 *   has not been read in the last 10 minutes or has no default. A run's own status does not say
 *   which model served it (it reports the virtual `hermes-agent` and an empty `runtime`,
 *   test/fixtures/runs-events-tool-single.sse), so there is nothing better to report.
 * - no thinking level: Hermes' reasoning effort is set in its config.yaml, which the API does not
 *   expose, so Nerve shows none rather than an invented one.
 * - `hermes`: whether the last read of Hermes succeeded, and the version `/health` reported.
 *
 * This group also keeps every throwaway session of the one-shot runs out of the session list
 * (`excludeSession`, whether one-shot runs are on or off). While they are off, it deletes the
 * throwaway sessions an earlier run left in Hermes (from a crash, or a cleanup Hermes refused) and
 * drops any session-key mapping of one, which the off group cannot do itself.
 */
import { defineGroup, type Handler, type SidecarContext } from './context.js';
import type { OneShotRunner } from './oneShotRuns.js';
import { createRunner, forgetThrowawayMappings, isThrowaway, oneShotRunsAllowed } from './agentRuns.js';
import { modelCatalog, type CatalogRead } from './modelCatalog.js';

const sweepers = new WeakMap<SidecarContext, OneShotRunner>();

/** Run the cleanup sweep of this group now, when it has one (tests: without waiting for its tick). */
export function sweepThrowawaysNow(ctx: SidecarContext): Promise<void> | null {
  return sweepers.get(ctx)?.sweep() ?? null;
}

const status: Handler = async (_params, ctx) => {
  let read: CatalogRead | null = null;
  try {
    read = await modelCatalog(ctx).get();
  } catch {
    // Hermes could not be read and nothing recent is known: the model is unknown
  }
  const ref = read?.catalog.configuredRef ?? null;
  return {
    ts: Date.now(),
    agentId: ctx.agentId,
    ...(ref ? { model: ref, defaultModel: ref } : {}),
    hermes: {
      reachable: read !== null && !read.stale,
      version: ctx.hermesVersion(),
    },
  };
};

export const group = defineGroup({
  name: 'status',
  handlers: {
    status,
  },
  // Always on, so a throwaway session an earlier run left visible (a crash between create and
  // hide) stays out of the session list while one-shot runs are off
  excludeSession: isThrowaway,
  attach(ctx) {
    if (oneShotRunsAllowed(ctx)) return undefined;
    forgetThrowawayMappings(ctx);
    // Cleanup only: it never runs anything, so one at a time is plenty. It runs even with nothing
    // to delete: a direct key naming a throwaway id can map one at any time, and each tick drops it
    const sweeper = createRunner(ctx, 1);
    sweepers.set(ctx, sweeper);
    sweeper.start();
    return async () => {
      sweepers.delete(ctx);
      await sweeper.close();
    };
  },
});
