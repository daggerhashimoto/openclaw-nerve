/**
 * Skills API Routes
 *
 * GET /api/skills - List an agent's skills.
 *
 * On this host's OpenClaw the listing runs `openclaw skills list --json --agent <id>`, as it always
 * has (that command asks its gateway's `skills.status` itself). A remote gateway, or a loopback
 * gateway on another port than this host's OpenClaw config names, never falls back to this host's
 * CLI: it answers from its own `skills.status`, or "not available on this gateway" when it listed
 * its methods without it. With no CLI here, the gateway's `skills.status` is asked when listed.
 */

import { Hono, type Context } from 'hono';
import fs from 'node:fs/promises';
import os from 'node:os';
import { execFile, type ExecFileException } from 'node:child_process';
import { dirname, join } from 'node:path';
import { rateLimitGeneral } from '../middleware/rate-limit.js';
import { resolveOpenclawBin } from '../lib/openclaw-bin.js';
import { InvalidAgentIdError, normalizeAgentId, resolveAgentWorkspace } from '../lib/agent-workspace.js';
import { config } from '../lib/config.js';
import { gatewayLacks, gatewayLists, gatewayUnsupportedRead, unsupportedRequirement } from '../lib/gateway-support.js';
import { gatewayRpcCall } from '../lib/gateway-rpc.js';
import { getLocalOpenClawGatewayPort } from '../lib/openclaw-config.js';

const app = new Hono();

const SKILLS_TIMEOUT_MS = 15_000;
const OPENCLAW_CONFIG_FILENAME = 'openclaw.json';

/** Ensure PATH includes the directory of the current Node binary (for #!/usr/bin/env node shims under systemd) */
const nodeDir = dirname(process.execPath);
const enrichedEnv = { ...process.env, PATH: `${nodeDir}:${process.env.PATH || ''}` };

interface SkillMissing {
  bins?: string[];
  anyBins?: string[];
  env?: string[];
  config?: string[];
  os?: string[];
}

interface RawSkill {
  name: string;
  description: string;
  emoji: string;
  eligible: boolean;
  disabled: boolean;
  blockedByAllowlist: boolean;
  source: string;
  bundled: boolean;
  homepage?: string;
  missing?: SkillMissing;
}

interface SkillsOutput {
  workspaceDir?: string;
  managedSkillsDir?: string;
  skills?: RawSkill[];
}

class SkillsRouteError extends Error {
  /** The CLI's full stderr, kept for failures that need more than the first line. */
  readonly stderr: string;

  constructor(message: string, stderr = '') {
    super(message);
    this.name = 'SkillsRouteError';
    this.stderr = stderr;
  }
}

function extractJsonPayload(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new SkillsRouteError('openclaw skills list returned empty output');
  }

  // Normal case: pure JSON output.
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to prelude-tolerant parsing.
  }

  // OpenClaw can print warnings before JSON.
  // Try parsing from each possible JSON structure start ({ or [).
  const startIndices: number[] = [];
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '{' || ch === '[') {
      startIndices.push(i);
    }
  }

  for (const start of startIndices) {
    const candidate = trimmed.slice(start).trim();
    try {
      return JSON.parse(candidate);
    } catch {
      // Keep scanning for the next JSON structure start.
    }
  }

  throw new SkillsRouteError('Failed to parse openclaw skills output as JSON');
}

function parseSkillsOutput(stdout: string): RawSkill[] {
  return readSkillsPayload(extractJsonPayload(stdout));
}

/** The skills of a status report: the CLI's JSON, or a gateway's `skills.status` answer (same shape). */
function readSkillsPayload(parsed: unknown): RawSkill[] {
  if (Array.isArray(parsed)) {
    return parsed as RawSkill[];
  }

  if (parsed && typeof parsed === 'object' && Array.isArray((parsed as SkillsOutput).skills)) {
    return (parsed as SkillsOutput).skills as RawSkill[];
  }

  throw new SkillsRouteError('Invalid openclaw skills payload: missing skills array');
}

const CLI_NOT_FOUND = 'openclaw CLI not found in PATH';

function formatExecError(err: ExecFileException, stderr: string, commandLabel: string): string {
  if (err.code === 'ENOENT') {
    return CLI_NOT_FOUND;
  }

  if (err.killed && err.signal === 'SIGTERM') {
    return `${commandLabel} timed out after ${SKILLS_TIMEOUT_MS}ms`;
  }

  const stderrLine = stderr.trim().split('\n').find(Boolean);
  if (stderrLine) {
    return `${commandLabel} failed: ${stderrLine}`;
  }

  return `${commandLabel} failed: ${err.message}`;
}

function execOpenclawCommand(
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const openclawBin = resolveOpenclawBin();
    execFile(openclawBin, args, {
      timeout: SKILLS_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      env: opts.env ?? enrichedEnv,
      cwd: opts.cwd,
    }, (err, stdout, stderr) => {
      if (err) {
        const label = `openclaw ${args.join(' ')}`;
        return reject(new SkillsRouteError(formatExecError(err, stderr, label), stderr));
      }
      return resolve({ stdout, stderr });
    });
  });
}

function getActiveOpenclawConfigPath(): string {
  const envPath = process.env.OPENCLAW_CONFIG_PATH?.trim();
  if (envPath) {
    return envPath;
  }
  return join(config.home, '.openclaw', OPENCLAW_CONFIG_FILENAME);
}

async function createScopedOpenclawEnv(workspaceRoot: string): Promise<{
  env: NodeJS.ProcessEnv;
  cleanup: () => Promise<void>;
}> {
  const tempDir = await fs.mkdtemp(join(os.tmpdir(), 'nerve-skills-'));
  const tempConfigPath = join(tempDir, OPENCLAW_CONFIG_FILENAME);

  try {
    await fs.copyFile(getActiveOpenclawConfigPath(), tempConfigPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      await fs.writeFile(tempConfigPath, '{}\n', 'utf-8');
    } else {
      await fs.rm(tempDir, { recursive: true, force: true });
      throw err;
    }
  }

  const scopedEnv = {
    ...enrichedEnv,
    OPENCLAW_CONFIG_PATH: tempConfigPath,
  };

  try {
    await execOpenclawCommand(['config', 'set', 'agents.defaults.workspace', workspaceRoot], {
      env: scopedEnv,
    });
  } catch (err) {
    await fs.rm(tempDir, { recursive: true, force: true });
    throw err;
  }

  return {
    env: scopedEnv,
    cleanup: async () => {
      await fs.rm(tempDir, { recursive: true, force: true });
    },
  };
}

async function resolveWorkspaceCwd(workspaceRoot: string): Promise<string | undefined> {
  try {
    await fs.access(workspaceRoot);
    return workspaceRoot;
  } catch {
    return undefined;
  }
}

/**
 * Older OpenClaw CLIs pick the agent from the working directory and the config's
 * default workspace. Point a temporary config at the agent's workspace and run
 * from there. Only used when the CLI rejects `--agent`.
 */
async function execOpenclawSkillsByWorkspace(agentId: string): Promise<RawSkill[]> {
  const workspace = resolveAgentWorkspace(agentId);
  const scoped = await createScopedOpenclawEnv(workspace.workspaceRoot);

  try {
    const { stdout, stderr } = await execOpenclawCommand(['skills', 'list', '--json'], {
      env: scoped.env,
      cwd: await resolveWorkspaceCwd(workspace.workspaceRoot),
    });
    const payload = stdout.trim() ? stdout : stderr;
    return parseSkillsOutput(payload);
  } finally {
    await scoped.cleanup();
  }
}

/** True when the CLI is too old to know `skills list --agent`. */
function isUnknownAgentOption(err: unknown): boolean {
  return err instanceof SkillsRouteError && /unknown option/i.test(err.stderr);
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Whether the gateway Nerve connects to is surely not this host's OpenClaw: either it is on a
 * non-loopback host (remote gateway), or it is on loopback on another port than the one this
 * host's OpenClaw config names. A loopback gateway when this host's OpenClaw port cannot be
 * determined (for example a named profile) is left to the local CLI path.
 */
function isRemoteOrOtherLocalGateway(): boolean {
  let url: URL;
  try {
    url = new URL(config.gatewayUrl);
  } catch {
    return false;
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) return true;
  const localPort = getLocalOpenClawGatewayPort();
  if (localPort === null) return false;
  const port = Number(url.port) || (url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80);
  return port !== localPort;
}

/** The connected gateway's own skill status for an agent. */
async function gatewaySkills(agentId?: string): Promise<RawSkill[]> {
  const id = normalizeAgentId(agentId);
  return readSkillsPayload(await gatewayRpcCall('skills.status', { agentId: id }, SKILLS_TIMEOUT_MS));
}

async function execOpenclawSkills(agentId?: string): Promise<RawSkill[]> {
  const id = normalizeAgentId(agentId);

  try {
    const { stdout, stderr } = await execOpenclawCommand(['skills', 'list', '--json', '--agent', id]);
    const payload = stdout.trim() ? stdout : stderr;
    return parseSkillsOutput(payload);
  } catch (err) {
    if (!isUnknownAgentOption(err)) throw err;
    return execOpenclawSkillsByWorkspace(id);
  }
}

/** The gateway's own listing, as the route answers it. */
async function answerFromGateway(c: Context, agentId: string | undefined) {
  try {
    return c.json({ ok: true, skills: await gatewaySkills(agentId) });
  } catch (err) {
    if (err instanceof InvalidAgentIdError) return c.json({ ok: false, error: err.message }, 400);
    const missing = unsupportedRequirement(err);
    if (missing) return gatewayUnsupportedRead(c, missing, { skills: [] });
    const message = err instanceof Error ? err.message : 'Failed to list skills';
    console.error('[skills] gateway skills.status error:', message);
    return c.json({ ok: false, error: message }, 502);
  }
}

app.get('/api/skills', rateLimitGeneral, async (c) => {
  const agentId = c.req.query('agentId');
  // A remote gateway or another gateway on this host must never fall back to this host's local
  // OpenClaw CLI, which would leak the wrong machine's or wrong gateway's skills.
  if (isRemoteOrOtherLocalGateway()) {
    if (await gatewayLists('skills.status')) return answerFromGateway(c, agentId);
    if (await gatewayLacks('skills.status')) return gatewayUnsupportedRead(c, 'skills.status', { skills: [] });
    return answerFromGateway(c, agentId);
  }
  try {
    const skills = await execOpenclawSkills(agentId);
    return c.json({ ok: true, skills });
  } catch (err) {
    if (err instanceof InvalidAgentIdError) {
      return c.json({ ok: false, error: err.message }, 400);
    }

    const message = err instanceof Error ? err.message : 'Failed to list skills';
    // No OpenClaw CLI on this host: the connected gateway's own skills.status when it lists it, and
    // "not available" when it lists its methods without it. Only this path asks the gateway,
    // connecting first if Nerve has not yet.
    if (message === CLI_NOT_FOUND) {
      if (await gatewayLists('skills.status')) return answerFromGateway(c, agentId);
      if (await gatewayLacks('skills.status')) return gatewayUnsupportedRead(c, 'openclaw-cli', { skills: [] });
    }
    console.error('[skills] list error:', message);
    return c.json({ ok: false, error: message }, 502);
  }
});

export default app;
