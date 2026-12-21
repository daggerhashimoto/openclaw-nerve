/**
 * The agent's workspace files: `agents.files.list`, `agents.files.get`, `agents.files.set`, over a
 * fixed allow-list of Hermes' own files (workspace/files.ts): `SOUL.md` (its persona), `MEMORY.md`
 * and `USER.md` (its memory and the user profile, shown and merged as workspace/memoryFormat.ts says).
 * Nerve's config panel, file browser and Memory panel use them for a workspace that is not on
 * Nerve's host (server/routes/workspace.ts, file-browser.ts, memories.ts through
 * server/lib/gateway-rpc.ts gatewayFilesList/Get/Set).
 *
 * Hermes' API has no route for these files (gateway/platforms/api_server.py:323-331 and the routes
 * it lists), so the sidecar reads them from Hermes' home on disk: the group runs only when
 * HERMES_SIDECAR_HERMES_HOME names a home it can read (hermes/home.ts), and the startup log says
 * why when it does not.
 *
 * Shapes: AgentsFiles{List,Get,Set}{Params,Result} in @openclaw/gateway-protocol 2026.12.2, as
 * OpenClaw's own handler answers them (unsupported file, unsafe file, `expectedHash` conflicts).
 * Scopes come from the manifest: read for list and get, admin for set.
 */
import { checkHermesHome, hermesHomeSettings, notAHermesHome } from '../hermes/home.js';
import { ErrorCodes, invalidRequest, MethodError } from '../protocol/frames.js';
import { optionalBoolean, optionalString, requiredString } from '../protocol/params.js';
import { defineSettings } from '../settings.js';
import { probePython, pythonLocker } from '../workspace/lock.js';
import { HermesWorkspace } from '../workspace/service.js';
import { defineGroup, type Handler, type SidecarContext } from './context.js';

export const settings = defineSettings('workspace', (read) => ({
  /** The Python that holds Hermes' memory lock (workspace/lock.ts): a program name on PATH or an absolute path. */
  python: read.string('HERMES_SIDECAR_WORKSPACE_PYTHON', {
    default: 'python3',
    maxLength: 4096,
    pattern: /^(?:\/[^\0\r\n]+|[A-Za-z0-9._+-]{1,64})$/,
    patternHint: 'must be a program name or an absolute path',
  })!,
  /** Hermes' memory char limits (`memory.memory_char_limit` and `memory.user_char_limit` in its config.yaml). */
  memoryCharLimit: read.integer('HERMES_SIDECAR_WORKSPACE_MEMORY_CHAR_LIMIT', { default: 2200, min: 1, max: 1_000_000 }),
  userCharLimit: read.integer('HERMES_SIDECAR_WORKSPACE_USER_CHAR_LIMIT', { default: 1375, min: 1, max: 1_000_000 }),
  lockTimeoutMs: read.integer('HERMES_SIDECAR_WORKSPACE_LOCK_TIMEOUT_MS', { default: 10_000, min: 100, max: 120_000 }),
}));

interface Running {
  root: string;
  workspace: HermesWorkspace | null;
}

/** What `enabled` found, for `attach` and the handlers of the same sidecar. */
const running = new WeakMap<SidecarContext, Running>();

/** Nerve names the default agent `main` (server/lib/agent-workspace.ts normalizeAgentId); this sidecar fronts one. */
function checkAgent(params: Readonly<Record<string, unknown>>, ctx: SidecarContext): void {
  const agentId = requiredString(params, 'agentId', { maxLength: 200 });
  if (agentId !== ctx.agentId && agentId !== 'main') throw invalidRequest(`unknown agent id: ${agentId.slice(0, 64)}`);
}

function workspaceOf(ctx: SidecarContext): { root: string; workspace: HermesWorkspace } {
  const state = running.get(ctx);
  if (!state?.workspace) throw new MethodError(ErrorCodes.UNAVAILABLE, 'workspace files are not available');
  return { root: state.root, workspace: state.workspace };
}

const MAX_NAME = 256;
const HASH = /^[a-fA-F0-9]{64}$/;

/**
 * The memory entries each connection last read, by file: what its next write of that file is
 * merged against (workspace/memoryFormat.ts mergeEntries). Two files at most per connection.
 */
function lastRead(call: Parameters<Handler>[2]): Map<string, string[]> | null {
  return call.connection ? call.connection.data('workspace', () => new Map<string, string[]>()) : null;
}

const list: Handler = async (params, ctx) => {
  checkAgent(params, ctx);
  const { root, workspace } = workspaceOf(ctx);
  return { agentId: ctx.agentId, workspace: root, files: await workspace.list() };
};

const get: Handler = async (params, ctx, call) => {
  checkAgent(params, ctx);
  const name = requiredString(params, 'name', { maxLength: MAX_NAME });
  const { root, workspace } = workspaceOf(ctx);
  const read = await workspace.get(name);
  if (read.entries) lastRead(call)?.set(read.entry.name, read.entries);
  return { agentId: ctx.agentId, workspace: root, file: read.entry };
};

const set: Handler = async (params, ctx, call) => {
  checkAgent(params, ctx);
  const name = requiredString(params, 'name', { maxLength: MAX_NAME });
  if (typeof params.content !== 'string') throw invalidRequest('content is required');
  const content = params.content;
  const expectedWorkspace = optionalString(params, 'expectedWorkspace', { maxLength: 4096 });
  const expectedHash = optionalString(params, 'expectedHash', { maxLength: 64 });
  const expectedMissing = optionalBoolean(params, 'expectedMissing');
  if (expectedHash !== undefined && !HASH.test(expectedHash)) throw invalidRequest('expectedHash must be 64 hex characters');
  if (expectedMissing === false) throw invalidRequest('expectedMissing can only be true');
  if (expectedHash !== undefined && expectedMissing) throw invalidRequest('expectedHash and expectedMissing cannot be sent together');
  const { root, workspace } = workspaceOf(ctx);
  if (expectedWorkspace !== undefined && expectedWorkspace !== root) {
    const file = name.trim().slice(0, 64);
    throw new MethodError(ErrorCodes.INVALID_REQUEST,
      `Agent workspace changed since "${file}" was read. Your draft is preserved. Reload to use the current workspace file, or Overwrite to save this draft there.`,
      { details: { type: 'agent_file_conflict', name: file } });
  }
  const reads = lastRead(call);
  const written = await workspace.set(name, content, {
    base: reads?.get(name.trim()) ?? null,
    ...(expectedHash !== undefined ? { expectedHash } : {}),
    ...(expectedMissing ? { expectedMissing: true } : {}),
  });
  // What this connection wrote is what it has now read
  if (written.entries) reads?.set(written.entry.name, written.entries);
  return { ok: true, agentId: ctx.agentId, workspace: root, file: written.entry };
};

export const group = defineGroup({
  name: 'workspace',
  settings,
  handlers: {
    'agents.files.list': list,
    'agents.files.get': get,
    'agents.files.set': set,
  },
  async enabled(ctx) {
    const home = await checkHermesHome(ctx.settings.get(hermesHomeSettings).home);
    const why = home.ok ? await notAHermesHome(home.root) : home.reason;
    if (why) {
      ctx.log.info('workspace files are off', { reason: `${why}; set it to Hermes' home on this machine to show Hermes' SOUL.md and memory in Nerve` });
      return false;
    }
    const own = ctx.settings.get(settings);
    if (!(await probePython(own.python))) {
      ctx.log.warn('workspace files are on, but memory writes will be refused: the Python that holds Hermes\' memory lock does not run (HERMES_SIDECAR_WORKSPACE_PYTHON)');
    }
    running.set(ctx, { root: (home as { ok: true; root: string }).root, workspace: null });
    return true;
  },
  attach(ctx) {
    const state = running.get(ctx);
    if (!state) return;
    const own = ctx.settings.get(settings);
    const workspace = new HermesWorkspace({
      root: state.root,
      locker: pythonLocker(own.python),
      limits: { memoryChars: own.memoryCharLimit, userChars: own.userCharLimit },
      lockTimeoutMs: own.lockTimeoutMs,
    });
    state.workspace = workspace;
    return () => {
      workspace.close();
      running.delete(ctx);
    };
  },
});

/** The running workspace of a sidecar, for the `memory_store` tool (workspace/memoryStoreTool.ts); null when off. */
export function workspaceFor(ctx: SidecarContext): HermesWorkspace | null {
  return running.get(ctx)?.workspace ?? null;
}
