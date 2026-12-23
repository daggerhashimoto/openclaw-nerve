/**
 * What a move does. Into In progress starts the card's agent, and out of it stops the agent. This
 * module holds the table of moves: which requests each one is made of and in which order, with
 * which version, what is said afterwards, what its Undo does, and what a refusal means.
 *
 * Nothing here knows the screen. The card has moved there before the first request goes out; the
 * hook useTaskMoves does that and puts the card back when a move is refused.
 */
import type { KanbanTask, TaskStatus } from '../types';
import { assigneeAgentId } from '../tone';
import { TaskRequestError, type Anchor, type TaskRequests } from './taskRequests';
import { workedBefore, type ShownTask } from './taskState';
import type { FetchTasksOutcome } from '../hooks/useBoardPoll';

export const WORK_LANE: TaskStatus = 'in-progress';

/** The lanes the server starts a task from. */
const STARTS_FROM: readonly TaskStatus[] = ['backlog', 'todo'];

/** A place in a lane. The index counts the cards on screen, without the card itself. */
export interface Place {
  status: TaskStatus;
  index: number;
  /** Sent while a search or a filter hides cards, so those keep their place. */
  anchor?: Anchor;
}

/**
 * starts: its agent goes to work. stops: the agent on it is stopped. cannot-start: the gateway
 * starts no agents, so only the card moves. unread: the last run ended and its answer is still to
 * be read, and the server starts no other one before that.
 */
export type MoveEffect = 'starts' | 'stops' | 'cannot-start' | 'unread';

export function effectOf(task: ShownTask, status: TaskStatus, canStart = true): MoveEffect | null {
  if (task.status === status) return null;
  if (task.run?.status === 'running' || task.pending === 'starts') return 'stops';
  // Your own card, or nobody's, only moves: a start would send it to the gateway's default agent
  if (status !== WORK_LANE || !assigneeAgentId(task.assignee)) return null;
  if (task.run?.resultUnavailable) return 'unread';
  return canStart ? 'starts' : 'cannot-start';
}

/** What the label under a card in the hand says, or null when a drop only moves the card. */
export function dropWords(effect: MoveEffect | null, name: string, again = false): string | null {
  switch (effect) {
    case 'starts': return `Dropping here starts ${name}${again ? ' again' : ''}`;
    case 'stops': return `Dropping here stops ${name}`;
    case 'cannot-start': return 'This gateway cannot start agents from here';
    case 'unread': return 'Read its last result first';
    default: return null;
  }
}

/** The way back, as data: it is run by undoMove. */
export interface Undo {
  id: string;
  to: Place;
  /** Undoing stops this agent. */
  stops?: string;
  /** A start clears the result of the last run. Going back brings it along. */
  result?: { text: string; at: number };
}

export interface Moved {
  /** The task as the server has it now. Its version goes into the next request. */
  task: KanbanTask;
  /** One sentence or two for the toast. Empty for a move within a lane. */
  said: string;
  undo?: Undo;
  /** The gateway turned out to start no agents, so from now on nothing promises one. */
  unsupported?: true;
}

/** A move that did not happen, or only in part. */
export class MoveRefused extends Error {
  /** Somebody else changed the task: the board has to be read again before anything is said. */
  readonly stale: boolean;
  /** This gateway starts no agents. */
  readonly unsupported: boolean;

  constructor(words: string, { stale = false, unsupported = false } = {}) {
    super(words);
    this.name = 'MoveRefused';
    this.stale = stale;
    this.unsupported = unsupported;
  }
}

/** Said after the board was read again, and different when that failed or was overtaken. */
export function conflictWords(outcome: FetchTasksOutcome): string {
  if (outcome === 'failed') return 'Task was modified by someone else, but refreshing the board failed';
  if (outcome === 'superseded') return 'Task was modified by someone else (refreshing board)';
  return 'Task was modified by someone else (board refreshed)';
}

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** The reason in a refusal, as a sentence. */
export function reasonWords(err: unknown): string {
  // fetch() itself failed: there was no answer
  if (err instanceof TypeError) return 'Nerve did not answer.';
  return sentence(err instanceof Error && err.message ? err.message : 'The server gave no reason');
}

const UNSUPPORTED = 501;

function isUnsupported(err: unknown): boolean {
  return err instanceof TaskRequestError && err.status === UNSUPPORTED;
}

/** Somebody else was faster: the version, the neighbour or the run is not what this window saw. */
function isStale(err: unknown): boolean {
  return err instanceof TaskRequestError
    && (err.status === 404 || ['version_conflict', 'anchor_changed', 'duplicate_execution', 'invalid_transition'].includes(err.code));
}

/** What a failed request means for the person who made the move. */
export function refusalOf(err: unknown, words: string): MoveRefused {
  if (err instanceof MoveRefused) return err;
  if (isUnsupported(err)) return new MoveRefused(`${words} This gateway cannot start agents from here.`, { unsupported: true });
  if (err instanceof TaskRequestError && err.code === 'anchor_changed') {
    return new MoveRefused('The card beside it moved meanwhile, so nothing was changed. Try again.', { stale: true });
  }
  if (err instanceof TaskRequestError && err.status === 404) return new MoveRefused('This task is gone from the board.', { stale: true });
  // The words for a conflict follow once the board was read again
  if (isStale(err)) return new MoveRefused('', { stale: true });
  return new MoveRefused(`${words} ${reasonWords(err)}`);
}

export interface MoveContext {
  requests: TaskRequests;
  /** The task as this window shows it. */
  task: ShownTask;
  /** The newest version this window knows: the one shown, or the one its own last request returned. */
  version: number;
  /** Its place on screen, for the way back. */
  from: Place;
  /** The agent's name, for the sentences. */
  name: string;
  canStart: boolean;
  laneTitle: (status: TaskStatus) => string;
}

function reorder({ requests, task }: MoveContext, version: number, to: Place): Promise<KanbanTask> {
  return requests.reorder(task.id, {
    version, targetStatus: to.status, targetIndex: to.index, ...(to.anchor ? { anchor: to.anchor } : {}),
  });
}

/** What a start would clear, read before it does. Only tasks that have a result need the request. */
async function keepResult({ requests, task }: MoveContext): Promise<Undo['result']> {
  if (!task.resultAt) return undefined;
  const full = task.result ? task : await requests.read(task.id).catch(() => null);
  return full?.result ? { text: full.result, at: task.resultAt } : undefined;
}

/**
 * Starts the card's agent. The server takes a card from Backlog or To do only, so any other one goes
 * to the top of To do first. A started card lands at the end of In progress; `to` puts it where it
 * was dropped, with the version the start returned.
 */
export async function startTask(context: MoveContext, to: Place | null): Promise<Moved> {
  const { requests, task, version, from, name } = context;
  const refused = `${name} could not start.`;
  const again = workedBefore(task) ? ' again' : '';
  const result = await keepResult(context);
  const viaTodo = !STARTS_FROM.includes(task.status);
  let seen = version;
  if (viaTodo) {
    const waiting = await reorder(context, version, { status: 'todo', index: 0 }).catch((err: unknown) => { throw refusalOf(err, refused); });
    seen = waiting.version;
  }

  let started: KanbanTask;
  try {
    started = await requests.execute(task.id, { version: seen, creationId: task.creationId ?? null });
  } catch (err) {
    if (isUnsupported(err) && to) {
      const moved = await reorder(context, seen, to).catch((later: unknown) => { throw refusalOf(later, 'The task was not moved.'); });
      return {
        task: moved,
        said: `Moved to ${context.laneTitle(to.status)}. This gateway cannot start agents from here.`,
        undo: { id: task.id, to: from },
        unsupported: true,
      };
    }
    // It only went to To do to be started
    if (viaTodo) await reorder(context, seen, from).catch(() => undefined);
    throw refusalOf(err, refused);
  }

  let last = started;
  if (to) {
    try {
      last = await reorder(context, started.version, to);
    } catch (err) {
      const now = err instanceof TaskRequestError ? err.latest : undefined;
      // The start failed right away: the server has ended the run and taken the card back to To do
      if (now?.run?.status === 'error') throw new MoveRefused(`${refused} ${sentence(now.run.error ?? 'The server gave no reason')}`, { stale: true });
      // Otherwise the agent is at work, and only the place in the lane is not the one that was picked
      last = now ?? started;
    }
  }
  return { task: last, said: `${name} started${again}.`, undo: { id: task.id, to: from, stops: name, result } };
}

/** Any move of a card to a place in a lane. */
export async function moveTask(context: MoveContext, to: Place): Promise<Moved> {
  const { task, version, from, name, canStart, laneTitle } = context;
  const effect = effectOf(task, to.status, canStart);
  if (effect === 'unread') {
    throw new MoveRefused(`${name} cannot start before its last result was read. Press Read it again on the card.`);
  }
  if (effect === 'starts') return startTask(context, to);
  const moved = await reorder(context, version, to).catch((err: unknown) => { throw refusalOf(err, 'The task was not moved.'); });
  if (task.status === to.status) return { task: moved, said: '' };
  const said = `Moved to ${laneTitle(to.status)}.`;
  // A run that was cut short cannot go on, so there is no way back from that
  if (effect === 'stops') return { task: moved, said: `${said} ${name} stopped.` };
  return { task: moved, said, undo: { id: task.id, to: from } };
}

/** The operator's OK. The card goes on top of Done. */
export async function approveTask(context: MoveContext): Promise<Moved> {
  const { requests, task, version, from } = context;
  const approved = await requests.approve(task.id, { version }).catch((err: unknown) => { throw refusalOf(err, 'The task was not approved.'); });
  // It is approved whatever happens now; only its place in Done could be another one
  const last = await reorder(context, approved.version, { status: 'done', index: 0 }).catch(() => approved);
  return { task: last, said: 'Approved.', undo: { id: task.id, to: from } };
}

/** Back to the agent with a note. The rejection alone only returns the card to To do, so a start follows. */
export async function sendBack(context: MoveContext, note: string, starts: boolean): Promise<Moved> {
  const { requests, task, version, name, canStart } = context;
  const returned = await requests.reject(task.id, { version, note }).catch((err: unknown) => { throw refusalOf(err, 'The task was not sent back.'); });
  if (!starts) return { task: returned, said: 'Sent back.' };
  if (!canStart) return { task: returned, said: 'Sent back. This gateway cannot start agents from here.' };
  try {
    const started = await requests.execute(task.id, { version: returned.version, creationId: task.creationId ?? null });
    return { task: started, said: `Sent back. ${name} is on it again.` };
  } catch (err) {
    // The note is saved with the task, so nothing that was written is lost
    const words = `Sent back, but ${name} could not start.`;
    return { task: returned, said: refusalOf(err, words).message || words, ...(isUnsupported(err) ? { unsupported: true } : {}) };
  }
}

/** Reads the answer of a run whose result is missing. */
export async function readResultAgain(context: MoveContext): Promise<Moved> {
  const { requests, task, version } = context;
  try {
    const found = await requests.retryResult(task.id, { version, sessionKey: task.run?.sessionKey ?? '' });
    return { task: found, said: 'The result is here. It waits for your review.' };
  } catch (err) {
    if (err instanceof TaskRequestError && err.code === 'result_unavailable') {
      throw new MoveRefused('The result still cannot be read. Try again later.');
    }
    throw refusalOf(err, 'The result could not be read.');
  }
}

/** Puts a card back where it was. After a start that stops the agent, as leaving In progress always does. */
export async function undoMove(
  requests: TaskRequests, undo: Undo, version: number, laneTitle: (status: TaskStatus) => string,
): Promise<Moved> {
  const { id, to, stops, result } = undo;
  const place = (at: number, { status, index, anchor }: Place) => requests.reorder(id, {
    version: at, targetStatus: status, targetIndex: index, ...(anchor ? { anchor } : {}),
  });
  let back: KanbanTask;
  try {
    // A card that was started where it lay has to leave the lane once, or its agent goes on
    const at = stops && to.status === WORK_LANE ? (await place(version, { status: 'todo', index: 0 })).version : version;
    back = await place(at, to).catch((err: unknown) => {
      if (!(err instanceof TaskRequestError) || err.code !== 'anchor_changed') throw err;
      // Its old neighbour is gone from there. The lane still is the right one.
      return place(at, { status: to.status, index: to.index });
    });
  } catch (err) {
    const now = err instanceof TaskRequestError ? err.latest : undefined;
    if (stops && now && now.run?.status !== 'running') {
      throw new MoveRefused(`${stops} is no longer working on it, so nothing was undone.`, { stale: true });
    }
    throw refusalOf(err, 'The move was not undone.');
  }
  if (result) {
    back = await requests.update(id, { version: back.version, result: result.text, resultAt: result.at }).catch(() => back);
  }
  return { task: back, said: stops ? `${stops} stopped. The card is back in ${laneTitle(to.status)}.` : '' };
}
