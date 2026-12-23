import type { ActivityLogEntry, ChatStreamState, ProcessingStage } from '@/contexts/ChatContext';
import type { RunRetry } from '@/types';

/** The run on screen, as the live frames tell it. */
export interface TranscriptRun {
  /** Epoch ms; null when nobody knows. */
  startedAt: number | null;
  stage: ProcessingStage;
  stream: ChatStreamState;
  /** The words so far, as Markdown. */
  text: string;
  activityLog: readonly ActivityLogEntry[];
  /** When the run last said anything; 0 before it did. */
  lastEventAt: number;
  /** The run waits to ask a failing model again. */
  retry?: RunRetry | null;
}

/** A command that needs the operator's OK, or that they decided on. Matched to its step by its words. */
export interface CommandDecision {
  command: string;
  /** `waiting` needs an OK, `denied` was refused, `withdrawn` was not run because something else was asked instead. */
  state: 'waiting' | 'denied' | 'withdrawn';
}

/** What this chat waits for. */
export interface TranscriptWaits {
  commands?: readonly CommandDecision[];
  /** The agent asks something and waits for the answer. */
  asks?: boolean;
}

/** Whether the run has done nothing yet but ask: the question stands in the message box, and says it all. */
export function onlyAsks(run: TranscriptRun): boolean {
  return run.text === '' && run.activityLog.length > 0 && run.activityLog.every(({ toolName }) => /^(?:mcp__\w+?__)?ask_?user(?:question)?$/i.test(toolName));
}

/** The words of a stream that came without its Markdown: only what one can read of it. */
export function streamedText({ html, text }: ChatStreamState): string {
  if (!html) return '';
  return text ?? html.replace(/<br\s*\/?>/g, '\n').replace(/<[^>]*>/g, '');
}
