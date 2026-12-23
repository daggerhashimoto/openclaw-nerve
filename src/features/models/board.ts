/** What the parts of the Models view share: the board, the drafts on it and how its agents read. */

import { createContext, useContext } from 'react';
import type { AgentNamer, Board, Drafts, Setting } from './settings';

export interface BoardContextValue {
  board: Board;
  drafts: Drafts;
  picked: ReadonlySet<string>;
  /** Places to raise because the pointer is on their model, or on their place in a model's list. */
  hot: ReadonlySet<string>;
  nameOf: AgentNamer;
  /** What stands on an agent's key. */
  lettersOf: (agentId: string) => string | undefined;
  /** Whether what a place runs is at work right now. */
  isLive: (setting: Setting) => boolean;
  /** Pick these places. `add` adds them to what is picked, or takes them out when all of them are. */
  pick: (keys: readonly string[], as?: PickedAs | null, add?: boolean) => void;
  setHot: (keys: readonly string[]) => void;
}

/** What a group picked at once is called in the setter. */
export interface PickedAs {
  who: string;
  what: string;
  /** The agent whose settings these are, for its key. */
  agentId?: string;
  /** `who` is a model, not an agent. */
  isModel?: boolean;
}

export const BoardContext = createContext<BoardContextValue | null>(null);

export function useBoard(): BoardContextValue {
  const value = useContext(BoardContext);
  if (!value) throw new Error('useBoard needs a BoardContext');
  return value;
}
