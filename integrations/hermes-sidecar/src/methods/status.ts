/**
 * Status (HS-02): `status`, and `agent` for one-shot model runs (methods/oneShotRuns.ts).
 *
 * `status` is polled by Nerve every 10 s per open tab (src/contexts/GatewayContext.tsx
 * `updateStatus`), which reads `agent.model || model || config.model || defaultModel` and a thinking
 * level, and asks `sessions.list` for whatever it did not get. It reports only what is known:
 * - `model` / `defaultModel`: the model Hermes runs when a run names none, the configured default
 *   from Hermes' model options (`<provider>/<model>`, methods/modelCatalog.ts). Absent when Hermes
 *   has not been read in the last 10 minutes or has no default. A run's own status does not say
 *   which model served it (it reports the virtual `hermes-agent` and an empty `runtime`,
 *   test/fixtures/runs-events-tool-single.sse), so there is nothing better to report.
 * - no thinking level: Hermes' reasoning effort is set in its config.yaml, which the API does not
 *   expose, so Nerve shows none rather than an invented one.
 * - `hermes`: whether the last read of Hermes succeeded, and the version `/health` reported.
 *
 * `agent` answers once, with the final result. Nerve's server client (server/lib/gateway-rpc.ts,
 * `expectFinal`) skips an interim `{status: "accepted"}` answer and resolves on the final one, so a
 * single final answer is what it reads either way.
 */
import { ErrorCodes, MethodError } from '../protocol/frames.js';
import { defineSettings } from '../settings.js';
import { defineGroup, type Handler, type SidecarContext } from './context.js';
import { modelCatalog, type CatalogRead } from './modelCatalog.js';
import {
  agentAnswer,
  MAX_TRACKED,
  OneShotRunner,
  parseAgentParams,
  parseThrowawayRecord,
  type ThrowawayRecord,
} from './oneShotRuns.js';

export const settings = defineSettings('status', (read) => ({
  /** The longest a one-shot run may take; Nerve itself waits 90 s for a summary. */
  oneShotTimeoutMs: read.integer('HERMES_SIDECAR_ONESHOT_TIMEOUT_MS', { default: 90_000, min: 5_000, max: 600_000 }),
  /** One-shot runs at once; Nerve itself runs two summaries at a time. */
  oneShotConcurrency: read.integer('HERMES_SIDECAR_ONESHOT_CONCURRENCY', { default: 2, min: 1, max: 8 }),
}));

const runners = new WeakMap<SidecarContext, OneShotRunner>();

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

const agent: Handler = async (params, ctx) => {
  const request = parseAgentParams(params, ctx.agentId, ctx.settings.get(settings).oneShotTimeoutMs);
  const runner = runners.get(ctx);
  if (!runner) throw new MethodError(ErrorCodes.UNAVAILABLE, 'one-shot runs are not ready', { retryable: true });
  return agentAnswer(request.runId, await runner.run(request));
};

export const group = defineGroup({
  name: 'status',
  settings,
  handlers: {
    status,
    agent,
  },
  attach(ctx) {
    const runner = new OneShotRunner({
      hermes: ctx.hermes,
      table: ctx.state.extension<ThrowawayRecord>('status', { maxEntries: MAX_TRACKED + 16, parse: parseThrowawayRecord }),
      flush: () => ctx.state.flush(),
      log: ctx.log,
      scrub: ctx.scrub,
      concurrency: ctx.settings.get(settings).oneShotConcurrency,
      forgetSession: (sessionId) => {
        // A list read in the moment before the session was hidden may have mapped it: drop that
        const mapped = ctx.state.sessionByHermesId(sessionId);
        if (mapped && !ctx.keys.isMain(mapped.key)) ctx.directory.forget(mapped.key, sessionId);
        ctx.directory.invalidate();
      },
    });
    runners.set(ctx, runner);
    runner.start();
    return async () => {
      runners.delete(ctx);
      await runner.close();
    };
  },
});
