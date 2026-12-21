/**
 * .env file generator — reads, writes, and backs up .env files.
 */

import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { parse as parseDotenv } from 'dotenv';

/** All supported env config keys. */
export interface EnvConfig {
  GATEWAY_URL?: string;
  GATEWAY_TOKEN?: string;
  AGENT_NAME?: string;
  PORT?: string;
  HOST?: string;
  SSL_PORT?: string;
  OPENAI_API_KEY?: string;
  REPLICATE_API_TOKEN?: string;
  ALLOWED_ORIGINS?: string;
  CSP_CONNECT_EXTRA?: string;
  WS_ALLOWED_HOSTS?: string;
  MEMORY_PATH?: string;
  MEMORY_DIR?: string;
  SESSIONS_DIR?: string;
  FILE_BROWSER_ROOT?: string;
  TTS_CACHE_TTL_MS?: string;
  TTS_CACHE_MAX?: string;
  VITE_PORT?: string;
  // Authentication
  NERVE_AUTH?: string;
  NERVE_PASSWORD_HASH?: string;
  NERVE_SESSION_SECRET?: string;
  NERVE_SESSION_TTL?: string;
}

/** Default values (matching server/lib/config.ts). */
export const DEFAULTS: Record<string, string> = {
  GATEWAY_URL: 'http://127.0.0.1:18789',
  AGENT_NAME: 'Agent',
  PORT: '3080',
  HOST: '127.0.0.1',
  SSL_PORT: '3443',
  TTS_CACHE_TTL_MS: '3600000',
  TTS_CACHE_MAX: '200',
};

/**
 * Keys generateEnvContent can write. Setup owns these: every run rewrites them
 * from the new config, and one it leaves unset is cleared from the file.
 * Every other key in an existing .env is the operator's and is kept as written.
 *
 * This is deliberately not the EnvConfig interface: TTS_CACHE_TTL_MS,
 * TTS_CACHE_MAX and VITE_PORT are listed there but setup never writes them.
 */
export const MANAGED_ENV_KEYS: readonly string[] = [
  'GATEWAY_URL',
  'GATEWAY_TOKEN',
  'AGENT_NAME',
  'PORT',
  'HOST',
  'SSL_PORT',
  'OPENAI_API_KEY',
  'REPLICATE_API_TOKEN',
  'NERVE_AUTH',
  'NERVE_PASSWORD_HASH',
  'NERVE_SESSION_SECRET',
  'NERVE_SESSION_TTL',
  'ALLOWED_ORIGINS',
  'CSP_CONNECT_EXTRA',
  'WS_ALLOWED_HOSTS',
  'MEMORY_PATH',
  'MEMORY_DIR',
  'SESSIONS_DIR',
  'FILE_BROWSER_ROOT',
];

const MANAGED_KEY_SET = new Set(MANAGED_ENV_KEYS);

/** Heading above the keys carried over from the previous .env. */
const PRESERVED_HEADER = '# Preserved from your previous .env (not managed by setup)';

/**
 * One assignment, as dotenv 17 reads it (export prefix, `KEY: value`, quoted
 * values that span lines, inline comments). It is the pattern env_file_value
 * uses in install.sh, with one change: the whitespace after the value stops at
 * the end of the line. dotenv's `\s*` runs on into the next line and its
 * comment group then swallows a comment there, which would cut it off from the
 * key it belongs to. The keys and values found are the same.
 */
const DOTENV_LINE = /(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?[^\S\n]*(?:#.*)?(?:$|$)/mg;

/**
 * `KEY:` followed only by whitespace, once the line is trimmed. dotenv needs
 * whitespace after the colon, so with the spaces trimmed away it takes the
 * newline as that whitespace and reads the next line as the value. Rewriting
 * it as `KEY=` keeps the empty value on its own line.
 */
const EMPTY_COLON_ASSIGNMENT = /^((?:export\s+)?[\w.-]+):\s*$/;

/** The comment lines that sit directly above a key, with no blank line between. */
function commentRunAbove(gap: string): string[] {
  const lines = gap.split('\n');
  lines.pop();
  const run: string[] = [];
  while (lines.length > 0 && lines[lines.length - 1].trim().startsWith('#')) {
    run.unshift(lines.pop()!.trim());
  }
  // Our own heading sits directly above the first kept key on the next run.
  return run.filter((line) => line !== PRESERVED_HEADER);
}

/**
 * The assignments in an existing .env that setup does not manage, each as the
 * raw text it was written with (a multi-line quoted value stays whole), plus
 * any comment directly above it. A key that appears more than once keeps only
 * its last assignment, as dotenv does. Order follows the file. Other comments,
 * blank lines and lines dotenv ignores are dropped.
 */
export function extractUnmanagedEntries(content: string): string[] {
  const text = content.replace(/\r\n?/g, '\n');
  const kept = new Map<string, string>();
  let consumed = 0;
  for (const match of text.matchAll(DOTENV_LINE)) {
    const end = match.index + match[0].length;
    const start = end - match[0].trimStart().length;
    const gap = text.slice(consumed, start);
    consumed = end;
    const key = match[1];
    if (MANAGED_KEY_SET.has(key)) continue;
    kept.delete(key);
    const assignment = match[0].trim().replace(EMPTY_COLON_ASSIGNMENT, '$1=');
    kept.set(key, [...commentRunAbove(gap), assignment].join('\n'));
  }
  return [...kept.values()];
}

function formatEnvValue(key: string, value: string): string {
  if (/[\r\n]/.test(value)) {
    throw new Error(`Invalid .env value for ${key}: newlines are not allowed`);
  }
  if (value === '') return '';
  if (!/[\s#"'`\\]/.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('`')) return `\`${value}\``;
  if (!value.includes('"') && !value.includes('\\n') && !value.includes('\\r')) return `"${value}"`;
  throw new Error(`Invalid .env value for ${key}: cannot safely quote value containing all quote characters`);
}

function formatEnvLine(key: string, value: string): string {
  return `${key}=${formatEnvValue(key, value)}`;
}

/**
 * Generate a clean .env file.
 * Only writes values that differ from defaults (keeps .env minimal).
 * Always writes GATEWAY_TOKEN since it has no default.
 *
 * Pass the text of the .env being replaced to keep what setup does not manage:
 * those entries go after the generated block, under a short heading.
 */
export function generateEnvContent(config: EnvConfig, existingContent = ''): string {
  const lines: string[] = [
    '# Nerve Configuration',
    '# Generated by `npm run setup`',
    `# ${new Date().toISOString()}`,
    '',
  ];

  // Gateway (always written — most important)
  lines.push('# OpenClaw Gateway');
  if (config.GATEWAY_URL && config.GATEWAY_URL !== DEFAULTS.GATEWAY_URL) {
    lines.push(formatEnvLine('GATEWAY_URL', config.GATEWAY_URL));
  }
  lines.push(formatEnvLine('GATEWAY_TOKEN', config.GATEWAY_TOKEN || ''));
  lines.push('');

  // Agent
  if (config.AGENT_NAME && config.AGENT_NAME !== DEFAULTS.AGENT_NAME) {
    lines.push('# Agent');
    lines.push(formatEnvLine('AGENT_NAME', config.AGENT_NAME));
    lines.push('');
  }

  // Server — always write PORT for clarity (even if default)
  const serverLines: string[] = [];
  serverLines.push(formatEnvLine('PORT', config.PORT || DEFAULTS.PORT));
  if (config.HOST && config.HOST !== DEFAULTS.HOST) {
    serverLines.push(formatEnvLine('HOST', config.HOST));
  }
  if (config.SSL_PORT !== undefined) {
    serverLines.push(formatEnvLine('SSL_PORT', config.SSL_PORT));
  }
  lines.push('# Server');
  lines.push(...serverLines);
  lines.push('');

  // API Keys
  const keyLines: string[] = [];
  if (config.OPENAI_API_KEY) keyLines.push(formatEnvLine('OPENAI_API_KEY', config.OPENAI_API_KEY));
  if (config.REPLICATE_API_TOKEN) keyLines.push(formatEnvLine('REPLICATE_API_TOKEN', config.REPLICATE_API_TOKEN));
  if (keyLines.length > 0) {
    lines.push('# API Keys');
    lines.push(...keyLines);
    lines.push('');
  }

  // Authentication
  if (config.NERVE_AUTH === 'true' || config.NERVE_PASSWORD_HASH || config.NERVE_SESSION_SECRET) {
    const authLines: string[] = [];
    authLines.push(formatEnvLine('NERVE_AUTH', config.NERVE_AUTH || 'false'));
    if (config.NERVE_PASSWORD_HASH) authLines.push(formatEnvLine('NERVE_PASSWORD_HASH', config.NERVE_PASSWORD_HASH));
    if (config.NERVE_SESSION_SECRET) authLines.push(formatEnvLine('NERVE_SESSION_SECRET', config.NERVE_SESSION_SECRET));
    if (config.NERVE_SESSION_TTL) authLines.push(formatEnvLine('NERVE_SESSION_TTL', config.NERVE_SESSION_TTL));
    lines.push('# Authentication');
    lines.push(...authLines);
    lines.push('');
  }

  // Advanced
  const advLines: string[] = [];
  if (config.ALLOWED_ORIGINS) advLines.push(formatEnvLine('ALLOWED_ORIGINS', config.ALLOWED_ORIGINS));
  if (config.CSP_CONNECT_EXTRA) advLines.push(formatEnvLine('CSP_CONNECT_EXTRA', config.CSP_CONNECT_EXTRA));
  if (config.WS_ALLOWED_HOSTS) advLines.push(formatEnvLine('WS_ALLOWED_HOSTS', config.WS_ALLOWED_HOSTS));
  if (config.MEMORY_PATH) advLines.push(formatEnvLine('MEMORY_PATH', config.MEMORY_PATH));
  if (config.MEMORY_DIR) advLines.push(formatEnvLine('MEMORY_DIR', config.MEMORY_DIR));
  if (config.SESSIONS_DIR) advLines.push(formatEnvLine('SESSIONS_DIR', config.SESSIONS_DIR));
  if (config.FILE_BROWSER_ROOT) advLines.push(formatEnvLine('FILE_BROWSER_ROOT', config.FILE_BROWSER_ROOT));
  if (advLines.length > 0) {
    lines.push('# Advanced');
    lines.push(...advLines);
    lines.push('');
  }

  // Keys setup does not manage (NERVE_PUBLIC_ORIGIN, TRUSTED_PROXIES, ...)
  const preserved = extractUnmanagedEntries(existingContent);
  if (preserved.length > 0) {
    lines.push(PRESERVED_HEADER);
    lines.push(...preserved);
    lines.push('');
  }

  return lines.join('\n');
}

/** Text of the .env at envPath, or '' when there is none. Other read errors propagate. */
function readExistingEnv(envPath: string): string {
  try {
    return readFileSync(envPath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
}

export interface WriteEnvOptions {
  /**
   * Carry over the keys of an existing .env that setup does not manage.
   * Default true. Pass false to start from nothing ("Start fresh").
   */
  preserveUnmanaged?: boolean;
}

/** Publish secrets without exposing a permissive file, even briefly, or reusing a stale temp. */
function writePrivateFile(destination: string, content: string | Buffer): void {
  const tmpPath = `${destination}.tmp.${randomUUID()}`;
  // Open outside the cleanup block: if exclusive creation fails, the path isn't ours.
  const fd = openSync(tmpPath, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, destination);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch {
      /* preserve the original failure */
    }
    throw err;
  }
}

/**
 * Write .env file atomically.
 * Keys in an existing .env that setup does not manage are kept as written,
 * unless `preserveUnmanaged` is false.
 */
export function writeEnvFile(
  envPath: string,
  config: EnvConfig,
  { preserveUnmanaged = true }: WriteEnvOptions = {},
): void {
  const content = generateEnvContent(config, preserveUnmanaged ? readExistingEnv(envPath) : '');
  writePrivateFile(envPath, content);
}

/**
 * Parse an existing .env file into key-value pairs using dotenv.
 */
export function loadExistingEnv(envPath: string): EnvConfig {
  const content = readFileSync(envPath, 'utf-8');
  const parsed = parseDotenv(content);
  const config: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    // An empty SSL_PORT is meaningful: setup writes it to record HTTPS as
    // explicitly off. Keep it distinct from a missing key, which still means
    // "use the legacy default when certificates exist".
    if (value || key === 'SSL_PORT') {
      config[key] = value;
    }
  }
  return config as EnvConfig;
}

/**
 * Backup existing .env file before overwriting.
 * Uses timestamped backup if .env.backup already exists.
 */
export function backupExistingEnv(envPath: string): string {
  const backupPath = `${envPath}.backup`;
  const destination = existsSync(backupPath)
    ? `${backupPath}.${new Date().toISOString().slice(0, 10)}`
    : backupPath;
  writePrivateFile(destination, readFileSync(envPath));
  return destination;
}

/**
 * Clean up the fixed .env.tmp left by older versions of setup.
 */
export function cleanupTmp(envPath: string): void {
  const tmpPath = envPath + '.tmp';
  try {
    if (existsSync(tmpPath)) {
      unlinkSync(tmpPath);
    }
  } catch {
    // ignore cleanup failures
  }
}
