import { createContext, useContext, type ComponentType } from 'react';
import type { BeadLinkTarget } from '@/features/beads';
import type { AgentParty } from '../agentMessages';
import type { MessageAction } from '../messageActions';
import type { AgentMessage, ChatMsg } from '../types';

export type DescribeParty = (who: Pick<AgentMessage, 'sessionKey' | 'agentId' | 'sessionLabel'>) => AgentParty;

/** The card of a chat that an agent started for a piece of work. */
export interface HandedWorkProps {
  sessionKey: string;
  /** What the agent called the work. */
  title?: string;
  agentId?: string;
  onOpen?: (sessionKey: string) => void;
}

/** What the transcript needs to know besides its messages. It is the same for every turn of a chat. */
export interface TranscriptEnv {
  /** Who answers in this chat. */
  agentName: string;
  /** The letters of its key, from `agentKeyLetters` over every agent. */
  agentLetters?: string;
  agentId?: string;
  sessionKey?: string;
  onOpenWorkspacePath?: (path: string) => void | Promise<void>;
  pathLinkPrefixes?: string[];
  pathLinkAliases?: Record<string, string>;
  onOpenBeadId?: (target: BeadLinkTarget) => void | Promise<void>;
  /** Names the other end of a message between agents. */
  describeParty?: DescribeParty;
  onOpenSession?: (sessionKey: string) => void;
  /** Only transcripts with their own composer offer message actions. */
  onCompose?: (action: MessageAction) => void;
  /** Reads the rest of a message history cut short. */
  onShowMore?: (row: ChatMsg) => Promise<void>;
  /** How often a cron runs, in words: "every 30 minutes". */
  cronWords?: (cronId: string) => string | undefined;
  /** Draws the card of work handed to another agent; without it only the step says so. */
  HandedWork?: ComponentType<HandedWorkProps>;
}

/** Only the buttons need to redraw when the composer locks for a send or recording. */
export const ComposeLocked = createContext(false);

const Env = createContext<TranscriptEnv>({ agentName: 'Agent' });

export const TranscriptEnvProvider = Env.Provider;

export function useTranscriptEnv(): TranscriptEnv {
  return useContext(Env);
}

/** What an agent is called, by its id, for the sentence about the work it was handed. */
export function agentNameFrom(describeParty: DescribeParty | undefined): ((agentId: string) => string | undefined) | undefined {
  return describeParty && ((agentId) => describeParty({ agentId }).name);
}
