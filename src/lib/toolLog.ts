/**
 * The agent log's lines for the tool calls in a message's content blocks (SessionContext feeds
 * them from chat events and history reads). Blocks are read the way the chat reads them, so a
 * Claude CLI agent's calls (`toolcall`, `mcp__openclaw__<tool>` names) show beside pi-ai's.
 */
import type { ContentBlock } from '@/types';
import { describeToolUse, isToolCallBlock, toolBlockId } from '@/utils/helpers';

/** The call's arguments, wherever the transcript writer put them: `input`, or `arguments` as an object or JSON text. */
function toolInput(block: ContentBlock): Record<string, unknown> {
  if (block.input && typeof block.input === 'object' && Object.keys(block.input).length > 0) return block.input;
  const args = block.arguments;
  if (typeof args === 'string') {
    try {
      const parsed: unknown = JSON.parse(args);
      return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
    } catch {
      return {};
    }
  }
  return args && typeof args === 'object' ? args : {};
}

/**
 * What each tool call among `blocks` says it does. `shouldLog` is asked once per call, with the call's
 * id (or its name when it has none), and says whether the call is new to the log.
 */
export function describeLoggedToolCalls(blocks: ContentBlock[], shouldLog: (toolId: string) => boolean): string[] {
  const lines: string[] = [];
  for (const block of blocks) {
    if (!isToolCallBlock(block) || !block.name) continue;
    if (!shouldLog(toolBlockId(block) ?? block.name)) continue;
    const description = describeToolUse(block.name, toolInput(block));
    if (description) lines.push(description);
  }
  return lines;
}
