/**
 * What this tab last heard of a chat, so that a failed prompt read from the transcript is offered again
 * only while it is the newest thing that happened there.
 *
 * Neither side is enough alone. The transcript on screen can be behind: a run that failed while another
 * chat was open may not be in it yet, or never. What was heard can be behind as well: frames are lost with
 * the connection, and the transcript then holds a newer failure than the last one heard. So the two are
 * put in order: by the key of the run, by its place in the transcript, and by time only when the
 * transcript does not name the run at all.
 */
import type { ChatEventPayload } from '@/types';
import type { ChatMsg } from '@/features/chat/types';
import { promptKey } from './retryTurn';
import { extractFinalMessages } from './streamEventHandler';

/** `sent`: this tab sent a message. The others are how a run ended. */
export type RunOutcome = 'sent' | 'well' | 'failed' | 'stopped';

export interface LastWord {
  /** The run, which goes by the key its prompt was sent under; null when the frame named none. */
  key: string | null;
  outcome: RunOutcome;
  /** When it was heard, by this browser's clock. */
  at: number;
  /** The conversation it was heard in: a reset replaces it under the same chat key. */
  sessionId?: string;
  /** Runs that had ended before it. None of them is the newest again. */
  past: readonly string[];
}

const MAX_PAST = 16;
/** How far this browser's clock and the gateway's may be apart. */
const CLOCK_SLACK_MS = 60_000;

const otherConversation = (word: LastWord, sessionId: string | undefined) => (
  Boolean(word.sessionId && sessionId && word.sessionId !== sessionId)
);

/** The last word of a chat after `next`. */
export function nextWord(previous: LastWord | undefined, next: Omit<LastWord, 'past'>): LastWord {
  if (!previous || otherConversation(previous, next.sessionId)) return { ...next, past: [] };
  // A run that was stopped can still end in an error: that is the stop, not a failure.
  if (previous.outcome === 'stopped' && next.outcome === 'failed' && previous.key === next.key) return previous;
  const ended = previous.outcome !== 'sent' && previous.key !== null ? [previous.key] : [];
  const past = [...new Set([...previous.past, ...ended])].filter((key) => key !== next.key);
  return { ...next, past: past.slice(-MAX_PAST) };
}

/** Whether the transcript names the run: its prompt, or a reply that ended it. */
function namesRun(messages: readonly ChatMsg[], key: string): boolean {
  return messages.some((msg) => (msg.role === 'user' && promptKey(msg) === key)
    || msg.terminalRunId === key || msg.reconciledRunId === key || msg.liveFinal?.runId === key);
}

/**
 * Whether the failed prompt `key`, the last one in `messages`, is still the newest outcome of its chat
 * after what was heard. In doubt it is not: an older message must not go out in a newer one's place.
 */
export function isNewestOutcome(messages: readonly ChatMsg[], key: string, word: LastWord | undefined, sessionId?: string): boolean {
  if (!word) return true;
  const known = word.key === key || word.past.includes(key);
  // Heard in the conversation before a reset: it says nothing of this one, and its prompts are not this one's.
  if (otherConversation(word, sessionId)) return !known;
  if (word.key === key) return word.outcome === 'failed' || word.outcome === 'sent';
  if (known) return false;
  // The prompt is the last one, so whatever else the transcript names came before it.
  if (word.key !== null && namesRun(messages, word.key)) return true;
  const failure = messages.filter((msg) => msg.terminalError && msg.terminalRunId === key).at(-1);
  return Boolean(failure && failure.timestamp.getTime() - word.at > CLOCK_SLACK_MS);
}

/** How the run of a final frame ended: a gateway can deliver the error it recorded as the run's last reply. */
export function outcomeOfFinal(frame: ChatEventPayload): 'well' | 'failed' {
  const last = extractFinalMessages(frame).filter((message) => message.role === 'assistant').at(-1);
  return frame.stopReason === 'error' || last?.stopReason === 'error' ? 'failed' : 'well';
}
