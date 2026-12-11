/**
 * What every tool of the facade shares: the result envelope OpenClaw's tools answer with, the
 * input error that becomes a 400, readers for untrusted tool arguments, and the session rows the
 * tools read through `sessions.list`.
 *
 * A tool result is OpenClaw's `{content: [{type: 'text', text}], details}` (OpenClaw 2026.12.2
 * `jsonResult` / `textResult`). Nerve's server reads either part: `parseGatewayResponse` in
 * server/routes/kanban.ts parses `content[0].text` as JSON first and falls back to `details`, and
 * server/routes/gateway.ts reads `details.sessions` and `details.changedModel`.
 */
import type { SidecarContext } from '../methods/context.js';

export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  details: Record<string, unknown>;
}

/** A result whose text is for people (session_status's status card). */
export function textResult(text: string, details: Record<string, unknown>): ToolResult {
  return { content: [{ type: 'text', text }], details };
}

/** A result whose text is the details as JSON, which is what Nerve parses. */
export function jsonResult(details: Record<string, unknown>): ToolResult {
  return textResult(JSON.stringify(details), details);
}

/**
 * Arguments a tool cannot use: answered 400 `tool_error`, as OpenClaw answers its ToolInputError.
 * The message goes to the caller, so it never holds a secret; values from the caller are cut short.
 */
export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolInputError';
  }
}

export type ToolArgs = Readonly<Record<string, unknown>>;

/** A caller's value, safe and short enough to name in a message. */
export function shown(value: string, max = 80): string {
  const printable = value.replace(/[^\x20-\x7e]/g, '?');
  return printable.length > max ? `${printable.slice(0, max)}…` : printable;
}

function present(args: ToolArgs, name: string): boolean {
  return args[name] !== undefined && args[name] !== null;
}

/** A string argument, trimmed; empty counts as absent, as OpenClaw's readToolStringParam reads it. */
export function stringArg(args: ToolArgs, name: string, options: { maxLength: number; required?: boolean }): string | undefined {
  const value = args[name];
  if (!present(args, name)) {
    if (options.required) throw new ToolInputError(`${name} required`);
    return undefined;
  }
  if (typeof value !== 'string') throw new ToolInputError(`${name} must be a string`);
  const text = value.trim();
  if (!text) {
    if (options.required) throw new ToolInputError(`${name} required`);
    return undefined;
  }
  if (text.length > options.maxLength) throw new ToolInputError(`${name} is longer than ${options.maxLength} characters`);
  return text;
}

/**
 * An integer argument within bounds. OpenClaw's tool readers take a number or a string of digits,
 * so both are taken here; anything else is refused.
 */
export function integerArg(args: ToolArgs, name: string, options: { min: number; max: number }): number | undefined {
  if (!present(args, name)) return undefined;
  const value = args[name];
  const number = typeof value === 'string' && /^-?\d{1,16}$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < options.min || number > options.max) {
    throw new ToolInputError(`${name} must be an integer from ${options.min} to ${options.max}`);
  }
  return number;
}

export function booleanArg(args: ToolArgs, name: string): boolean | undefined {
  if (!present(args, name)) return undefined;
  if (typeof args[name] !== 'boolean') throw new ToolInputError(`${name} must be true or false`);
  return args[name] as boolean;
}

/**
 * Refuse arguments OpenClaw's tool takes but the sidecar cannot honour, by name, rather than
 * answer as if they had been applied. `unless` says when a given value asks for nothing (a default).
 */
export function refuseArgs(tool: string, args: ToolArgs, names: readonly string[], unless: (name: string, value: unknown) => boolean = () => false): void {
  const asked = names.filter((name) => present(args, name) && !unless(name, args[name]));
  if (asked.length > 0) throw new ToolInputError(`${tool}: the Hermes sidecar does not support ${asked.join(', ')}`);
}

// ─── Sessions ────────────────────────────────────────────────────────────────

/**
 * A session key a tool names: `main` is the agent's main conversation (OpenClaw's alias), `current`
 * the session the call runs as; anything else must be a well-formed session key. Throws
 * INVALID_REQUEST through `ctx.keys.check`.
 */
export function targetKey(ctx: SidecarContext, value: string, caller: string): string {
  if (value === 'main') return ctx.keys.mainKey;
  if (value === 'current') return caller;
  return ctx.keys.check(value);
}

export type Row = Readonly<Record<string, unknown>>;

/** The most rows one `sessions.list` answer is read for (the sidecar lists about 200). */
export const MAX_LISTED_ROWS = 2_000;

/**
 * The rows `sessions.list` answers with, each an object with a string `key`. Anything else in the
 * answer is dropped, and at most MAX_LISTED_ROWS are kept: the answer is another group's, so it
 * is read as data, not trusted as a shape.
 */
export async function listRows(ctx: SidecarContext, params: Record<string, unknown>): Promise<Row[]> {
  const answer = await ctx.invoke('sessions.list', params) as { sessions?: unknown } | null;
  const sessions = Array.isArray(answer?.sessions) ? answer.sessions : [];
  const rows: Row[] = [];
  for (const entry of sessions) {
    if (rows.length >= MAX_LISTED_ROWS) break;
    if (entry && typeof entry === 'object' && !Array.isArray(entry) && typeof (entry as Row).key === 'string') rows.push(entry as Row);
  }
  return rows;
}

export function str(row: Row, name: string): string | undefined {
  const value = row[name];
  return typeof value === 'string' && value ? value : undefined;
}

export function num(row: Row, name: string): number | undefined {
  const value = row[name];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** A row's model as Nerve names it, `<provider>/<model>`; the bare id when no provider is known. */
export function modelRefOf(row: Row | null | undefined): string | undefined {
  if (!row) return undefined;
  const model = str(row, 'model');
  if (!model) return undefined;
  const provider = str(row, 'modelProvider');
  return provider ? `${provider}/${model}` : model;
}

/** The run outcomes a session row may report (`SessionRow.status` in the published schema). */
export const RUN_STATUSES: ReadonlySet<string> = new Set(['queued', 'running', 'done', 'failed', 'interrupted', 'killed', 'timeout']);

/** The run status a row reports: its `status` when it is one the schema knows, `running` when it says a run is going. */
export function runStatusOf(row: Row): string | undefined {
  const status = str(row, 'status');
  if (status && RUN_STATUSES.has(status)) return status;
  return row.hasActiveRun === true ? 'running' : undefined;
}
