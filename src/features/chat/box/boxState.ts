import type { PaneState } from '@/lib/paneState';

/** What the message box of a chat is for right now. The agent's need comes first, its work second. */
export type BoxState = 'rest' | 'working' | 'asks' | 'ok' | 'review' | 'failed';

export interface BoxFacts {
  working: boolean;
  /** A command or a plugin waits for an OK. */
  ok: boolean;
  /** A question waits for an answer. */
  asks: boolean;
  review: boolean;
  failed: boolean;
}

export function boxState({ working, ok, asks, review, failed }: BoxFacts): BoxState {
  if (ok) return 'ok';
  if (asks) return 'asks';
  if (working) return 'working';
  if (review) return 'review';
  return failed ? 'failed' : 'rest';
}

/** The color of the box's lower edge: the agent's state. */
export function boxEdge(state: BoxState): PaneState {
  switch (state) {
    case 'working': return 'live';
    case 'failed': return 'error';
    case 'rest': return 'off';
    default: return 'operator';
  }
}

/** The words in the empty field. */
export function fieldWords(state: BoxState, agentName: string): string {
  switch (state) {
    case 'working': return `Follow up with ${agentName}`;
    case 'asks': return 'Or write your own answer';
    case 'ok': return `Or tell ${agentName} what to do instead`;
    case 'review': return `Or tell ${agentName} what to change`;
    default: return `Message ${agentName}`;
  }
}
