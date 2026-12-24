/**
 * What a row of the transcript is, and what it is known by.
 *
 * Rows come from history, from the live run and from this browser. A turn is built out of them
 * (see `turns.ts`); everything here looks at one row alone.
 */

import { agentMessageText } from '../agentMessages';
import { isBlankAssistantRow, type ChatMsg } from '../types';
import { extractMemories } from '../utils';

/** Tool calls, thinking and words between calls: the work behind an answer. */
export function isWorkRow(row: ChatMsg): boolean {
  if (row.agentMessage) return row.agentMessage.direction === 'sent';
  return row.role === 'tool' || row.role === 'toolResult'
    || (row.role === 'assistant' && !!(row.isThinking || row.intermediate) && !row.delivered && !row.questionSummary);
}

const madeKeys = new WeakMap<ChatMsg, string>();
let made = 0;

/** What a row is known by on the page. A row without an id gets one for as long as it is the same object. */
export function rowKey(row: ChatMsg): string {
  const id = row.msgId || row.tempId;
  if (id) return id;
  let key = madeKeys.get(row);
  if (!key) {
    made += 1;
    key = `row-${made}`;
    madeKeys.set(row, key);
  }
  return key;
}

export function canPin(row: ChatMsg): boolean {
  return (row.role === 'user' || row.role === 'assistant')
    && !isWorkRow(row) && !row.streaming && !row.pending && !row.questionSummary && !row.isSystemNotification && !isBlankAssistantRow(row);
}

/**
 * What a pin is stored under. It keeps text out of storage and prefers ids that survive when history
 * takes the place of a live row. Pins are kept in the browser, so this must go on giving the same keys.
 */
export function messageKey(row: ChatMsg): string {
  if (row.terminalRunId && row.terminalPart !== undefined) {
    return 'assistant-part/' + row.terminalPart + '/' + row.terminalRunId;
  }
  const id = row.role === 'user'
    ? row.tempId || row.idempotencyKey?.replace(/:user$/, '')
    : row.terminalRunId || row.liveFinal?.runId || row.idempotencyKey || row.tempId;
  if (id) return row.role + '/' + id;
  if (row.msgId?.startsWith('h-')) return row.msgId;
  let hash = 0;
  for (const ch of row.rawText.slice(0, 512)) hash = Math.imul(hash, 31) + ch.charCodeAt(0) | 0;
  return [row.role, row.timestamp.getTime(), hash].join('/');
}

/** What was asked, without what the gateway and the app put around it. */
export interface Ask {
  text: string;
  /** Memories sent along, as text. */
  memories: string | null;
  voice: boolean;
  /** The cron that asked. */
  cron?: { id: string; name: string };
}

/** `[cron:<id> <name>] <task>`, then a line with the time and the gateway's instructions to the agent. */
const CRON_MARK = /^\[cron:([^\s\]]+)(?:\s+([^\]]*))?\]\s*/;
const CRON_TIME_LINE = /\n+Current time:[^\n]*(?:\n[\s\S]*)?$/;
const TIME_MARK = /^\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+GMT[+-]\d+\]\s*/;

const asks = new WeakMap<ChatMsg, Ask>();

export function askOf(row: ChatMsg): Ask {
  const known = asks.get(row);
  if (known) return known;
  const ask = readAsk(row);
  asks.set(row, ask);
  return ask;
}

function readAsk(row: ChatMsg): Ask {
  if (row.agentMessage) return { text: agentMessageText(row), memories: null, voice: false };
  const { memories, content } = extractMemories(row.rawText);
  const voice = Boolean(row.isVoice) || content.includes('[voice] ');
  const typed = content.replace(TIME_MARK, '').replace(/\[voice\]\s*/g, '');
  const mark = CRON_MARK.exec(typed);
  if (!mark) return { text: typed, memories, voice };
  return {
    text: typed.slice(mark[0].length).replace(CRON_TIME_LINE, '').trim(),
    memories,
    voice,
    cron: { id: mark[1], name: mark[2]?.trim() ?? '' },
  };
}

/** The words of a row as the transcript shows them: what a search looks in. */
export function shownText(row: ChatMsg): string {
  if (row.role !== 'user' || row.isSystemNotification) return agentMessageText(row);
  const { text, memories } = askOf(row);
  return memories ? `${text}\n${memories}` : text;
}

/** System lines that report a failure: a turn's error, a failed send or reset, history that did not load. */
const FAILURE = /^[^\p{L}\p{N}]*(?:send error|reset failed|failed to load history|this turn ended before a reply|error\b|failed\b)/iu;

export function reportsFailure(row: ChatMsg): boolean {
  if (row.isSystemNotification) return Boolean(row.systemLabel?.includes('failed') || row.systemLabel?.includes('timed out'));
  return Boolean(row.failed) || FAILURE.test((row.rawText || row.html || '').replace(/<[^>]*>/g, ''));
}
