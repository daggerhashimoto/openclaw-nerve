import type { StepState } from '@/components/ui/Steps';
import type { ProgressCard, StepState as PlanState } from '@/features/progress/cardModel';
import { getStatusMeta } from '@/features/sessions/statusUtils';
import type { GranularAgentState } from '@/types';
import type { AgentSlotGroup, WorkingSlot, WorkingSlotsBoard } from '../slots/buildWorkingSlots';

/** One run under way, with the agent it belongs to. */
export interface DeskRun {
  key: string;
  slot: WorkingSlot;
  group: AgentSlotGroup;
}

/**
 * Every run in one list: the quiet ones first, then what works longest, and those of one agent together.
 * So a run that begins stands at the end, and the ones that are there keep their places.
 */
export function runsOf(board: WorkingSlotsBoard): DeskRun[] {
  const quiet = ({ slots }: AgentSlotGroup) => (slots.some(({ state }) => state === 'quiet') ? 0 : 1);
  const began = ({ slots }: AgentSlotGroup) => Math.min(...slots.map(({ since }) => since ?? Infinity));
  // Two that nobody knows the start of keep the board's order
  const later = (a: AgentSlotGroup, b: AgentSlotGroup) => (began(a) === began(b) ? 0 : began(a) - began(b));
  return [...board.groups]
    .sort((a, b) => quiet(a) - quiet(b) || later(a, b))
    .flatMap((group) => group.slots.map((slot) => ({ key: slot.key, slot, group })));
}

const KIND: Record<WorkingSlot['kind'], string | null> = { task: 'task', subagent: 'subagent', cron: 'cron', chat: null };

/** Close to its end a chat's memory is worth a word: the agent will soon have to start over. */
const CONTEXT_FROM = 85;

/** "Main chat 48% full", for the tooltip and for screen readers as long as the line itself does not say it. */
export function contextWords({ group: { contextPct } }: DeskRun): string | undefined {
  return contextPct === null || contextPct >= CONTEXT_FROM ? undefined : `Main chat ${contextPct}% full`;
}

/** "Forge, task", and how full its main chat is once that matters. */
export function whoWords({ slot, group }: DeskRun): string {
  return [
    [group.name, KIND[slot.kind]].filter(Boolean).join(', '),
    group.contextPct !== null && group.contextPct >= CONTEXT_FROM ? `main chat ${group.contextPct}% full` : null,
  ].filter(Boolean).join(' · ');
}

const DOES: Record<string, string> = { THINKING: 'thinking', STREAMING: 'writing', WORKING: 'working' };

/** What a run does right now: the tool in use and on what, or that it thinks or writes. */
export function doingWords(status: GranularAgentState | undefined): string | undefined {
  if (!status) return undefined;
  const { name, text } = getStatusMeta(status);
  if (!name) return DOES[status.status] ?? (text || undefined);
  // The call says on what; a command speaks for itself
  if (status.toolCall) return status.toolCall.replace(/^exec: /, '');
  const said = text.startsWith(`${name}: `) ? text.slice(name.length + 2) : text;
  return said || name;
}

const STEP: Record<PlanState, StepState> = { completed: 'done', in_progress: 'now', pending: 'next' };

/** The steps of a plan. One that was under way when the run went quiet does not pulse any more. */
export function stepsOfPlan(card: ProgressCard, quiet: boolean): { text: string; state: StepState }[] {
  return card.steps.map(({ step, status }) => ({ text: step, state: quiet && status === 'in_progress' ? 'stopped' : STEP[status] }));
}

/** "Step 2 of 3, Test the limiter", for a line of diamonds. */
export function placeInPlan(steps: readonly { text: string; state: StepState }[]): string {
  const at = steps.findIndex(({ state }) => state !== 'done');
  return at < 0 ? `All ${steps.length} steps done` : `Step ${at + 1} of ${steps.length}, ${steps[at].text}`;
}
