import { useCallback, useMemo } from 'react';
import type { WaitingApproval } from '@/features/approvals/chatApprovals';
import { approvalsOfChat } from '@/features/approvals/chatApprovals';
import { useExecApprovals, type EndedApproval, type ExecApprovalsState } from '@/features/attention/execApprovals';
import { useNativeApprovals } from '@/features/attention/useNativeApprovals';
import { useGateway } from '@/contexts/GatewayContext';
import { pendingForSession, type QuestionPrompt } from '@/features/questions/questionModel';
import { useAskedQuestions } from '@/features/questions/QuestionsContext';
import type { ToastControl } from '@/hooks/useToast';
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
  again?: { label: 'Run now' | 'Try again'; press: Press };
  /** A page that says more, such as the cron's own. */
  see?: { label: string; press: () => void };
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
export interface ChatNeeds {
  questions: readonly QuestionPrompt[];
  /** This connection may see questions but not answer them. */
  readOnlyQuestions?: boolean;
  /** Without the gateway nothing can be answered now. */
  disconnected?: boolean;
  approvals: readonly WaitingApproval[];
  /** Commands of this chat that are over. */
  ended: readonly EndedApproval[];
  /** What the controls of a command need from the shared list. */
  commands: Pick<ExecApprovalsState, 'forget' | 'reload'>;
  reloadPlugins: () => void;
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
  const { approvals, ended, forget, reload } = useExecApprovals({ active, connected: !disconnected });
  const { plugins } = useNativeApprovals(active);
  // A question stays in sight while the line is down, though nobody can answer it then
  const known = questions?.known;
  const asked = useMemo(() => (known && sessionKey ? pendingForSession({ prompts: known }, sessionKey) : NO_QUESTIONS), [known, sessionKey]);
  const waiting = useMemo(() => approvalsOfChat(sessionKey, approvals, plugins.rows), [sessionKey, approvals, plugins.rows]);
  const over = useMemo(() => ended.filter(({ approval }) => approval.sessionKey === sessionKey), [ended, sessionKey]);
  const commands = useMemo(() => ({ forget, reload }), [forget, reload]);
  const { reload: readPlugins } = plugins;
  const reloadPlugins = useCallback(() => readPlugins(), [readPlugins]);
  const readOnlyQuestions = questions?.canResolve === false;
  return useMemo(
    () => ({ questions: asked, readOnlyQuestions, disconnected, approvals: waiting, ended: over, commands, reloadPlugins }),
    [asked, readOnlyQuestions, disconnected, waiting, over, commands, reloadPlugins],
  );
}

/** What the transcript says at the step of a command, and whether the agent asks something. */
export function transcriptWaits({ questions, approvals, ended }: Pick<ChatNeeds, 'questions' | 'approvals' | 'ended'>): TranscriptWaits {
  return {
    asks: questions.length > 0,
    commands: [
      ...ended.flatMap(({ approval: { command }, end }) => (end === 'denied' || end === 'withdrawn' ? [{ command, state: end }] : [])),
      ...approvals.flatMap((waiting) => (waiting.kind === 'command' ? [{ command: waiting.command.command, state: 'waiting' as const }] : [])),
    ],
  };
}
