/**
 * Environment configuration, parsed and validated once at startup.
 *
 * Every problem is collected and reported together. An error names the variable and what is
 * wrong with it, never the value: two of these variables are credentials.
 */
import os from 'node:os';
import path from 'node:path';
import type { LogLevel } from './log.js';
import { isLoopbackAddress } from './protocol/peers.js';

export interface SidecarConfig {
  /** Base URL of the Hermes API server (a `/p/<profile>` prefix is kept). */
  hermesUrl: URL;
  /** Bearer key for Hermes. Stays in this process: never sent to a client, logged or stored. */
  hermesApiKey: string;
  host: string;
  port: number;
  /** What Nerve sends as GATEWAY_TOKEN. */
  token: string;
  stateDir: string;
  agentId: string;
  logLevel: LogLevel;
  /** A JSONL log of every frame in and out (credentials redacted), for debugging; null when off. */
  frameLog: string | null;
  /** Deadline for one Hermes HTTP request (not for an event stream). */
  hermesTimeoutMs: number;
}

export class ConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

export const DEFAULTS = {
  hermesUrl: 'http://127.0.0.1:8642',
  host: '127.0.0.1',
  port: 18791,
  agentId: 'hermes',
  hermesTimeoutMs: 15_000,
} as const;

/** The shortest sidecar token accepted: it guards a key that can run shell commands. */
export const MIN_TOKEN_LENGTH = 16;
/** The longest token a client may send on connect (protocol/handshake.ts): the configured one must fit. */
export const MAX_TOKEN_LENGTH = 4096;

const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const LOG_LEVELS = new Set<LogLevel>(['debug', 'info', 'warn', 'error']);
const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

/**
 * Whether a bind host is the local machine only: `localhost`, or an address in 127.0.0.0/8 or ::1
 * (written any valid way, IPv4-mapped included). Any other name could resolve anywhere, so it is
 * not taken for loopback.
 */
export function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
  return bare === 'localhost' || isLoopbackAddress(bare);
}

function flag(value: string | undefined): boolean {
  return value !== undefined && TRUE_VALUES.has(value.trim().toLowerCase());
}

function expandHome(dir: string, home: string): string {
  if (dir === '~') return home;
  if (dir.startsWith('~/')) return path.join(home, dir.slice(2));
  return dir;
}

export function parseConfig(
  env: Readonly<Record<string, string | undefined>>,
  options: { homedir?: string } = {},
): SidecarConfig {
  const problems: string[] = [];
  const home = options.homedir ?? os.homedir();
  const text = (name: string) => {
    const value = env[name];
    return value === undefined ? undefined : value.trim();
  };

  let hermesUrl = new URL(DEFAULTS.hermesUrl);
  const rawUrl = text('HERMES_URL');
  if (rawUrl) {
    try {
      hermesUrl = new URL(rawUrl);
      if (hermesUrl.protocol !== 'http:' && hermesUrl.protocol !== 'https:') {
        problems.push('HERMES_URL must be an http:// or https:// URL');
      } else if (hermesUrl.username || hermesUrl.password) {
        problems.push('HERMES_URL must not carry credentials; set HERMES_API_KEY instead');
      } else if (hermesUrl.search || hermesUrl.hash) {
        problems.push('HERMES_URL must not have a query string or fragment');
      } else if (
        hermesUrl.protocol === 'http:'
        && !isLoopbackHost(hermesUrl.hostname)
        && !flag(env.HERMES_SIDECAR_ALLOW_INSECURE_HERMES)
      ) {
        problems.push('HERMES_URL uses plain http to a non-loopback host, which would send the Hermes key in clear text; use https, or set HERMES_SIDECAR_ALLOW_INSECURE_HERMES=1 on a network you trust');
      }
    } catch {
      problems.push('HERMES_URL is not a valid URL');
    }
  }

  const hermesApiKey = env.HERMES_API_KEY ?? '';
  if (!hermesApiKey.trim()) problems.push('HERMES_API_KEY is required (the API_SERVER_KEY of the Hermes API server)');
  else if (/[\r\n]/.test(hermesApiKey)) problems.push('HERMES_API_KEY must be a single line');

  const token = env.HERMES_SIDECAR_TOKEN ?? '';
  if (!token) problems.push('HERMES_SIDECAR_TOKEN is required (Nerve sends it as GATEWAY_TOKEN)');
  else if (token.length < MIN_TOKEN_LENGTH) problems.push(`HERMES_SIDECAR_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters (try: openssl rand -hex 32)`);
  else if (token.length > MAX_TOKEN_LENGTH) problems.push(`HERMES_SIDECAR_TOKEN must be at most ${MAX_TOKEN_LENGTH} characters`);
  else if (token === hermesApiKey) problems.push('HERMES_SIDECAR_TOKEN must differ from HERMES_API_KEY: Nerve must never hold the Hermes key');

  // An IPv6 address may come in brackets ([::1]); listen() takes it bare, the URL adds them back
  const host = (text('HERMES_SIDECAR_HOST') || DEFAULTS.host).replace(/^\[(.*)\]$/, '$1');
  if (!isLoopbackHost(host) && !flag(env.HERMES_SIDECAR_ALLOW_NON_LOOPBACK)) {
    problems.push('HERMES_SIDECAR_HOST is not a loopback address; the sidecar fronts a key that can run shell commands, so set HERMES_SIDECAR_ALLOW_NON_LOOPBACK=1 to bind it anyway (and list the peers that may connect in HERMES_SIDECAR_ALLOWED_PEERS: only loopback peers are let in otherwise)');
  }

  let port: number = DEFAULTS.port;
  const rawPort = text('HERMES_SIDECAR_PORT');
  if (rawPort) {
    port = Number(rawPort);
    if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 0 || port > 65535) {
      problems.push('HERMES_SIDECAR_PORT must be an integer from 0 to 65535');
    }
  }

  const stateDir = expandHome(text('HERMES_SIDECAR_STATE_DIR') || '~/.nerve/hermes-sidecar', home);
  if (!path.isAbsolute(stateDir)) {
    problems.push('HERMES_SIDECAR_STATE_DIR must be an absolute path or start with ~/. For an existing store, use the full path to the directory containing state.json');
  }

  const agentId = text('HERMES_SIDECAR_AGENT_ID') || DEFAULTS.agentId;
  if (!AGENT_ID_RE.test(agentId)) {
    problems.push('HERMES_SIDECAR_AGENT_ID must be 1-64 lowercase letters, digits, "-" or "_", starting with a letter or digit');
  }

  const rawLevel = (text('HERMES_SIDECAR_LOG_LEVEL') || 'info').toLowerCase() as LogLevel;
  if (!LOG_LEVELS.has(rawLevel)) problems.push('HERMES_SIDECAR_LOG_LEVEL must be one of debug, info, warn, error');

  const rawFrameLog = text('HERMES_SIDECAR_FRAME_LOG');
  const frameLog = rawFrameLog ? path.resolve(expandHome(rawFrameLog, home)) : null;

  let hermesTimeoutMs: number = DEFAULTS.hermesTimeoutMs;
  const rawTimeout = text('HERMES_SIDECAR_HERMES_TIMEOUT_MS');
  if (rawTimeout) {
    hermesTimeoutMs = Number(rawTimeout);
    if (!/^\d+$/.test(rawTimeout) || hermesTimeoutMs < 100 || hermesTimeoutMs > 600_000) {
      problems.push('HERMES_SIDECAR_HERMES_TIMEOUT_MS must be an integer from 100 to 600000');
    }
  }

  if (problems.length > 0) throw new ConfigError(problems);
  return {
    hermesUrl,
    hermesApiKey,
    host,
    port,
    token,
    stateDir: path.resolve(stateDir),
    agentId,
    logLevel: rawLevel,
    frameLog,
    hermesTimeoutMs,
  };
}
