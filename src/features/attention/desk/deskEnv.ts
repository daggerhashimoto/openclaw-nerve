import { createContext, useContext } from 'react';
import type { ReplyConfig } from '../replies';
import type { OpenTarget } from '../types';
import type { AttentionActionsConfig } from '../useAttentionActions';

export interface DeskPerson {
  name: string;
  letters: string;
  /** The agent the gateway names it by, when it is a roster agent. */
  id?: string;
}

export interface DeskChatNames {
  title: string;
  kind: string;
  /** The agent's own chat, which needs no name beside the agent's. */
  main: boolean;
}

/** What the parts of the Desk need besides what they show. It is the same object for as long as nothing in it changes. */
export interface DeskEnv {
  /** The phone board: one column, and controls of 44. */
  compact: boolean;
  actions: AttentionActionsConfig;
  replies: ReplyConfig;
  onOpen: (target: OpenTarget) => void;
  /** Opens a chat beside the Desk, or closes it when it is the one that is open. On phones it opens in Chat. */
  showChat: (sessionKey: string) => void;
  /** The chat that stands beside the Desk. */
  chatOpen: string | null;
  person: (agentId: string | undefined) => DeskPerson | undefined;
  chatOf: (sessionKey: string) => DeskChatNames;
}

const Env = createContext<DeskEnv | null>(null);

export const DeskEnvProvider = Env.Provider;

export function useDeskEnv(): DeskEnv {
  const env = useContext(Env);
  if (!env) throw new Error('useDeskEnv needs a DeskEnvProvider');
  return env;
}
