/**
 * `agent` (HS-02): one-shot model runs for Nerve's Desk thread summaries and day brief
 * (server/lib/attention-summaries.ts), in a group of its own so that it can be off while the rest
 * of HS-02's methods are on. It is off unless `HERMES_SIDECAR_ALLOW_ONESHOT_RUNS` turns it on; off,
 * `agent` is not advertised, answers `unknown method: agent`, and Nerve shows no summaries.
 *
 * Why off: Nerve calls `agent` with `modelRun: true, promptMode: 'none'`, a bare model call without
 * tools on OpenClaw. Hermes has no such call: an API run always gets the toolsets configured for the
 * API platform (gateway/platforms/api_server.py:2215), so here each one is a full agent turn with
 * tools, over text (the thread to summarise) that can hold content from web pages and files. On,
 * each run is held to text as far as the sidecar can (methods/oneShotRuns.ts): a preface asks for
 * no tools, and the run is stopped at the first sign of tool use. That is a mitigation, not a
 * guarantee: the first tool call may already be executing when the stop lands.
 *
 * The method answers once, with the final result. Nerve's server client (server/lib/gateway-rpc.ts,
 * `expectFinal`) skips an interim `{status: "accepted"}` answer and resolves on the final one, so a
 * single final answer is what it reads either way.
 */
import { ErrorCodes, MethodError } from '../protocol/frames.js';
import { defineSettings } from '../settings.js';
import type { ExtensionTable, SidecarState } from '../state/store.js';
import { defineGroup, type Handler, type SidecarContext } from './context.js';
import {
  agentAnswer,
  MAX_TRACKED,
  OneShotRunner,
  parseAgentParams,
  parseThrowawayRecord,
  THROWAWAY_TABLE,
  type ThrowawayRecord,
} from './oneShotRuns.js';

export const settings = defineSettings('agentRuns', (read) => ({
  /** Turns `agent` on: each run is a full Hermes agent turn with tools (see the module comment). */
  allow: read.boolean('HERMES_SIDECAR_ALLOW_ONESHOT_RUNS', { default: false }),
  /** The longest a one-shot run may take; Nerve itself waits 90 s for a summary. */
  timeoutMs: read.integer('HERMES_SIDECAR_ONESHOT_TIMEOUT_MS', { default: 90_000, min: 5_000, max: 600_000 }),
  /** One-shot runs at once; Nerve itself runs two summaries at a time. */
  concurrency: read.integer('HERMES_SIDECAR_ONESHOT_CONCURRENCY', { default: 2, min: 1, max: 8 }),
}));

/** Whether `agent` is on in this sidecar (false when its settings were not declared: stand-in groups in tests). */
export function oneShotRunsAllowed(ctx: SidecarContext): boolean {
  return ctx.settings.has(settings) && ctx.settings.get(settings).allow;
}

/** The persistent table of throwaway sessions not yet deleted in Hermes. */
export function throwawayTable(state: SidecarState): ExtensionTable<ThrowawayRecord> {
  return state.extension<ThrowawayRecord>(THROWAWAY_TABLE, { maxEntries: MAX_TRACKED + 16, parse: parseThrowawayRecord });
}

/** A runner of this sidecar's one-shot runs (`concurrency` 1 for one that only cleans up). */
export function createRunner(ctx: SidecarContext, concurrency: number): OneShotRunner {
  return new OneShotRunner({
    hermes: ctx.hermes,
    table: throwawayTable(ctx.state),
    flush: () => ctx.state.flush(),
    log: ctx.log,
    scrub: ctx.scrub,
    concurrency,
    forgetSession: (sessionId) => {
      // A list read in the moment before the session was hidden may have mapped it: drop that
      const mapped = ctx.state.sessionByHermesId(sessionId);
      if (mapped && !ctx.keys.isMain(mapped.key)) ctx.directory.forget(mapped.key, sessionId);
      ctx.directory.invalidate();
    },
  });
}

const runners = new WeakMap<SidecarContext, OneShotRunner>();

const agent: Handler = async (params, ctx) => {
  const request = parseAgentParams(params, ctx.agentId, ctx.settings.get(settings).timeoutMs);
  const runner = runners.get(ctx);
  if (!runner) throw new MethodError(ErrorCodes.UNAVAILABLE, 'one-shot runs are not ready', { retryable: true });
  return agentAnswer(request.runId, await runner.run(request));
};

export const group = defineGroup({
  name: 'agentRuns',
  settings,
  handlers: {
    agent,
  },
  enabled: (ctx) => ctx.settings.get(settings).allow,
  attach(ctx) {
    ctx.log.warn('one-shot runs (agent) are on: each is a full Hermes agent turn with the API platform\'s tools, stopped at the first tool call');
    const runner = createRunner(ctx, ctx.settings.get(settings).concurrency);
    runners.set(ctx, runner);
    runner.start();
    return async () => {
      runners.delete(ctx);
      await runner.close();
    };
  },
});
