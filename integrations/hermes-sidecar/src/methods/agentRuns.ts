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
 * no tools, the run is stopped at the first sign of tool use, and any tool in its transcript fails
 * the answer. That is a mitigation, not a guarantee: one model turn's batch of tool calls is already
 * running when the stop lands. At startup the sidecar reads which toolsets Hermes gives API runs
 * (`GET /v1/toolsets`, gateway/platforms/api_server.py:2395) and warns, naming the ones that let such
 * a batch reach the network, read files or other conversations, or write something lasting.
 *
 * The method answers once, with the final result. Nerve's server client (server/lib/gateway-rpc.ts,
 * `expectFinal`) skips an interim `{status: "accepted"}` answer and resolves on the final one, so a
 * single final answer is what it reads either way.
 */
import type { HermesToolset } from '../hermes/skills.js';
import type { Logger } from '../log.js';
import { ErrorCodes, MethodError } from '../protocol/frames.js';
import { defineSettings } from '../settings.js';
import type { ExtensionTable, SidecarState } from '../state/store.js';
import { defineGroup, type Handler, type SidecarContext } from './context.js';
import {
  agentAnswer,
  MAX_REFUSED,
  MAX_TRACKED,
  OneShotRunner,
  parseAgentParams,
  parseRefusedRecord,
  parseThrowawayRecord,
  REFUSED_TABLE,
  THROWAWAY_PREFIX,
  THROWAWAY_TABLE,
  type OneShotTiming,
  type RefusedRecord,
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

/** The persistent table of prompts whose run used a tool (digests, never the text). */
export function refusedTable(state: SidecarState): ExtensionTable<RefusedRecord> {
  return state.extension<RefusedRecord>(REFUSED_TABLE, { maxEntries: MAX_REFUSED, parse: parseRefusedRecord });
}

/**
 * Whether a Hermes session id is one of the sidecar's throwaway sessions. Hermes creates one visible
 * and the sidecar hides it right after (it cannot be created hidden,
 * gateway/platforms/api_server.py:2572), so the groups exclude the prefix from the session list
 * (`excludeSession`): a list read in that moment, answered then or later, never shows one.
 */
export const isThrowaway = (id: string | null | undefined): boolean => typeof id === 'string' && id.startsWith(THROWAWAY_PREFIX);

/**
 * Drop every session-key mapping of a throwaway session. With the list exclusion, no list maps
 * one; this is still needed for mappings made otherwise: a `direct:` key naming a throwaway id is
 * resolved by asking Hermes for that id, not through the list, and a state file written before the
 * exclusion may hold one. Ids that start with THROWAWAY_PREFIX are the sidecar's own, so any
 * mapping of one is such a leftover. Returns how many were dropped.
 */
export function forgetThrowawayMappings(ctx: Pick<SidecarContext, 'state' | 'keys' | 'directory'>): number {
  let dropped = 0;
  for (const entry of ctx.state.allSessions()) {
    if (ctx.keys.isMain(entry.key)) continue;
    if (!isThrowaway(entry.sessionId) && !isThrowaway(entry.lineageRootId) && !isThrowaway(entry.goneSessionId)) continue;
    if (ctx.directory.forget(entry.key, entry.sessionId)) dropped += 1;
  }
  ctx.directory.invalidate();
  return dropped;
}

/** Timing the runners of this module use; tests shorten it (the sweep interval, say). */
export const runnerTiming: Partial<OneShotTiming> = {};

/** A runner of this sidecar's one-shot runs (`concurrency` 1 for one that only cleans up). */
export function createRunner(ctx: SidecarContext, concurrency: number): OneShotRunner {
  return new OneShotRunner({
    hermes: ctx.hermes,
    table: throwawayTable(ctx.state),
    refused: refusedTable(ctx.state),
    flush: () => ctx.state.flush(),
    log: ctx.log,
    scrub: ctx.scrub,
    concurrency,
    forgetSession: () => { forgetThrowawayMappings(ctx); },
    timing: { ...runnerTiming },
  });
}

/** What a toolset lets one batch of tool calls do, for the startup warning. */
export type ToolsetRisk = 'network' | 'reads' | 'lasting' | 'runs';

/**
 * Hermes v1.0.0's configurable toolsets (test/fixtures/toolsets.json; tools/toolsets.py) and what
 * each can do from inside a one-shot run. `runs` (commands, code, a desktop, subagents) can do all
 * of the others.
 */
const TOOLSET_RISKS: ReadonlyMap<string, readonly ToolsetRisk[]> = new Map<string, readonly ToolsetRisk[]>([
  ['web', ['network']],
  ['browser', ['network']],
  ['x_search', ['network']],
  ['a2a', ['network']],
  // These send text to an outside service
  ['image_gen', ['network']],
  ['video_gen', ['network']],
  ['tts', ['network']],
  // Fetch a URL or read a local file to look at it (tools/vision_tools.py `_download_image`)
  ['vision', ['network', 'reads']],
  ['video', ['network', 'reads']],
  ['discord', ['network', 'lasting']],
  ['discord_admin', ['network', 'lasting']],
  ['connections', ['network', 'lasting']],
  ['mobile_device', ['network', 'reads', 'lasting']],
  ['file', ['reads', 'lasting']],
  ['session_search', ['reads']],
  ['memory', ['reads', 'lasting']],
  ['skills', ['lasting']],
  ['cronjob', ['lasting']],
  ['kanban', ['lasting']],
  ['terminal', ['runs']],
  ['code_execution', ['runs']],
  ['computer_use', ['runs']],
  ['delegation', ['runs']],
]);

/** Toolsets that can do none of that: a plan list, a question to the operator (stopped anyway). */
const HARMLESS_TOOLSETS: ReadonlySet<string> = new Set(['todo', 'clarify']);

const TOOLSET_NAME_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const MAX_NAMED = 50;

export interface ToolsetReport {
  /** Enabled toolsets, by what they let a batch do. */
  network: string[];
  reads: string[];
  lasting: string[];
  runs: string[];
  /** Enabled toolsets the sidecar does not know (treat them as able to do any of it). */
  unknown: string[];
  /** Every enabled toolset with tools. */
  enabled: string[];
}

/** The enabled toolsets that matter for one-shot runs, by what they can do (pure). */
export function classifyToolsets(toolsets: readonly HermesToolset[]): ToolsetReport {
  const report: ToolsetReport = { network: [], reads: [], lasting: [], runs: [], unknown: [], enabled: [] };
  for (const toolset of toolsets) {
    if (!toolset.enabled || toolset.tools.length === 0) continue;
    // A name from Hermes goes into a log line: a plain one as it is, anything else not at all
    const name = TOOLSET_NAME_RE.test(toolset.name) ? toolset.name : 'a toolset with an unusual name';
    if (report.enabled.length < MAX_NAMED) report.enabled.push(name);
    if (HARMLESS_TOOLSETS.has(toolset.name)) continue;
    const risks = TOOLSET_RISKS.get(toolset.name);
    const into = risks ? risks.map((risk) => report[risk]) : [report.unknown];
    for (const list of into) if (list.length < MAX_NAMED && !list.includes(name)) list.push(name);
  }
  return report;
}

const RISK_WORDS: ReadonlyArray<[keyof ToolsetReport, string]> = [
  ['runs', 'run commands, code or subagents (and so any of the rest)'],
  ['network', 'reach the network'],
  ['reads', 'read files or other conversations'],
  ['lasting', 'write something that lasts'],
  ['unknown', 'do what the sidecar does not know (treat as any of these)'],
];

const MCP_NOTE = 'MCP servers configured in Hermes are not in that list and reach these runs too.';
const NARROW_NOTE = 'Only narrowing platform_toolsets.api_server in Hermes limits this, and it applies to every API run, chat included.';

/** The one warning the sidecar logs at startup with one-shot runs on (pure). */
export function toolsetWarning(toolsets: readonly HermesToolset[] | null): { message: string; fields: Record<string, unknown> } {
  const head = 'one-shot runs (agent) are on: each is a full Hermes agent turn, and one model turn can start a batch of tools before the sidecar stops it';
  if (toolsets === null || toolsets.length === 0) {
    return {
      message: `${head}. The sidecar could not read which toolsets Hermes gives API runs, so it could not check what such a batch can do; with Hermes' defaults it can reach the network, read files and other conversations, and write memories, skills and scheduled jobs. ${NARROW_NOTE}`,
      fields: { toolsets: 'unknown' },
    };
  }
  const report = classifyToolsets(toolsets);
  const parts = RISK_WORDS
    .filter(([key]) => report[key].length > 0)
    .map(([key, words]) => `${words}: ${report[key].join(', ')}`);
  if (parts.length === 0) {
    return {
      message: `${head}. None of the toolsets Hermes enables for API runs (${report.enabled.join(', ') || 'none'}) can reach the network, read files or other conversations, or write something that lasts. ${MCP_NOTE}`,
      fields: { enabled: report.enabled },
    };
  }
  return {
    message: `${head}. Toolsets Hermes enables for API runs that let such a batch ${parts.join('; ')}. ${MCP_NOTE} ${NARROW_NOTE}`,
    fields: Object.fromEntries(RISK_WORDS.map(([key]) => [key, report[key]]).filter(([, list]) => list.length > 0)),
  };
}

/** Read the API platform's toolsets and log the warning; never throws. */
export async function warnAboutToolsets(ctx: Pick<SidecarContext, 'hermes'>, log: Logger, stillOn: () => boolean): Promise<void> {
  let toolsets: HermesToolset[] | null = null;
  try {
    toolsets = await ctx.hermes.skills.toolsets();
  } catch (err) {
    if (!stillOn()) return;
    const { message, fields } = toolsetWarning(null);
    log.warn(message, { ...fields, error: err });
    return;
  }
  if (!stillOn()) return;
  const { message, fields } = toolsetWarning(toolsets);
  log.warn(message, fields);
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
  excludeSession: isThrowaway,
  attach(ctx) {
    let on = true;
    // In the background: startup does not wait on Hermes, and a read that ends after shutdown logs nothing
    void warnAboutToolsets(ctx, ctx.log, () => on);
    const runner = createRunner(ctx, ctx.settings.get(settings).concurrency);
    runners.set(ctx, runner);
    runner.start();
    return async () => {
      on = false;
      runners.delete(ctx);
      await runner.close();
    };
  },
});
