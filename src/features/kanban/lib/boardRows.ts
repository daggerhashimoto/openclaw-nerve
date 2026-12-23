/** The rows of the board as lists: lanes in order, a card put somewhere else, the neighbour it lands beside. */
import type { KanbanTask, TaskStatus } from '../types';
import type { Place } from './moves';
import type { Anchor } from './taskRequests';
import type { ShownTask } from './taskState';

export function laneOf<T extends KanbanTask>(rows: readonly T[], status: TaskStatus): T[] {
  return rows.filter((task) => task.status === status).sort((a, b) => a.columnOrder - b.columnOrder);
}

/** The card a place lies beside. Cards that a filter hides are not counted by an index, so the server gets this too. */
export function anchorAt(rows: readonly KanbanTask[], id: string, status: TaskStatus, index: number): Anchor | undefined {
  const others = laneOf(rows, status).filter((task) => task.id !== id);
  if (others[index]) return { id: others[index].id, side: 'before' };
  const last = others.at(-1);
  return last && { id: last.id, side: 'after' };
}

/**
 * A place among the cards a list shows, as a place in the whole lane. The top of what shows is the top
 * of the lane; anywhere else the card stays beside the one it was put next to.
 */
export function placeAmong(lane: readonly KanbanTask[], shown: readonly KanbanTask[], id: string, index: number): number {
  if (index <= 0) return 0;
  const all = lane.filter((task) => task.id !== id);
  const before = shown.filter((task) => task.id !== id)[index - 1];
  return before ? all.findIndex((task) => task.id === before.id) + 1 : all.length;
}

/** Where a card lies now, as a place to come back to. */
export function placeOf(rows: readonly KanbanTask[], task: KanbanTask, filtered: boolean): Place {
  const index = Math.max(0, laneOf(rows, task.status).findIndex((row) => row.id === task.id));
  return { status: task.status, index, ...(filtered ? { anchor: anchorAt(rows, task.id, task.status, index) } : {}) };
}

/** Moves a task to `index` in a lane and numbers that lane again. */
export function applyTaskMove<T extends KanbanTask>(rows: readonly T[], id: string, status: TaskStatus, index: number, change: Partial<T> = {}): T[] {
  const moved = rows.find((task) => task.id === id);
  if (!moved) return [...rows];
  const lane = laneOf(rows, status).filter((task) => task.id !== id);
  const at = Math.max(0, Math.min(index, lane.length));
  lane.splice(at, 0, moved);
  const order = new Map(lane.map((task, place) => [task.id, place]));
  return rows.map((task) => {
    if (task.id === id) return { ...task, ...change, status, columnOrder: at };
    const place = task.status === status ? order.get(task.id) : undefined;
    return place === undefined || place === task.columnOrder ? task : { ...task, columnOrder: place };
  });
}

/** A move that is on screen and not yet, or only just, on the server. */
export interface PendingMove {
  key: number;
  id: string;
  /** The task with this id when the move was made. A new task can carry an old one's id. */
  creationId?: string;
  /** Where it goes, or null when it was deleted. */
  to: { status: TaskStatus; index: number } | null;
  how: NonNullable<ShownTask['pending']>;
  /** Set once the server has it: the rows show it by themselves from this version on. */
  version?: number;
}

/** The rows with every move that is under way. A row that has caught up is shown as the server has it. */
export function withPending(rows: readonly KanbanTask[], moves: readonly PendingMove[]): ShownTask[] {
  let shown: ShownTask[] = rows as ShownTask[];
  for (const move of moves) {
    const row = shown.find((task) => task.id === move.id);
    if (!row || row.creationId !== move.creationId || hasLanded(rows, move)) continue;
    shown = move.to === null
      ? shown.filter((task) => task.id !== move.id)
      : applyTaskMove(shown, move.id, move.to.status, move.to.index, { pending: move.how });
  }
  return shown;
}

/** The server's rows already contain this move. */
export function hasLanded(rows: readonly KanbanTask[], move: PendingMove): boolean {
  if (move.version === undefined || move.to === null) return false;
  const row = rows.find((task) => task.id === move.id);
  return row !== undefined && row.version >= move.version;
}
