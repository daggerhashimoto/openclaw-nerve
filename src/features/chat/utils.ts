import type { ProcessingStage } from '@/contexts/ChatContext';

/** Local calendar day of a timestamp, as a sortable key. */
export function dayKey(date: Date): string {
  const pad = (n: number) => n.toString().padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Plain-language run state for a processing stage, shown beside a live pane. */
export function runStateLabel(stage: ProcessingStage | undefined): string {
  switch (stage) {
    case 'thinking':
      return 'Thinking';
    case 'tool_use':
      return 'Running';
    case 'streaming':
      return 'Writing';
    default:
      return 'Working';
  }
}

/**
 * Split the memories an operator turn references (a `<relevant-memories>` block)
 * from the rest of its text: the transcript folds them away under the prompt.
 */
export function extractMemories(rawText: string): { memories: string | null; content: string } {
  const match = rawText.match(/<relevant-memories>([\s\S]*?)<\/relevant-memories>\s*/);
  if (match) {
    const memories = match[1].trim();
    const content = rawText.replace(match[0], '').trim();
    return { memories, content };
  }
  return { memories: null, content: rawText };
}
