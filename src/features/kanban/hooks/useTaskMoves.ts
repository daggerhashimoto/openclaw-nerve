import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { isAhead, useOnTheWay } from '@/features/attention/onTheWay';
import type { ToastMessage } from '@/hooks/useToast';
import type { FetchTasksOutcome } from './useBoardPoll';
import type { KanbanTask, TaskStatus } from '../types';
import { anchorAt, hasLanded, laneOf, placeOf, withPending, type PendingMove } from '../lib/boardRows';
import {
  approveTask, conflictWords, dropWords, effectOf, moveTask, MoveRefused, readResultAgain, refusalOf, sendBack, startTask,
  undoMove, WORK_LANE, type MoveContext, type Moved, type MoveEffect, type Place, type Undo,
} from '../lib/moves';
import { TaskRequestError, taskRequests } from '../lib/taskRequests';
import { taskAgentId, workedBefore, type ShownTask } from '../lib/taskState';

interface Options {
  /** The rows as the server last sent them. */
  rows: KanbanTask[];
  /** A search or a filter hides some of the board. */
  filtered: boolean;
  fetchTasks: (options?: { silent?: boolean }) => Promise<FetchTasksOutcome>;
  laneTitle: (status: TaskStatus) => string;
  /** The name of an agent, by its id. */
  nameOf: (agentId: string) => string;
  /** False when the gateway has no way to start an agent. */
  canStart: boolean;
  /** Says what happened where the operator looks: the board's toast, or the panel's. */
  tell: (toast: ToastMessage) => void;
}

export interface TaskMoves {
  /** The board with every move that is still on its way. Draw this, not the rows of useKanban. */
  rows: ShownTask[];
  /** What a move returned last, by task: a page can be open for a task that the rows leave out. */
  returned: ReadonlyMap<string, KanbanTask>;
  /** This gateway starts agents. */
  canStart: boolean;
  /** The move of a task that is still under way. */
  underWay: (id: string) => PendingMove | undefined;
  effectOf: (task: ShownTask, status: TaskStatus) => MoveEffect | null;
  /** What the label under a card says over a lane. */
  dropWords: (task: ShownTask, status: TaskStatus) => string | null;
  move: (task: ShownTask, status: TaskStatus, index: number) => void;
  /** Starts the card's agent. A card that lies in In progress already keeps its place. */
  start: (task: ShownTask) => void;
  /** Stops the agent and puts the card on top of To do. */
  stop: (task: ShownTask) => void;
  approve: (task: ShownTask) => void;
  /** Resolves with whether the note reached the task, so what was written is only let go then. */
  sendBack: (task: ShownTask, note: string) => Promise<boolean>;
  readAgain: (task: ShownTask) => Promise<void>;
  /** Takes the card away at once. The request waits until Undo is over. */
  remove: (task: ShownTask) => void;
}

type Work = (context: MoveContext) => Promise<Moved>;

/**
 * Makes the moves of moves.ts: the card is there at once, the requests follow one after the other,
 * and the toast says what happened, with Undo where there is a way back.
 */
export function useTaskMoves({ rows, filtered, fetchTasks, laneTitle, nameOf, canStart: gatewayStarts, tell }: Options): TaskMoves {
  const [pending, setPending] = useState<PendingMove[]>([]);
  const [refusesStarts, setRefusesStarts] = useState(false);
  const [returned, setReturned] = useState<ReadonlyMap<string, KanbanTask>>(() => new Map());
  const canStart = gatewayStarts && !refusesStarts;
  // What was decided on the Desk and is on its way there stands on the board already, as a move of one's own does
  const decided = useOnTheWay('tasks');
  const fromDesk = useMemo(() => rows.flatMap(({ id, creationId, version, status }): PendingMove[] => {
    const decision = decided.get(id);
    if (!isAhead(decision, version) || decision.to === status) return [];
    return [{ key: 0, id, creationId, to: { status: decision.to, index: laneOf(rows, decision.to).length }, how: decision.how, version: decision.version }];
  }), [rows, decided]);
  const shown = useMemo(() => withPending(withPending(rows, fromDesk), pending), [rows, fromDesk, pending]);

  // A move ends in a render later than the one it was made in, and needs what is known by then
  const latest = useRef({ shown, filtered, fetchTasks, laneTitle, nameOf, canStart, tell });
  useLayoutEffect(() => {
    latest.current = { shown, filtered, fetchTasks, laneTitle, nameOf, canStart, tell };
  });
  const nextKey = useRef(1);
  // The versions this window's own requests returned, for a second move before the board was read again
  const own = useRef(new Map<string, { creationId?: string; version: number }>());
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  if (pending.some((move) => hasLanded(rows, move))) {
    setPending((moves) => moves.filter((move) => !hasLanded(rows, move)));
  }

  const versionOf = useCallback((task: KanbanTask) => {
    const known = own.current.get(task.id);
    return known && known.creationId === task.creationId ? Math.max(known.version, task.version) : task.version;
  }, []);

  const drop = useCallback((key: number) => setPending((moves) => moves.filter((move) => move.key !== key)), []);

  /** Runs one move after those before it. Says how it ended, and keeps the screen and the server together. */
  const run = useCallback((task: KanbanTask, move: Omit<PendingMove, 'key' | 'id' | 'creationId'> | null, work: () => Promise<Moved>, words: string, wayBack?: (undo: Undo) => void): Promise<boolean> => {
    const key = nextKey.current;
    nextKey.current += 1;
    if (move) setPending((moves) => [...moves, { ...move, key, id: task.id, creationId: task.creationId }]);

    const ended = queue.current.then(async () => {
      let moved: Moved;
      try {
        moved = await work();
      } catch (err) {
        const refused = err instanceof MoveRefused ? err : refusalOf(err, words);
        if (refused.unsupported) setRefusesStarts(true);
        // The card goes straight to where the server has it, and only then is anything said
        const outcome = await latest.current.fetchTasks({ silent: true });
        drop(key);
        latest.current.tell({ text: refused.message || conflictWords(outcome) });
        return false;
      }
      if (moved.unsupported) setRefusesStarts(true);
      own.current.set(task.id, { creationId: moved.task.creationId, version: moved.task.version });
      setReturned((known) => new Map(known).set(task.id, moved.task));
      if (move) setPending((moves) => moves.map((one) => (one.key === key ? { ...one, version: moved.task.version } : one)));
      if (moved.said || moved.undo) {
        const { undo } = moved;
        latest.current.tell({ text: moved.said, ...(undo && wayBack ? { undo: () => wayBack(undo) } : {}) });
      }
      if (await latest.current.fetchTasks({ silent: true }) === 'ok') drop(key);
      return true;
    });
    queue.current = ended.catch(() => undefined);
    return ended;
  }, [drop]);

  const takeBack = useCallback((task: KanbanTask, undo: Undo) => {
    void run(
      task,
      { to: { status: undo.to.status, index: undo.to.index }, how: undo.stops ? 'stops' : 'moves' },
      () => undoMove(taskRequests, undo, versionOf(task), latest.current.laneTitle),
      'The move was not undone.',
    );
  }, [run, versionOf]);

  const perform = useCallback((task: ShownTask, move: Omit<PendingMove, 'key' | 'id' | 'creationId'> | null, work: Work, words: string) => {
    const now = latest.current;
    const from = placeOf(now.shown, task, now.filtered);
    const name = now.nameOf(taskAgentId(task) ?? '');
    return run(task, move, () => work({
      requests: taskRequests,
      task,
      version: versionOf(task),
      from,
      name,
      canStart: latest.current.canStart,
      laneTitle: latest.current.laneTitle,
    }), words, (undo) => takeBack(task, undo));
  }, [run, takeBack, versionOf]);

  /** A place with the neighbour the server needs while cards are hidden. */
  const placeIn = useCallback((task: KanbanTask, status: TaskStatus, index: number): Place => {
    const { shown: now, filtered: hides } = latest.current;
    return { status, index, ...(hides ? { anchor: anchorAt(now, task.id, status, index) } : {}) };
  }, []);

  // The last one counts: a card can be moved again before the first move is through
  const underWay = useCallback((id: string) => [...fromDesk, ...pending].filter((one) => one.id === id && one.version === undefined).at(-1), [fromDesk, pending]);
  const effect = useCallback((task: ShownTask, status: TaskStatus) => effectOf(task, status, canStart), [canStart]);
  const words = useCallback(
    (task: ShownTask, status: TaskStatus) => dropWords(effectOf(task, status, canStart), nameOf(taskAgentId(task) ?? ''), workedBefore(task)),
    [canStart, nameOf],
  );

  const move = useCallback((task: ShownTask, status: TaskStatus, index: number) => {
    const to = placeIn(task, status, index);
    const does = effectOf(task, status, latest.current.canStart);
    // The server would refuse it, and the card stays where it is
    const how = does === 'unread' ? null : { to: { status, index }, how: does === 'starts' || does === 'stops' ? does : 'moves' as const };
    void perform(task, how, (context) => moveTask(context, to), 'The task was not moved.');
  }, [perform, placeIn]);

  const start = useCallback((task: ShownTask) => {
    const { shown: now } = latest.current;
    const stays = task.status === WORK_LANE;
    const at = stays ? placeOf(now, task, latest.current.filtered) : null;
    const index = at?.index ?? laneOf(now, WORK_LANE).length;
    void perform(task, { to: { status: WORK_LANE, index }, how: 'starts' }, (context) => startTask(context, at), 'The agent could not start.');
  }, [perform]);

  const stop = useCallback((task: ShownTask) => {
    void perform(task, { to: { status: 'todo', index: 0 }, how: 'stops' }, (context) => moveTask(context, { status: 'todo', index: 0 }), 'The agent was not stopped.');
  }, [perform]);

  const approve = useCallback((task: ShownTask) => {
    void perform(task, { to: { status: 'done', index: 0 }, how: 'moves' }, approveTask, 'The task was not approved.');
  }, [perform]);

  const returnTask = useCallback((task: ShownTask, note: string) => {
    const starts = taskAgentId(task) !== null;
    const to = starts && latest.current.canStart
      ? { status: WORK_LANE, index: laneOf(latest.current.shown, WORK_LANE).length }
      : { status: 'todo', index: laneOf(latest.current.shown, 'todo').length };
    return perform(task, { to, how: to.status === WORK_LANE ? 'starts' : 'moves' }, (context) => sendBack(context, note, starts), 'The task was not sent back.');
  }, [perform]);

  const readAgain = useCallback(async (task: ShownTask) => {
    await perform(task, null, readResultAgain, 'The result could not be read.');
  }, [perform]);

  // Deletes that wait for their Undo. A page that is hidden or closed sends them, so nothing done is lost.
  const waiting = useRef(new Map<number, () => void>());
  const remove = useCallback((task: ShownTask) => {
    const key = nextKey.current;
    nextKey.current += 1;
    setPending((moves) => [...moves, { key, id: task.id, creationId: task.creationId, to: null, how: 'moves' }]);
    const sendNow = () => {
      if (!waiting.current.delete(key)) return;
      // Somebody who starts or changes it while Undo is there keeps it
      taskRequests.remove(task.id, versionOf(task)).then(
        async () => { if (await latest.current.fetchTasks({ silent: true }) === 'ok') drop(key); },
        async (err: unknown) => {
          // The card comes back as it is now, and only then is anything said
          const read = latest.current.fetchTasks({ silent: true });
          if (err instanceof TaskRequestError && err.code === 'version_conflict') await read;
          drop(key);
          // It was deleted elsewhere meanwhile, which is what was asked for
          if (err instanceof TaskRequestError && err.status === 404) return;
          latest.current.tell({ text: err instanceof TaskRequestError && err.code === 'version_conflict'
            ? `“${task.title}” was changed by someone else meanwhile, so it was not deleted.`
            : refusalOf(err, 'The task was not deleted.').message });
        },
      );
    };
    waiting.current.set(key, sendNow);
    latest.current.tell({
      text: 'Task deleted.',
      undo: () => {
        waiting.current.delete(key);
        drop(key);
      },
      onGone: sendNow,
    });
  }, [drop, versionOf]);

  // The server has it, and the rows do not yet
  const behind = fromDesk.some(({ version }) => version !== undefined);
  useEffect(() => {
    if (behind) void latest.current.fetchTasks({ silent: true });
  }, [behind]);

  useEffect(() => {
    const flush = () => {
      if (waiting.current.size === 0) return;
      for (const sendNow of [...waiting.current.values()]) sendNow();
      // Undo can no longer keep its word
      latest.current.tell({ text: 'Task deleted.' });
    };
    const onVisibility = () => { if (document.visibilityState === 'hidden') flush(); };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  return useMemo(() => ({
    rows: shown, returned, canStart, underWay, effectOf: effect, dropWords: words, move, start, stop, approve, sendBack: returnTask, readAgain, remove,
  }), [shown, returned, canStart, underWay, effect, words, move, start, stop, approve, returnTask, readAgain, remove]);
}
