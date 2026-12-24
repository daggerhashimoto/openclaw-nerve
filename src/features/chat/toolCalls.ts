/** The tool call in a row of the transcript, as data. A row keeps it as text: `**tool:** ` and the arguments as JSON. */

import type { ToolCall } from '@/utils/finishedWork';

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
