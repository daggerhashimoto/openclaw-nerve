import type { ChatMsg } from './types';
import { askOf } from './transcript/rows';
import { turnAsMarkdown, type Turn } from './transcript/turns';

export const MAX_QUOTED_TEXT = 8_000;
const PREVIEW_LENGTH = 140;

export interface QuotedMessage {
  id: string;
  author: string;
  text: string;
  preview: string;
}

export function canQuoteMessage(row: ChatMsg): boolean {
  return (row.role === 'user' || row.role === 'assistant')
    && !row.streaming && !row.pending && !row.failed && !row.unconfirmed
    && !row.isThinking && !row.intermediate && !row.questionSummary && !row.isSystemNotification
    && row.rawText.trim().length > 0;
}

export function canQuoteTurn(turn: Turn): boolean {
  if (turn.parts.some((part) => part.kind === 'answer' && canQuoteMessage(part.row))) return true;
  return Boolean(turn.ask && canQuoteMessage(turn.ask) && turn.parts.every((part) => part.kind !== 'answer'));
}

function withLimits(id: string, author: string, rawText: string): QuotedMessage | null {
  const clean = rawText.replace(/\[voice\]\s*/g, '').trim();
  if (!clean) return null;
  const text = clean.length > MAX_QUOTED_TEXT ? `${clean.slice(0, MAX_QUOTED_TEXT)}…` : clean;
  const compact = text.replace(/\s+/g, ' ').trim();
  const preview = compact.length > PREVIEW_LENGTH ? `${compact.slice(0, PREVIEW_LENGTH)}…` : compact;
  return { id, author, text, preview };
}

export function buildQuotedTurn(turn: Turn, agentName = 'Agent'): QuotedMessage | null {
  if (!canQuoteTurn(turn)) return null;
  const hasAnswer = turn.parts.some((part) => part.kind === 'answer' && canQuoteMessage(part.row));
  const author = hasAnswer ? (agentName.trim() || 'Agent') : 'You';
  const raw = hasAnswer
    ? turnAsMarkdown(turn)
    : (turn.ask ? extractUserPromptText(turn.ask) : turnAsMarkdown(turn));
  return withLimits(turn.key, author, raw);
}

function extractUserPromptText(row: ChatMsg): string {
  const { text } = askOf(row);
  return text.replace(/\[voice\]\s*/g, '').trim();
}

export function isQuotedMessage(value: unknown): value is QuotedMessage {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<QuotedMessage>;
  return typeof candidate.id === 'string' && candidate.id.length > 0
    && typeof candidate.author === 'string' && candidate.author.length > 0
    && typeof candidate.text === 'string' && candidate.text.length > 0 && candidate.text.length <= MAX_QUOTED_TEXT + 1
    && typeof candidate.preview === 'string';
}

export function formatQuotedReply(quote: QuotedMessage | undefined, reply: string): string {
  if (!quote) return reply;
  const author = (quote.author === 'You' ? 'Operator' : quote.author)
    .replace(/\s+/g, ' ')
    .replace(/[*_`]/g, '')
    .trim() || 'Message';
  const [firstLine = '', ...rest] = quote.text.split('\n');
  const lines = [
    `> ${author}: ${firstLine}`.trimEnd(),
    ...rest.map((line) => (line.trim() ? `> ${line}` : '>')),
  ];
  return reply ? `${lines.join('\n')}\n\n${reply}` : lines.join('\n');
}
