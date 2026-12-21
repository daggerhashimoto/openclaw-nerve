/**
 * Hermes transcript rows → OpenClaw transcript entries, as `chat.history` returns them.
 *
 * Hermes rows (gateway/platforms/api_server.py:2473 `_message_response`) have integer ids and the
 * roles `user`, `assistant` (OpenAI-style `tool_calls`, `reasoning_content`), `tool`
 * (`tool_call_id`, `tool_name`) and `session_meta`. Each visible row becomes one entry:
 *
 * - `user` → `{role: 'user', content: [text]}`, with `idempotencyKey: '<key>:user'` when the row is
 *   the prompt of a send made through the sidecar (src/features/chat/operations/historyPaging.ts
 *   historyRecordsSend);
 * - `assistant` → `{role: 'assistant', content: [thinking?, text?, toolCall...]}`;
 * - `tool` → `{role: 'toolResult', toolCallId, toolName, content: [text], isError}`;
 * - `session_meta`, `system` and rows Hermes hid (`display_kind: 'hidden'`, api_server.py:310, such as
 *   the empty `interrupted` reply after a stop) are not transcript entries. Hermes' canned reply to
 *   an early stop (`failed_turn`) and a steer (`user` with `display_kind: 'steer'`) are.
 *
 * `__openclaw.id` is `h<row id>`, so pages unite and rows dedupe by it. A row of a run the
 * sidecar started carries `__openclaw.runId` (the idempotency key), and the reply that ended the
 * run `runTerminal: true` (loadHistory.ts reads both). Rows written before the sidecar, or by
 * Hermes' own apps, carry none of these, which Nerve treats like an older gateway.
 *
 * Text fields longer than `maxChars` are cut and end in `...(truncated)...`, with
 * `__openclaw.truncated` and reason `display-cap`, as OpenClaw's chat.history does
 * (src/features/chat/operations/oversizedRows.ts); `chat.message.get` reads one whole.
 */
import type { HermesMessageRow } from '../hermes/types.js';

export const CUT_MARKER = '...(truncated)...';

export interface RowBinding {
  /** The run (idempotency key) the row belongs to. */
  runId?: string;
  /** The row is the prompt of this send. */
  promptOf?: string;
  /** The row is the reply that ended its run. */
  terminal?: boolean;
}

export type Bindings = (rowId: number) => RowBinding | null;

export const noBindings: Bindings = () => null;

export interface TranscriptMeta {
  id: string;
  runId?: string;
  runTerminal?: boolean;
  truncated?: boolean;
  reason?: string;
  truncatedField?: string;
}

export interface TranscriptEntry {
  role: 'user' | 'assistant' | 'toolResult';
  content: Array<Record<string, unknown>>;
  timestamp: number;
  __openclaw: TranscriptMeta;
  idempotencyKey?: string;
  stopReason?: string;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
}

export interface MapOptions {
  maxChars: number;
  scrub?: (text: string) => string;
  bindings?: Bindings;
}

export function entryIdOf(rowId: number): string {
  return `h${rowId}`;
}

/** The Hermes row id of an entry id (`h123` → 123), or null. */
export function rowIdOf(entryId: unknown): number | null {
  if (typeof entryId !== 'string') return null;
  const match = /^h([1-9]\d{0,15})$/.exec(entryId);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) ? id : null;
}

/** The text of a Hermes content value: a string, or the text parts of a multi-part list. */
export function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object') {
        const { type, text } = part as { type?: unknown; text?: unknown };
        if (typeof text === 'string') return text;
        if (typeof type === 'string') return `[${type}]`;
      }
      return '';
    }).join('');
  }
  if (content === null || content === undefined) return '';
  try {
    return JSON.stringify(content);
  } catch {
    return '';
  }
}

function cut(text: string, maxChars: number): { text: string; cut: boolean } {
  if (text.length <= maxChars) return { text, cut: false };
  // Never between the two halves of a surrogate pair (an emoji, say)
  let end = maxChars;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: `${text.slice(0, end)}${CUT_MARKER}`, cut: true };
}

const STOP_REASONS: Record<string, string> = { tool_calls: 'toolUse', stop: 'stop', length: 'length' };

function toolArguments(raw: unknown, maxChars: number): { value: Record<string, unknown>; cut: boolean } {
  if (typeof raw !== 'string' || raw.length === 0) return { value: {}, cut: false };
  if (raw.length > maxChars) return { value: { preview: `${raw.slice(0, maxChars)}${CUT_MARKER}` }, cut: true };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { value: parsed as Record<string, unknown>, cut: false };
    return { value: { value: parsed }, cut: false };
  } catch {
    return { value: { raw }, cut: false };
  }
}

/**
 * Whether a tool row's JSON content reports a failure: an `error` (as Hermes tools write it), or
 * a command a stop interrupted (`{"output": "[Command interrupted]", "exit_code": 130}`, as
 * captured from Hermes v1.0.0; its `tool.completed` event said `error: true`).
 */
function toolFailed(text: string): boolean {
  if (!text.startsWith('{')) return false;
  try {
    const parsed = JSON.parse(text) as { error?: unknown; output?: unknown };
    if (parsed.output === '[Command interrupted]') return true;
    return typeof parsed.error === 'string' ? parsed.error.length > 0 : Boolean(parsed.error);
  } catch {
    return false;
  }
}

/** Whether a tool row could be a clarify tool result (a generic row can belong to a clarify call on another page). */
export function mayBeClarifyTool(toolName: string | null | undefined): boolean {
  const name = toolName?.trim();
  return !name || name === 'tool' || name === 'unknown' || name === 'clarify' || name === 'mcp__openclaw__clarify';
}

/** Scrub decoded answers before display limits or page budgeting. A credential can
 * contain JSON escapes, and replacing bytes in serialized JSON can corrupt it. */
export function scrubAnswers(raw: string, scrub: (text: string) => string): string {
  try {
    let changed = false;
    const clean = (value: unknown) => {
      if (typeof value !== 'string') return value;
      const safe = scrub(value);
      if (safe !== value) changed = true;
      return safe;
    };
    const parsed: unknown = JSON.parse(raw, (key, value: unknown) => {
      if (key !== 'user_response') return value;
      return Array.isArray(value) ? value.map(clean) : clean(value);
    });
    return changed ? JSON.stringify(parsed) : raw;
  } catch {
    return scrub(raw);
  }
}

function timestampOf(row: HermesMessageRow): number {
  return typeof row.timestamp === 'number' && Number.isFinite(row.timestamp) ? Math.round(row.timestamp * 1000) : 0;
}

/** One Hermes row as an entry, or null for a row that is not part of the visible transcript. */
export function mapRow(row: HermesMessageRow, options: MapOptions): TranscriptEntry | null {
  if (row.display_kind === 'hidden') return null;
  const binding = options.bindings?.(row.id) ?? null;
  const meta: TranscriptMeta = { id: entryIdOf(row.id) };
  if (binding?.runId) meta.runId = binding.runId;
  const timestamp = timestampOf(row);
  const markCut = () => {
    meta.truncated = true;
    meta.reason = 'display-cap';
  };

  if (row.role === 'user') {
    const text = cut(textOf(row.content), options.maxChars);
    if (text.cut) markCut();
    return {
      role: 'user',
      content: [{ type: 'text', text: text.text }],
      timestamp,
      __openclaw: meta,
      ...(binding?.promptOf ? { idempotencyKey: `${binding.promptOf}:user` } : {}),
    };
  }

  if (row.role === 'assistant') {
    const content: Array<Record<string, unknown>> = [];
    const reasoning = typeof row.reasoning_content === 'string' && row.reasoning_content.trim()
      ? row.reasoning_content
      : typeof row.reasoning === 'string' && row.reasoning.trim() ? row.reasoning : '';
    if (reasoning) {
      const thinking = cut(reasoning, options.maxChars);
      if (thinking.cut) markCut();
      content.push({ type: 'thinking', thinking: thinking.text });
    }
    const text = cut(textOf(row.content), options.maxChars);
    if (text.cut) markCut();
    if (text.text) content.push({ type: 'text', text: text.text });
    for (const call of Array.isArray(row.tool_calls) ? row.tool_calls : []) {
      if (!call || typeof call !== 'object') continue;
      const args = toolArguments(call.function?.arguments, options.maxChars);
      if (args.cut) markCut();
      content.push({
        type: 'toolCall',
        id: typeof call.id === 'string' ? call.id : typeof call.call_id === 'string' ? call.call_id : `h${row.id}-call`,
        name: typeof call.function?.name === 'string' ? call.function.name : 'tool',
        arguments: args.value,
      });
    }
    if (content.length === 0) return null;
    if (binding?.terminal) meta.runTerminal = true;
    const stopReason = typeof row.finish_reason === 'string'
      ? (Object.hasOwn(STOP_REASONS, row.finish_reason) ? STOP_REASONS[row.finish_reason] : row.finish_reason)
      : undefined;
    return {
      role: 'assistant',
      content,
      timestamp,
      __openclaw: meta,
      ...(stopReason ? { stopReason } : {}),
    };
  }

  if (row.role === 'tool') {
    const content = textOf(row.content);
    // A generic result can belong to a clarify call on a different page.
    const raw = mayBeClarifyTool(row.tool_name) && options.scrub ? scrubAnswers(content, options.scrub) : content;
    const text = cut(raw, options.maxChars);
    if (text.cut) {
      markCut();
      meta.truncatedField = 'content';
    }
    return {
      role: 'toolResult',
      toolCallId: typeof row.tool_call_id === 'string' ? row.tool_call_id : `h${row.id}-call`,
      toolName: typeof row.tool_name === 'string' ? row.tool_name : 'tool',
      content: [{ type: 'text', text: text.text }],
      isError: toolFailed(raw),
      timestamp,
      __openclaw: meta,
    };
  }

  // session_meta, system and anything newer Hermes adds: not transcript entries
  return null;
}

/** Map rows in order, dropping the ones that are not entries. */
export function mapRows(rows: readonly HermesMessageRow[], options: MapOptions): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  for (const row of rows) {
    const entry = mapRow(row, options);
    if (entry) out.push(entry);
  }
  return out;
}

/** The plain text of an entry's text blocks. */
export function entryText(entry: TranscriptEntry): string {
  return entry.content
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('');
}
