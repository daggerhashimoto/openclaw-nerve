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

/** A command that needs the operator's OK, or that was decided on. Matched to its step by its words and its time. */
export interface CommandDecision {
  command: string;
  /** Epoch ms when the OK was asked for: after the call began, and before the same command was tried again. */
  at: number;
  /**
   * `waiting` needs an OK, `denied` was refused, `withdrawn` was not run because something else was asked
   * instead. `over` ended in another way: its step says nothing of it, but it is not the step of another one.
   */
  state: 'waiting' | 'denied' | 'withdrawn' | 'over';
}

/** What a step says of the decision on its command. */
export type StepDecision = Exclude<CommandDecision['state'], 'over'>;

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
