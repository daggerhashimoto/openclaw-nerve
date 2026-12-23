/**
 * The tool calls in rows of the transcript, as data.
 *
 * A row keeps its call as text (`**tool:** ` and the arguments as JSON). This reads it back for
 * `describeFinishedWork`. It does not decide which rows belong to an answer; that is the turn's job.
 */

import type { ToolCall } from '@/utils/finishedWork';
import type { ChatMsg } from './types';

const CALL = /^\*\*tool:\*\*\s*`([^`\n]+)`(?:\s*\n```json\n([\s\S]*)\n```\s*$)?/;

/** The call a row's text holds. Null for a text that is no call, such as a result. */
export function toolCallOf(rawText: string, failed = false): ToolCall | null {
  const match = CALL.exec(rawText);
  if (!match) return null;
  let input: unknown;
  try {
    input = JSON.parse(match[2] ?? '{}');
  } catch {
    input = {};
  }
  return { name: match[1], input: input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {}, failed };
}

/** The calls of some rows, in order. A failed result that has lost its call still counts as a failure. */
export function toolCallsOf(rows: readonly ChatMsg[]): ToolCall[] {
  return rows.filter((row) => row.role === 'tool' || row.role === 'toolResult').flatMap((row) => (
    (row.toolGroup ?? [{ rawText: row.rawText, error: row.toolError }]).flatMap(({ rawText, error }) => {
      const call = toolCallOf(rawText, error === true);
      return call ? [call] : error ? [{ name: '', failed: true }] : [];
    })
  ));
}
