/** What the lanes say when they show no cards, the order they stack in, and the headline above them. */
import { capitalized, countOf, countsInWords, numberWord } from '@/lib/text/lists';
import type { Needs } from '@/features/workspace/panel/signals';
import type { KanbanTask, TaskStatus } from '../types';
import { WORK_LANE } from './moves';
import { isFinished } from './taskState';

/** What an empty lane is for, on a board with nothing on it. */
const PURPOSE: Record<string, string> = {
  backlog: 'Ideas that can wait.',
  [WORK_LANE]: 'Drop a card here and its agent starts.',
  review: 'Finished work waits here for your OK.',
  done: 'What you have approved.',
};

/** The same lane, when only it is empty. */
const NOTHING: Record<string, string> = {
  backlog: 'The backlog is empty.',
  todo: 'Nothing to do.',
  [WORK_LANE]: 'Nobody is working. Drop a card here to start its agent.',
  review: 'Nothing to review.',
  done: 'Nothing done yet.',
};

/** One line for a lane without cards. `bare`: nothing is on the whole board. `canStart`: the gateway starts agents. */
export function emptyLane(status: TaskStatus, { bare = false, canStart = true }: { bare?: boolean; canStart?: boolean } = {}): string {
  if (status === WORK_LANE && !canStart) return 'Nobody is working.';
  return (bare ? PURPOSE[status] : NOTHING[status]) ?? 'Nothing here.';
}

/** In the panel these are folded: what is done, and what can wait. */
const FOLDED: readonly TaskStatus[] = ['backlog', 'done', 'cancelled'];

export function startsFolded(status: TaskStatus): boolean {
  return FOLDED.includes(status);
}

/** Lanes from top to bottom in the panel: what needs you first, the board's own ones before what is folded. */
export function stackOrder(columns: readonly TaskStatus[]): TaskStatus[] {
  const first = ['review', WORK_LANE, 'todo'];
  return [
    ...first.filter((status) => columns.includes(status)),
    ...columns.filter((status) => !first.includes(status) && !startsFolded(status)),
    ...FOLDED.filter((status) => columns.includes(status)),
  ];
}

/** Titles a folded lane names. */
const NAMED = 2;

/** What a folded lane holds: "Launch summary, Feedback from support and one more". */
export function foldedWords(tasks: readonly Pick<KanbanTask, 'title'>[]): string {
  const more = tasks.length - NAMED;
  return `${tasks.slice(0, NAMED).map((task) => task.title).join(', ')}${more > 0 ? ` and ${numberWord(more)} more` : ''}`;
}

/** What stands after "Waits for": the one task that is still open, or how many are. */
export function waitsFor(task: KanbanTask, taskOf: (id: string) => KanbanTask | undefined): string | undefined {
  const open = (task.prerequisiteIds ?? []).map(taskOf).filter((one) => one && !isFinished(one));
  if (open.length === 1) return open[0]?.title;
  const count = Math.max(open.length, task.unresolvedPrerequisiteCount ?? 0);
  if (count === 0) return undefined;
  return `${count} ${count === 1 ? 'other' : 'others'}`;
}

/** The headline of the panel: what needs you, or else how much is under way. `tasks` counts the whole board, `working` its In progress. */
export function headlineOf(needs: Needs, { tasks, working, workLane, canStart }: { tasks: number; working: number; workLane: string; canStart: boolean }): { title: string; note: string } {
  const start = canStart ? `Move a card to ${workLane} and its agent starts.` : 'This gateway cannot start agents from here.';
  const title = countsInWords([
    [needs.review, 'to review'], [needs.answer, 'to answer'], [needs.approve, 'to approve'],
    [needs.proposals, needs.proposals === 1 ? 'proposal' : 'proposals'],
  ]);
  if (title) return { title, note: needs.review + needs.answer + needs.approve > 0 ? start : 'Nothing changes on the board before you approve it.' };
  if (tasks === 0) return { title: 'Nothing on the board yet', note: 'Add a task, or ask an agent to put one here.' };
  if (working > 0) return { title: `${capitalized(countOf(working, 'task is', 'tasks are'))} in progress`, note: 'Nothing needs you right now.' };
  return { title: 'Nothing needs you', note: start };
}
