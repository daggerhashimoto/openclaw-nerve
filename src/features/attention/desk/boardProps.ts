import type { Dispatch, FocusEventHandler, PointerEventHandler, RefObject, SetStateAction } from 'react';
import type { QuestionPrompt } from '@/features/questions/questionModel';
import type { CronJob } from '@/features/workspace/hooks/useCrons';
import type { ParkedItem } from '../buildBoard';
import type { HandledReceipt, PendingAction } from '../deferredActions';
import type { Fold } from '../folds';
import type { ItemView } from '../itemPresentation';
import type { SwipeConfig } from '../SwipeRow';
import type { Today } from '../today/useToday';
import type { AttentionItem, AttentionSources } from '../types';
import type { ThreadSummary } from '../useAttentionSummaries';
import type { AskBox } from './AskBox';
import type { DeskHead } from './DeskHead';
import type { DeskColumn } from './heldRows';
import type { LaterControl } from './LaterMenu';
import type { DeskRow } from './rows';
import type { SourceNotes } from './SourceNotes';
import type { WorkingProps } from './Working';

/** What the list of things that need the operator is drawn from. */
export interface NeedsProps {
  now: number;
  rows: readonly DeskRow[];
  /** The key of the row that stands large. */
  lead: string | undefined;
  /** Another order was asked for: nothing of the old list is carried along. */
  epoch: string;
  viewOf: (item: AttentionItem) => ItemView;
  laterFor: (item: AttentionItem) => LaterControl;
  /** On phones: what a swipe does. */
  swipeFor: (item: AttentionItem) => SwipeConfig | undefined;
  summaryFor: (item: AttentionItem) => { summary?: ThreadSummary; summaryAwaited: boolean };
  toggle: (item: AttentionItem) => void;
  toggleKey: (key: string) => void;
  revealKeys: (keys: readonly string[]) => void;
  isOpen: (key: string) => boolean;
  pendingOf: (key: string) => PendingAction | undefined;
  answered: ReadonlySet<string>;
  /** Takes all of a group, when that can be done. */
  approveAll: (fold: Fold) => (() => void) | undefined;
  answerQuestion: (prompt: QuestionPrompt) => void;
  skipQuestion: (prompt: QuestionPrompt) => void;
  questionsHeld: boolean;
  errorOf: (key: string) => string | undefined;
  /** A failure was seen, so its line may go. */
  clearError: (key: string) => void;
  handled: readonly HandledReceipt[];
  jumpOf: (prompt: QuestionPrompt) => string;
}

export interface DeskBoardProps extends NeedsProps {
  active: boolean;
  /** The column the pointer is over: its rows keep their places. */
  pointed: DeskColumn | null;
  /** The column the focus is in. */
  focused: DeskColumn | null;
  area: { onPointerOver: PointerEventHandler; onPointerLeave: PointerEventHandler; onFocus: FocusEventHandler; onBlur: FocusEventHandler };
  chat: string | null;
  closeChat: () => void;
  failingLive: readonly AttentionItem[];
  markAllSeen: (items: readonly AttentionItem[]) => void;
  markSeen: (item: AttentionItem) => void;
  /** Nothing waits, nothing failed, and every source has said so. */
  clear: boolean;
  /** The same but for the lines of what was just answered. */
  settled: boolean;
  /** The names of who works. */
  working: readonly string[];
  /** How many things came in while the Desk was open. */
  arrivals: number;
  showNew: () => void;
  replies: { prompts: ReadonlySet<string>; decisions: readonly AttentionItem[]; answered: ReadonlySet<string> } | null;
  parked: readonly ParkedItem[];
  bringBack: (key: string) => void;
  seenFailing: readonly AttentionItem[];
  /** What finished since the last look and is not listed under Done today. */
  finished: readonly AttentionItem[];
  seenFinished: readonly AttentionItem[];
  sinceOpen: boolean;
  setSinceOpen: Dispatch<SetStateAction<boolean>>;
  markFinishedSeen: (items: readonly AttentionItem[]) => void;
  today: Today;
  crons: readonly CronJob[];
  cronsKnown: boolean;
  cronsOff: boolean;
  sources: AttentionSources;
  offline: boolean;
  lostSince: number | null;
  notes: React.ComponentProps<typeof SourceNotes>;
  head: Omit<React.ComponentProps<typeof DeskHead>, 'children'>;
  slots: Omit<WorkingProps, 'now' | 'held' | 'still' | 'fresh'>;
  askBox: React.ComponentProps<typeof AskBox>;
  keysOpen: boolean;
  closeKeys: () => void;
  announcement: string;
  rootRef: RefObject<HTMLDivElement | null>;
  usedPointer: () => void;
}
