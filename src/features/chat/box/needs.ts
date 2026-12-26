import { useMemo } from 'react';
import { useChatApprovals, type ChatApprovals } from '@/features/approvals/useChatApprovals';
import { useGateway } from '@/contexts/GatewayContext';
import { pendingForSession, type QuestionPrompt } from '@/features/questions/questionModel';
import { useAskedQuestions } from '@/features/questions/QuestionsContext';
import type { ToastControl } from '@/hooks/useToast';
import type { FailedTurn } from '../components/RetryTurn';
import type { TranscriptWaits } from '../transcript/run';

/** A press that can fail: null when it went through, otherwise why not. */
export type Press = () => Promise<string | null>;

/** The chat's last run failed. */
export interface RunFailure {
  /** The cron's name, or "The last run". */
  what: string;
  /** Epoch ms, as far as anyone knows. */
  at?: number;
  /** When it runs again by itself. */
  next?: number;
  reason?: string;
  /** A cron runs its job; a chat retries only the original turn verified by this tab. */
  again?: { label: 'Run'; press: Press };
  retry?: FailedTurn | null;
  /** Distinguishes two failures at the same time in different chats. */
  key?: string;
  /** A page that says more, such as the cron's own. */
  see?: { label: string; press: () => void };
  /** It was seen: it leaves the box, the list of agents and the Desk, here and on every other device. */
  dismiss?: () => void;
}

/** The chat did a task, and its result waits for the operator. */
export interface TaskReview {
  id: string;
  /** The first words of the result. */
  words?: string;
  /** The task goes to Done. The toast says so and has the way back. */
  approve: () => void;
  /** The task goes back with a note, and its agent starts again. False when it did not get there. */
  sendBack: (note: string) => Promise<boolean>;
}

/** Everything one chat waits for, or has to say, above its field. */
export interface ChatNeeds extends ChatApprovals {
  questions: readonly QuestionPrompt[];
  /** This connection may see questions but not answer them. */
  readOnlyQuestions?: boolean;
  /** Without the gateway nothing can be answered now. */
  disconnected?: boolean;
  failure?: RunFailure | null;
  review?: TaskReview | null;
  /** Says above the box what an answer to a task did, with Undo. */
  toast?: ToastControl;
}

const NO_QUESTIONS: readonly QuestionPrompt[] = [];

/** The questions and the OKs of any chat, open or not. The shared stores keep them current while `active`. */
export function useChatNeeds(sessionKey: string, active: boolean): ChatNeeds {
  const questions = useAskedQuestions();
  const { connectionState } = useGateway();
  const disconnected = connectionState !== 'connected';
  const oks = useChatApprovals(sessionKey, active);
  // A question stays in sight while the line is down, though nobody can answer it then
  const known = questions?.known;
  const asked = useMemo(() => (known && sessionKey ? pendingForSession({ prompts: known }, sessionKey) : NO_QUESTIONS), [known, sessionKey]);
  const readOnlyQuestions = questions?.canResolve === false;
  return useMemo(() => ({ ...oks, questions: asked, readOnlyQuestions, disconnected }), [oks, asked, readOnlyQuestions, disconnected]);
}

/** What the transcript says at the step of a command, and whether the agent asks something. */
export function transcriptWaits({ questions, approvals, ended }: Pick<ChatNeeds, 'questions' | 'approvals' | 'ended'>): TranscriptWaits {
  return {
    asks: questions.length > 0,
    commands: [
      ...ended.map(({ approval: { command, createdAt: at }, end }) => ({ command, at, state: end === 'denied' || end === 'withdrawn' ? end : 'over' as const })),
      ...approvals.flatMap((waiting) => (waiting.kind === 'command' ? [{ command: waiting.command.command, at: waiting.createdAt, state: 'waiting' as const }] : [])),
    ],
  };
}
