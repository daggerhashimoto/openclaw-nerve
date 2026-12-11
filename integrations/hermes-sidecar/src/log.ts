/**
 * A small leveled logger that never prints a secret.
 *
 * Every line goes through `redact`: the configured secrets (the Hermes API key and the sidecar
 * token) are replaced wherever they appear, and fields whose name says they hold a credential are
 * blanked whatever their value. Lines go to stderr as `[hermes-sidecar] <level> <message> <json>`.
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

/** Field names whose values are credentials, whatever they hold. */
const SECRET_FIELD = /^(authorization|token|apikey|api_key|key|password|secret|signature|privatekey)$/i;

const REDACTED = '[redacted]';

/**
 * A copy of `value` with every secret replaced: whole values of credential-named fields, and any
 * occurrence of a configured secret inside a string. Depth and size are bounded so a log call can
 * never walk an unbounded structure.
 */
export function redact(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (typeof value === 'string') {
    // Every secret is replaced in the whole string before it is cut: a cut never leaves part of one
    let out = value;
    for (const secret of secrets) {
      if (secret && out.includes(secret)) out = out.split(secret).join(REDACTED);
    }
    return out.length > 4000 ? `${out.slice(0, 4000)}…` : out;
  }
  if (value === null || typeof value !== 'object') return value;
  if (depth >= 4) return '[…]';
  if (value instanceof Error) {
    return { name: value.name, message: redact(value.message, secrets, depth + 1) };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redact(item, secrets, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).slice(0, 50)) {
    out[key] = SECRET_FIELD.test(key) ? REDACTED : redact(item, secrets, depth + 1);
  }
  return out;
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
    const text = redact(message, secrets) as string;
    const extra = fields ? ` ${JSON.stringify(redact(fields, secrets))}` : '';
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
