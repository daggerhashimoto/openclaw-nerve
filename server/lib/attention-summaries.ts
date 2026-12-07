/**
 * "What happened" summaries of agent threads for the Attention board.
 *
 * A summary is a one-shot model run (`agent` with `modelRun: true` and `promptMode: 'none'`)
 * in a throwaway explicit session, so nothing is added to the summarized thread. The model is
 * `NERVE_ATTENTION_SUMMARY_MODEL` (`provider/model`), or the thread's agent default when unset.
 *
 * Each thread is read with `chat.history` on every request; its fingerprint is the id of the
 * newest user or assistant text message. Every answer read from the history also says who spoke
 * last and when; that is read fresh each time, never cached. The same model run that writes the
 * summary also judges the ask: the question the agent's newest message puts to the operator, in
 * one sentence, or none (see {@link buildPrompt} and {@link parseSummaryOutput}). Both are cached
 * together under the fingerprint, and an answer is `judged` only when its cached entry is for the
 * newest message, so a stale ask never stands for a new message. A cached summary for that
 * fingerprint is returned as is. Otherwise a generation is queued (one per thread at a time, at
 * most two at once) and the caller gets `pending` with the previous text, if any, until it lands.
 * A failed or timed-out generation is recorded and retried only after a back-off, not on every
 * poll.
 *
 * Ready summaries live in memory and in `${NERVE_DATA_DIR:-~/.nerve}/attention/summaries.json`.
 * @module
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type SummaryStatus = 'ready' | 'pending' | 'error' | 'empty';

export interface SummaryResult {
  status: SummaryStatus;
  text?: string;
  updatedAt?: number;
  /** Who wrote the newest text message: the operator (user) or the agent (assistant). */
  lastSpeaker?: 'operator' | 'agent';
  /** When that message was written, in ms, when the history says. */
  lastAt?: number;
  /**
   * The summary and ask were written for the thread's newest message. Without it the text may be
   * older than the thread, and no ask can be read from it.
   */
  judged?: boolean;
  /** When judged and the agent spoke last: the question it put to the operator, in one sentence. */
  ask?: string;
}

export type RpcCall = (
  method: string,
  params: Record<string, unknown>,
  timeoutMs?: number,
  options?: { expectFinal?: boolean },
) => Promise<unknown>;

export interface AttentionSummariesOptions {
  rpc: RpcCall;
  /** Where ready summaries are persisted; omit to keep them in memory only. */
  filePath?: string;
  /** `provider/model` for the run, read at each generation. Empty means the agent's default. */
  model?: () => string | undefined;
  now?: () => number;
  timeoutMs?: number;
  /** After a failure the thread is not tried again for this long. */
  retryMs?: number;
  /** A thread that keeps changing is summarized again at most this often. */
  minIntervalMs?: number;
  concurrency?: number;
  historyTimeoutMs?: number;
  historyConcurrency?: number;
}

export interface AttentionSummaries {
  get: (sessionKeys: string[]) => Promise<Record<string, SummaryResult>>;
  /** Resolves once nothing is queued or running (tests). */
  whenIdle: () => Promise<void>;
}

export const HISTORY_LIMIT = 40;
export const SUMMARY_TIMEOUT_MS = 90_000;
export const SUMMARY_RETRY_MS = 5 * 60_000;
export const SUMMARY_MIN_INTERVAL_MS = 60_000;
export const SUMMARY_CONCURRENCY = 2;
/** The length the model is asked to stay within, and the hard cap behind it. */
export const SUMMARY_TARGET_CHARS = 450;
export const SUMMARY_MAX_CHARS = 600;
/** Bumped when the prompt changes, so summaries written under the old one are redone. */
const SUMMARY_VERSION = 'v6';
/** Per-key chat.history RPC timeout; kept below the client's 15s per-chunk timeout (client batches at most HISTORY_CONCURRENCY keys per request). */
export const HISTORY_TIMEOUT_MS = 10_000;
/** Max concurrent chat.history RPCs per batch (matched by SUMMARY_CLIENT_BATCH_SIZE = 8 on the client). */
export const HISTORY_CONCURRENCY = 8;
const MESSAGE_MAX_CHARS = 500;
/** The newest message is given whole up to this length (its end kept), since a question closes it. */
const NEWEST_MAX_CHARS = 1_500;

const TRANSCRIPT_MAX_CHARS = 6_000;
const MAX_STORED = 200;

// ── Transcript ───────────────────────────────────────────────────────

interface HistoryBlock {
  type?: string;
  text?: string;
  name?: string;
}

interface HistoryMessage {
  role?: string;
  content?: string | HistoryBlock[];
  text?: string;
  timestamp?: string | number;
  __openclaw?: { id?: string; seq?: number };
}

export interface Turn {
  lastSpeaker: 'operator' | 'agent';
  lastAt?: number;
}

export interface Transcript {
  text: string;
  /** Changes when a new user or assistant text message arrives; tool-only activity does not. */
  fingerprint: string;
  /** Who spoke last, from the newest text message. */
  turn: Turn;
  /** The newest text message, whole up to a cap with its end kept, for the ask. */
  newest: string;
}

/**
 * Block types that call a tool, compared case-insensitively and kept in step with isToolCallBlock in
 * src/utils/helpers.ts (the server cannot import from src/): OpenClaw writes `toolCall`, Anthropic
 * `tool_use`, Claude Code `toolcall`. `functionCall` is read here as well.
 */
const TOOL_CALL_TYPES = new Set(['toolcall', 'tool_call', 'tooluse', 'tool_use', 'functioncall']);
/** A Claude CLI agent's OpenClaw tools are named mcp__openclaw__<tool>; they read as <tool>. */
const OPENCLAW_MCP_PREFIX = 'mcp__openclaw__';

function toolDisplayName(name: string): string {
  return name.startsWith(OPENCLAW_MCP_PREFIX) && name.length > OPENCLAW_MCP_PREFIX.length
    ? name.slice(OPENCLAW_MCP_PREFIX.length)
    : name;
}

function blockText(content: HistoryMessage['content'], fallback?: string): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text as string)
      .join('\n');
  }
  return fallback ?? '';
}

function toolNames(content: HistoryMessage['content']): string[] {
  if (!Array.isArray(content)) return [];
  return content
    .filter((block) => typeof block?.type === 'string' && TOOL_CALL_TYPES.has(block.type.toLowerCase()) && typeof block.name === 'string')
    .map((block) => toolDisplayName(block.name as string));
}

function squash(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max).trimEnd()}...` : flat;
}

function timestampMs(value: HistoryMessage['timestamp']): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const asNumber = Number(trimmed);
    if (Number.isFinite(asNumber)) return asNumber < 1e12 ? asNumber * 1000 : asNumber;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

function stableIdOf(message: HistoryMessage): string {
  const meta = message.__openclaw;
  if (meta?.id) return `id:${meta.id}`;
  if (typeof meta?.seq === 'number') return `seq:${meta.seq}`;
  return '';
}

interface TextTurnSnapshot {
  id: string;
  role: 'user' | 'assistant';
  tsKey: string;
  turn: Turn;
  raw: string;
}

function fingerprintOf(newest: TextTurnSnapshot): string {
  const hash = createHash('sha256');
  hash.update(newest.id);
  hash.update('\0');
  hash.update(newest.role);
  hash.update('\0');
  hash.update(newest.tsKey);
  hash.update('\0');
  hash.update(newest.raw);
  return `${SUMMARY_VERSION}:${hash.digest('hex')}`;
}

/**
 * User and assistant text as compact lines, oldest first. A run of tool-only assistant turns
 * becomes one "Agent used tools" line; tool results, thinking and custom entries are dropped.
 * Returns null when the thread has nothing to summarize.
 */
export function buildTranscript(messages: unknown): Transcript | null {
  if (!Array.isArray(messages)) return null;
  const lines: string[] = [];
  let pendingTools: string[] = [];
  let lastText: TextTurnSnapshot | null = null;

  const flushTools = () => {
    if (pendingTools.length === 0) return;
    const unique = [...new Set(pendingTools)].slice(0, 8);
    lines.push(`Agent used tools: ${unique.join(', ')}`);
    pendingTools = [];
  };

  for (const message of messages as HistoryMessage[]) {
    if (!message || (message.role !== 'user' && message.role !== 'assistant')) continue;
    const raw = blockText(message.content, message.text);
    const text = squash(raw, MESSAGE_MAX_CHARS);
    if (message.role === 'assistant' && !text) {
      pendingTools.push(...toolNames(message.content));
      continue;
    }
    if (!text) continue;
    flushTools();
    lines.push(`${message.role === 'user' ? 'User' : 'Agent'}: ${text}`);
    const agent = message.role === 'assistant';
    const lastAt = timestampMs(message.timestamp);
    lastText = {
      id: stableIdOf(message),
      role: message.role,
      tsKey: lastAt !== undefined ? String(lastAt) : typeof message.timestamp === 'string' ? message.timestamp.trim() : '',
      turn: { lastSpeaker: agent ? 'agent' : 'operator', lastAt },
      raw,
    };
  }
  flushTools();

  const newest = lastText;
  if (!newest) return null;

  // Keep the newest lines that fit.
  const kept: string[] = [];
  let size = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (size + line.length + 1 > TRANSCRIPT_MAX_CHARS && kept.length > 0) break;
    kept.unshift(line);
    size += line.length + 1;
  }
  const turn: Turn = { lastSpeaker: newest.turn.lastSpeaker };
  if (newest.turn.lastAt !== undefined) turn.lastAt = newest.turn.lastAt;
  // Read from the whole message: the question usually closes it, past the transcript's cut.
  const flat = newest.raw.replace(/\s+/g, ' ').trim();
  const whole = flat.length > NEWEST_MAX_CHARS ? `...${flat.slice(-NEWEST_MAX_CHARS).trimStart()}` : flat;
  return { text: kept.join('\n'), fingerprint: fingerprintOf(newest), turn, newest: whole };
}

// ── Model run ────────────────────────────────────────────────────────

/**
 * One run, two parts: the summary, and the ask the agent's newest message puts to the operator.
 * The format is two labelled lines so a cheap model keeps to it; {@link parseSummaryOutput}
 * tolerates deviations. `newest` is the newest text message, given whole; the ask is judged only
 * when it is the agent's.
 */
export function buildPrompt(transcript: string, newest?: { speaker: 'operator' | 'agent'; text: string }): string {
  const lines = [
    'You read an agent chat thread for its operator, who has not read it, and answer in two labelled parts.',
    '',
    `SUMMARY: two to four plain sentences, at most ${SUMMARY_TARGET_CHARS} characters in all: what was asked, what the agent did, and where it stands now.`,
    'The first sentence is shown alone in a list, so it must stand on its own: say what happened and where it stands.',
    'Lead with the substance. Never open with framing such as "The thread", "This thread", "The task was", "The conversation" or "The operator asked"; write like a colleague\'s status note (for example: "Opened a private repo for the reporter and closed the Kanban task.").',
    'Every sentence must be finished; fit the limit by choosing what matters, not by trailing off. No markdown, no lists, and do not quote the transcript.',
    '',
    'ASK: the question the agent\'s newest message puts to the operator, as one sentence in the agent\'s voice, speaking to the operator as "you": its own words when the question is one sentence, else a tight paraphrase that keeps what must be answered. A request for a decision, a yes or no, a choice or missing information counts even without a question mark.',
    'Write NONE when the newest message only reports, informs or says what the agent will do next, when it offers help only in passing ("let me know if you need anything"), when its question is rhetorical, or when the newest message is not the agent\'s.',
    '',
    'Answer with exactly these two lines and nothing else:',
    'SUMMARY: <the summary>',
    'ASK: <one sentence, or NONE>',
    '',
    'Transcript, oldest first ("User" is whoever wrote to the agent; "Agent" is the agent):',
    transcript,
  ];
  if (newest) {
    lines.push('', newest.speaker === 'agent' ? 'Newest message, from the agent, whole:' : 'Newest message, from the user, so the ask is NONE:', newest.text);
  }
  return lines.join('\n');
}

const NONE_RE = /^(none|no|n\/a|nothing|-+|no question|no ask)\.?$/i;
const LABEL_RE = /^[\s*_#>`"']*(summary|ask)[\s*_`"']*:\s*/i;

/** A label line: `SUMMARY:` or `ASK:`, with any markdown a model wraps around it. */
function labelOf(line: string): { label: 'summary' | 'ask'; rest: string } | null {
  const match = LABEL_RE.exec(line);
  if (!match) return null;
  return { label: match[1].toLowerCase() as 'summary' | 'ask', rest: line.slice(match[0].length) };
}

/** One sentence for a row, whole: quotes and markdown off, dashes made commas. */
export function cleanAsk(raw: string): string | undefined {
  const text = stripMarks(raw)
    .replace(/\s*[\u2013\u2014]\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'\u201c\u2018]+|["'\u201d\u2019]+$/g, '')
    .trim();
  if (!text || NONE_RE.test(text)) return undefined;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The run's two parts. Lines under `SUMMARY:` are the summary and lines under `ASK:` the ask; a
 * reply with no labels at all is read as a summary with no ask, and an `ASK:` line with nothing
 * usable, or NONE, is no ask. A reply that is only an ask has no summary.
 */
export function parseSummaryOutput(raw: string): { summary: string; ask?: string } {
  const parts: Record<'summary' | 'ask', string[]> = { summary: [], ask: [] };
  let current: 'summary' | 'ask' | null = null;
  let labelled = false;
  const loose: string[] = [];
  for (const line of raw.replace(/```[a-z]*\n?/gi, '').split(/\r?\n/)) {
    const label = labelOf(line);
    if (label) {
      labelled = true;
      current = label.label;
      if (label.rest.trim()) parts[current].push(label.rest);
      continue;
    }
    if (current) parts[current].push(line);
    else loose.push(line);
  }
  if (!labelled) return { summary: cleanSummary(raw) };
  // Text before the first label is taken as summary when the summary label is missing.
  const summaryText = parts.summary.length > 0 ? parts.summary.join(' ') : loose.join(' ');
  const ask = parts.ask.length > 0 ? cleanAsk(parts.ask.join(' ')) : undefined;
  return { summary: cleanSummary(summaryText), ...(ask ? { ask } : {}) };
}

/** `provider/model` split at the first slash; anything else means no override. */
export function parseModelRef(value: string | undefined): { provider: string; model: string } | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf('/');
  if (slash <= 0 || slash === trimmed.length - 1) return null;
  return { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1) };
}

const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

/** The agent a session key belongs to (`agent:<id>:...`), `main` otherwise. */
export function agentIdOf(sessionKey: string): string {
  const match = /^agent:([^:]+):/.exec(sessionKey);
  const id = match?.[1];
  return id && AGENT_ID_RE.test(id) ? id : 'main';
}

/** Params for the gateway `agent` method, as `openclaw infer model run --gateway` sends them. */
export function buildAgentParams(sessionKey: string, prompt: string, modelRef: string | undefined): Record<string, unknown> {
  const agentId = agentIdOf(sessionKey);
  const sessionId = `model-run-${randomUUID()}`;
  const override = parseModelRef(modelRef);
  return {
    agentId,
    sessionId,
    sessionKey: `agent:${agentId}:explicit:${sessionId}`,
    message: prompt,
    ...(override ? { provider: override.provider, model: override.model } : {}),
    modelRun: true,
    promptMode: 'none',
    cleanupBundleMcpOnRunEnd: true,
    idempotencyKey: randomUUID(),
  };
}

interface AgentFinal {
  status?: string;
  summary?: string;
  result?: {
    payloads?: Array<{ text?: unknown }>;
    meta?: { error?: { message?: string } };
  };
}

/** The final `agent` response's text, or a thrown error for a failed run. */
export function readAgentOutput(response: unknown): string {
  const final = (response ?? {}) as AgentFinal;
  if (final.status && final.status !== 'ok' && final.status !== 'completed') {
    throw new Error(final.result?.meta?.error?.message || final.summary || `Model run ${final.status}`);
  }
  const payloads = Array.isArray(final.result?.payloads) ? final.result.payloads : [];
  return payloads
    .map((payload) => (typeof payload?.text === 'string' ? payload.text : ''))
    .filter(Boolean)
    .join('\n');
}

/**
 * Markdown marks off: emphasis, code ticks, heading and quote marks at a line's start. A `#`
 * inside a line ("PR #460") and underscores inside names (`snake_case`) stay.
 */
function stripMarks(text: string): string {
  return text
    .replace(/[*`]+/g, '')
    .replace(/(^|\s)_+|_+(?=\s|[.,;:!?]|$)/g, '$1')
    .replace(/^[ \t]*(?:#+|>+)[ \t]*/gm, '');
}

const ABBREVIATION_RE = /\b(?:dr|mr|mrs|ms|prof|sr|jr|st|vs|etc|e\.g|i\.e)$/i;

function lastSentenceEnd(text: string, maxChars: number): number {
  const window = text.slice(0, maxChars + 1);
  for (let i = Math.min(maxChars - 1, window.length - 2); i >= 0; i -= 1) {
    const ch = window[i];
    if ((ch !== '.' && ch !== '!' && ch !== '?') || window[i + 1] !== ' ') continue;
    if (ch === '.' && ABBREVIATION_RE.test(window.slice(0, i))) continue;
    return i;
  }
  return -1;
}

/** Plain text for the card: markdown marks and labels removed, dashes made commas, length capped. */
export function cleanSummary(raw: string, maxChars = SUMMARY_MAX_CHARS): string {
  let text = stripMarks(raw.replace(/```[\s\S]*?```/g, ' '))
    .replace(/^\s*(summary|what happened)\s*:\s*/i, '')
    .replace(/\s*[–—]\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > maxChars) {
    // Over the cap: end on the last finished sentence; cut mid-sentence only when there is none.
    const cut = text.slice(0, maxChars);
    const sentenceEnd = lastSentenceEnd(text, maxChars);
    if (sentenceEnd >= 0) {
      text = cut.slice(0, sentenceEnd + 1);
    } else {
      const space = cut.lastIndexOf(' ');
      text = `${(space > maxChars / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, '')}...`;
    }
  }
  return text;
}

/**
 * One one-shot model run as `sessionKey`'s agent, raced against `timeoutMs`: the model's raw
 * text, or a thrown error for a failed or timed-out run.
 */
export async function runModel(
  rpc: RpcCall,
  { sessionKey, prompt, modelRef, timeoutMs, what = 'Summary' }: {
    sessionKey: string;
    prompt: string;
    modelRef: string | undefined;
    timeoutMs: number;
    what?: string;
  },
): Promise<string> {
  const params = buildAgentParams(sessionKey, prompt, modelRef);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
  });
  try {
    const response = await Promise.race([
      rpc('agent', params, timeoutMs + 5_000, { expectFinal: true }),
      timeout,
    ]);
    return readAgentOutput(response);
  } finally {
    clearTimeout(timer);
  }
}

/** {@link runModel}, cleaned to plain text; an empty answer is an error. */
export async function runOneShot(
  rpc: RpcCall,
  options: {
    sessionKey: string;
    prompt: string;
    modelRef: string | undefined;
    timeoutMs: number;
    maxChars?: number;
    what?: string;
  },
): Promise<string> {
  const text = cleanSummary(await runModel(rpc, options), options.maxChars ?? SUMMARY_MAX_CHARS);
  if (!text) throw new Error('The model returned no text');
  return text;
}

// ── Service ──────────────────────────────────────────────────────────

interface CacheEntry {
  fingerprint: string;
  text: string;
  /** The ask judged with the text, for the same fingerprint; absent for none. */
  ask?: string;
  updatedAt: number;
}

interface ErrorEntry {
  message: string;
  retryAt: number;
}

interface Job {
  sessionKey: string;
  fingerprint: string;
  prompt: string;
}

export function defaultSummariesPath(): string {
  const root = process.env.NERVE_DATA_DIR || path.join(os.homedir() || process.cwd(), '.nerve');
  return path.join(root, 'attention', 'summaries.json');
}

async function fetchHistory(rpc: RpcCall, sessionKey: string, timeoutMs: number): Promise<unknown[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`chat.history timed out after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
  });
  try {
    const history = await Promise.race([
      rpc('chat.history', { sessionKey, limit: HISTORY_LIMIT }, timeoutMs),
      timeout,
    ]);
    if (!history || typeof history !== 'object' || !Array.isArray((history as { messages?: unknown }).messages)) {
      throw new Error('Malformed chat.history response');
    }
    return (history as { messages: unknown[] }).messages;
  } finally {
    clearTimeout(timer);
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workerCount = Math.max(1, Math.min(limit, items.length));
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await fn(items[current]);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

export function createAttentionSummaries(options: AttentionSummariesOptions): AttentionSummaries {
  const {
    rpc,
    filePath,
    model = () => undefined,
    now = Date.now,
    timeoutMs = SUMMARY_TIMEOUT_MS,
    retryMs = SUMMARY_RETRY_MS,
    minIntervalMs = SUMMARY_MIN_INTERVAL_MS,
    concurrency = SUMMARY_CONCURRENCY,
    historyTimeoutMs = HISTORY_TIMEOUT_MS,
    historyConcurrency = HISTORY_CONCURRENCY,
  } = options;

  const cache = new Map<string, CacheEntry>();
  const errors = new Map<string, ErrorEntry>();
  const inFlight = new Set<string>();
  const queue: Job[] = [];
  let running = 0;
  let idleWaiters: Array<() => void> = [];
  let loaded: Promise<void> | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  const load = () => {
    if (!loaded) {
      loaded = (async () => {
        if (!filePath) return;
        try {
          const raw = JSON.parse(await fs.promises.readFile(filePath, 'utf-8')) as { entries?: Record<string, CacheEntry> } | null;
          if (!raw || typeof raw !== 'object') throw new Error('Expected JSON object');
          for (const [key, entry] of Object.entries(raw.entries ?? {})) {
            if (entry && typeof entry.fingerprint === 'string' && typeof entry.text === 'string' && typeof entry.updatedAt === 'number') {
              cache.set(key, {
                fingerprint: entry.fingerprint,
                text: entry.text,
                updatedAt: entry.updatedAt,
                ...(typeof entry.ask === 'string' && entry.ask ? { ask: entry.ask } : {}),
              });
            }
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            console.warn('[attention-summaries] could not read summaries:', err instanceof Error ? err.message : String(err));
          }
        }
      })();
    }
    return loaded;
  };

  const persist = () => {
    if (!filePath) return;
    if (cache.size > MAX_STORED) {
      const oldest = [...cache.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      for (const [key] of oldest.slice(0, cache.size - MAX_STORED)) cache.delete(key);
    }
    const body = JSON.stringify({ version: 1, entries: Object.fromEntries(cache) });
    writeChain = writeChain.then(async () => {
      const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
        await fs.promises.writeFile(tmp, body);
        await fs.promises.rename(tmp, filePath);
      } catch (err) {
        await fs.promises.unlink(tmp).catch(() => {});
        console.warn('[attention-summaries] could not save summaries:', (err as Error).message);
      }
    });
  };

  const settleIdle = () => {
    if (running > 0 || queue.length > 0) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  };

  /** The summary and the ask from one run; a run with no summary is a failure. */
  const generate = async (job: Job): Promise<{ text: string; ask?: string }> => {
    const raw = await runModel(rpc, { sessionKey: job.sessionKey, prompt: job.prompt, modelRef: model(), timeoutMs });
    const { summary, ask } = parseSummaryOutput(raw);
    if (!summary) throw new Error('The model returned no summary');
    return { text: summary, ...(ask ? { ask } : {}) };
  };

  const pump = () => {
    while (running < concurrency && queue.length > 0) {
      const job = queue.shift()!;
      running += 1;
      void generate(job)
        .then(({ text, ask }) => {
          cache.set(job.sessionKey, { fingerprint: job.fingerprint, text, ...(ask ? { ask } : {}), updatedAt: now() });
          errors.delete(job.sessionKey);
          persist();
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          errors.set(job.sessionKey, { message, retryAt: now() + retryMs });
          console.warn(`[attention-summaries] ${job.sessionKey}: ${message}`);
        })
        .finally(() => {
          running -= 1;
          inFlight.delete(job.sessionKey);
          pump();
          settleIdle();
        });
    }
  };

  const one = async (sessionKey: string): Promise<SummaryResult> => {
    const cached = cache.get(sessionKey);
    const previous = cached ? { text: cached.text, updatedAt: cached.updatedAt } : {};

    let transcript: Transcript | null;
    try {
      const messages = await fetchHistory(rpc, sessionKey, historyTimeoutMs);
      transcript = buildTranscript(messages);
    } catch {
      return { status: 'error', ...previous };
    }
    if (!transcript) return { status: 'empty' };
    // Who spoke last comes from this read, whatever the state of the text.
    const known = { ...previous, ...transcript.turn };
    if (cached?.fingerprint === transcript.fingerprint) {
      // The ask is the agent's question to the operator, so only an agent's newest message has one.
      const ask = transcript.turn.lastSpeaker === 'agent' ? cached.ask : undefined;
      return { status: 'ready', ...known, judged: true, ...(ask ? { ask } : {}) };
    }
    if (inFlight.has(sessionKey)) return { status: 'pending', ...known };

    const failed = errors.get(sessionKey);
    if (failed && now() < failed.retryAt) return { status: 'error', ...known };
    // Too soon after the last summary: keep the old text and let the client poll past the interval.
    if (cached && now() - cached.updatedAt < minIntervalMs) return { status: 'pending', ...known };

    inFlight.add(sessionKey);
    queue.push({
      sessionKey,
      fingerprint: transcript.fingerprint,
      prompt: buildPrompt(transcript.text, { speaker: transcript.turn.lastSpeaker, text: transcript.newest }),
    });
    pump();
    return { status: 'pending', ...known };
  };

  return {
    get: async (sessionKeys) => {
      await load();
      const uniqueKeys = [...new Set(sessionKeys)];
      const entries = await mapWithConcurrency(
        uniqueKeys,
        historyConcurrency,
        async (key) => [key, await one(key)] as const,
      );
      return Object.fromEntries(entries);
    },
    whenIdle: async () => {
      if (running > 0 || queue.length > 0) await new Promise<void>((resolve) => idleWaiters.push(resolve));
      await writeChain;
    },
  };
}
