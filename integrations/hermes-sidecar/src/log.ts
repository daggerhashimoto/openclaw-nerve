/**
 * A small leveled logger that never prints a secret.
 *
 * Every line goes through `redact`: the configured secrets (the Hermes API key and the sidecar
 * token) are replaced wherever they appear, also URL-encoded, and fields whose name says they hold a
 * credential are blanked whatever their value. A log line also has whatever follows `Bearer` or
 * `Basic` replaced, in case an upstream echoes a header back. Lines go to stderr as
 * `[hermes-sidecar] <level> <message> <json>`, one line each: control characters in the message are
 * escaped, so text from a client or from Hermes cannot forge a line.
 *
 * `scrubSecrets` replaces the configured secrets in text and nothing else, and does not cut it: the
 * one to use on text that goes to a client whole (`redact` cuts strings at 4000 characters, which
 * suits a log line, not a reply).
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Field names whose values are credentials, whatever they hold: lower case, without `-` and `_`. */
const SECRET_FIELDS = new Set([
  'authorization', 'proxyauthorization', 'cookie', 'setcookie',
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'bearertoken', 'sessiontoken', 'devicetoken', 'bootstraptoken',
  'apikey', 'xapikey', 'key', 'password', 'passwd', 'secret', 'clientsecret', 'signature', 'privatekey', 'privatekeypem',
]);

function isSecretField(name: string): boolean {
  return SECRET_FIELDS.has(name.toLowerCase().replace(/[-_]/g, ''));
}

const REDACTED = '[redacted]';

/**
 * A credential after an auth scheme, as an echoed `Authorization` header would show it. Sixteen
 * characters at least (the shortest key Hermes and the sidecar accept), so prose ("basic setup") stays.
 */
const AUTH_SCHEME_VALUE = /\b(Bearer|Basic)(\s+)[A-Za-z0-9._~+/=-]{16,}/gi;

/** Each secret, and its URL-encoded form when that differs (a secret in a query string or a path). */
function secretForms(secrets: readonly string[]): string[] {
  const forms = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    forms.add(secret);
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) forms.add(encoded);
  }
  // Longest first, so a secret that contains another is replaced whole
  return [...forms].sort((a, b) => b.length - a.length);
}

/** Control characters (newlines included) as escapes, so one call is one line. */
function oneLine(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, (ch) => (ch === '\n' ? '\\n' : ch === '\r' ? '\\r' : ch === '\t' ? '\\t' : `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`));
}

/** `text` with every configured secret replaced, also URL-encoded; nothing else changed, nothing cut. */
export function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secretForms(secrets)) {
    if (out.includes(secret)) out = out.split(secret).join(REDACTED);
  }
  return out;
}

function maskAuthValues(text: string): string {
  return text.replace(AUTH_SCHEME_VALUE, (_match, scheme: string, space: string) => `${scheme}${space}${REDACTED}`);
}

/** Every secret is replaced in the whole string before it is cut: a cut never leaves part of one. */
function cut(text: string): string {
  return text.length > 4000 ? `${text.slice(0, 4000)}…` : text;
}

/** Walk a value, bounded in depth and size, blanking credential-named fields and cleaning strings. */
function walk(value: unknown, clean: (text: string) => string, depth: number): unknown {
  if (typeof value === 'string') return clean(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= 4) return '[…]';
  if (value instanceof Error) {
    return { name: value.name, message: walk(value.message, clean, depth + 1) };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => walk(item, clean, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).slice(0, 50)) {
    out[key] = isSecretField(key) ? REDACTED : walk(item, clean, depth + 1);
  }
  return out;
}

/**
 * A copy of `value` with every secret replaced: whole values of credential-named fields, and any
 * occurrence of a configured secret inside a string. Depth and size are bounded so a log call can
 * never walk an unbounded structure, and strings are cut at 4000 characters.
 */
export function redact(value: unknown, secrets: readonly string[], depth = 0): unknown {
  return walk(value, (text) => cut(scrubSecrets(text, secrets)), depth);
}

/** `redact`, and for a log line also what follows `Bearer` or `Basic`. */
function redactForLog(value: unknown, secrets: readonly string[]): unknown {
  return walk(value, (text) => cut(maskAuthValues(scrubSecrets(text, secrets))), 0);
}

export interface LoggerOptions {
  level?: LogLevel;
  /** Values that must never appear in a log line. */
  secrets?: readonly string[];
  /** Where lines go; stderr by default. */
  sink?: (line: string) => void;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const threshold = ORDER[options.level ?? 'info'];
  const secrets = (options.secrets ?? []).filter((s) => s.length > 0);
  const sink = options.sink ?? ((line: string) => process.stderr.write(`${line}\n`));
  const emit = (level: LogLevel, message: string, fields?: LogFields) => {
    if (ORDER[level] < threshold) return;
    const text = oneLine(redactForLog(message, secrets) as string);
    const extra = fields ? ` ${JSON.stringify(redactForLog(fields, secrets))}` : '';
    sink(`[hermes-sidecar] ${level} ${text}${extra}`);
  };
  return {
    debug: (message, fields) => emit('debug', message, fields),
    info: (message, fields) => emit('info', message, fields),
    warn: (message, fields) => emit('warn', message, fields),
    error: (message, fields) => emit('error', message, fields),
  };
}

/** A logger that drops everything (tests). */
export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};
