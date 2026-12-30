import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { useGatewayOptional } from '@/contexts/GatewayContext';
import { gatewayLacks } from '@/lib/gatewayPolicy';
import { isGatewayRefusal } from '@/lib/gatewayRequestError';
import { subscribeToOnlineStatus } from '@/pwa/online';
import type { GatewayEvent } from '@/types';
import {
  changeCard, currentBoard, LIST_BOARDS, LIST_CARDS, MOVE_CARD, NERVE_BOARD, readBoards, readCards, UPDATE_CARD,
  type BoardSelection, type BoardSnapshot, type CardChange, type WorkboardBoard, type WorkboardCard, type WorkboardRead,
} from '../lib/workboard';
import { canReadBoard } from './useBoardPoll';

interface Connection {
  rpc: WorkboardRead;
  subscribe: (fn: (message: GatewayEvent) => void) => () => void;
  connectionEpoch: number;
  isPollDeferred?: () => boolean;
}

export interface Workboard {
  scopeKey: string;
  available: boolean;
  /** The line is down and the chosen board was never read in full. It loads once the line is back. */
  waiting: boolean;
  loading: boolean;
  /** Rows scanned, including archived cards. Only present while building the first snapshot. */
  progress?: { read: number; total: number };
  refreshing: boolean;
  error: string | null;
  boards: WorkboardBoard[];
  /** What the list shows: `all` without the finished ones, unless they are asked for. */
  cards: WorkboardCard[];
  all: WorkboardCard[];
  boardId: BoardSelection;
  setBoardId(id: BoardSelection): void;
  showDone: boolean;
  setShowDone(show: boolean): void;
  unfinishedCount: number;
  doneCount: number;
  refresh(): void;
  /** The gateway takes a new status, a new owner, for a card right now. */
  canMove: boolean;
  canAssign: boolean;
  /** Says why the change did not happen, or nothing. */
  change(card: WorkboardCard, change: CardChange): Promise<string | undefined>;
}
interface View {
  boardId: BoardSelection;
  showDone: boolean;
  boards: WorkboardBoard[];
  cards: WorkboardCard[] | null;
  preview?: { cards: WorkboardCard[]; progress: { read: number; total: number } };
  refreshing: boolean;
  /** Cards changed here, as the gateway answered. A read under way may still bring them as they were. */
  written: ReadonlyMap<string, WorkboardCard>;
  error: string | null;
  /** This gateway offered Workboard, so its picker stays while the line is down. */
  offered?: boolean;
  refusedOn?: number;
}

const EMPTY: WorkboardCard[] = [];
let nextScope = 0;

/** The side panel and the full view share one read, not a poller per component. Only a mounted,
 * visible Tasks surface owns the subscription. A viewer change gets an entirely new store. */
class WorkboardStore {
  readonly scopeKey = `workboard-${++nextScope}`;
  private view: View = { boardId: null, showDone: false, boards: [], cards: null, refreshing: false, written: new Map(), error: null };
  private listeners = new Set<() => void>();
  private snapshots = new Map<string, BoardSnapshot>();
  private readers = 0;
  private connection?: Connection;
  private stop?: () => void;
  private request?: AbortController;
  private scheduled?: number;
  private previewTimer?: number;
  private lastConnection?: number;
  private pending = false;

  readonly viewerEpoch: number;
  constructor(viewerEpoch: number) {
    this.viewerEpoch = viewerEpoch;
  }

  snapshot = () => this.view;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private publish(patch: Partial<View>) {
    this.view = { ...this.view, ...patch };
    for (const notify of this.listeners) notify();
  }

  setShowDone = (showDone: boolean) => {
    if (this.view.showDone !== showDone) this.publish({ showDone });
  };

  setBoardId = (boardId: BoardSelection) => {
    if (this.view.boardId === boardId) return;
    this.cancel();
    this.publish({ boardId, cards: this.connection && boardId !== NERVE_BOARD ? null : this.lastRead(boardId), error: null, refreshing: false });
    if (boardId !== NERVE_BOARD || !this.view.boards.length) void this.load();
  };

  /** What a choice shows while nothing can be read. Null unless every board of it was read in full. */
  private lastRead(boardId: BoardSelection): WorkboardCard[] | null {
    if (boardId === NERVE_BOARD) return EMPTY;
    if (!this.view.offered) return null;
    const cards: WorkboardCard[] = [];
    for (const id of boardId === null ? this.view.boards.map(board => board.id) : [boardId]) {
      const snapshot = this.snapshots.get(id);
      if (!snapshot) return null;
      for (const card of snapshot.cards) cards.push(card);
    }
    return cards;
  }

  private cancel() {
    clearTimeout(this.scheduled);
    this.scheduled = undefined;
    this.pending = false;
    this.request?.abort();
    this.request = undefined;
    clearTimeout(this.previewTimer);
    if (this.view.refreshing) this.publish({ refreshing: false, preview: undefined });
  }

  /** One trailing read even if an update arrives on every page of a large board. */
  private invalidate = () => {
    if (this.view.boardId === NERVE_BOARD || !canReadBoard() || this.scheduled) return;
    if (this.request) {
      this.pending = true;
      return;
    }
    this.scheduled = window.setTimeout(() => {
      this.scheduled = undefined;
      void this.load();
    }, 1_000);
  };

  refresh = () => { void this.load(true); };

  change = async (card: WorkboardCard, change: CardChange): Promise<string | undefined> => {
    if (!this.connection) return 'Not connected.';
    const { card: now, problem, unsure } = await changeCard(this.connection.rpc, card, change);
    if (now) this.publish({ written: new Map(this.view.written).set(now.id, now) });
    if (unsure) this.invalidate();
    return problem;
  };

  /** Never put a partial board into the complete snapshot cache. Only copy references to the
   * projected cards when publishing, not a copy per page or any of the raw gateway history. */
  private previews(completed: WorkboardCard[], total: number) {
    let nextAt = 0;
    let shownOpen = false;
    this.publish({ preview: { cards: EMPTY, progress: { read: 0, total } } });
    return (read: number, page: ReadonlyMap<string, WorkboardCard> | undefined, hasOpen: boolean) => {
      clearTimeout(this.previewTimer);
      const show = () => {
        const cards = completed.slice();
        if (page) for (const card of page.values()) cards.push(card);
        shownOpen ||= hasOpen;
        nextAt = Date.now() + 500;
        this.publish({ preview: { cards, progress: { read: Math.min(read, total), total } } });
      };
      const delay = nextAt - Date.now();
      if (delay <= 0 || (hasOpen && !shownOpen)) show();
      else this.previewTimer = window.setTimeout(show, delay);
    };
  }

  private async load(force = false) {
    const connection = this.connection;
    if (!connection || this.request || !canReadBoard() || this.view.refusedOn === connection.connectionEpoch) return;
    if (!force && connection.isPollDeferred?.()) {
      this.invalidate();
      return;
    }
    const request = new AbortController();
    this.request = request;
    const { signal } = request;
    const { rpc } = connection;
    this.publish({ refreshing: true, error: null });
    try {
      const boards = await readBoards(rpc);
      if (signal.aborted) return;
      const ids = new Set(boards.map(b => b.id));
      for (const id of this.snapshots.keys()) if (!ids.has(id)) this.snapshots.delete(id);
      const selected = this.view.boardId;
      const boardId: BoardSelection = typeof selected === 'string' && !ids.has(selected) ? null : selected;
      // Never leave an archived board on screen if a subsequent page fails.
      const removed = boardId !== selected || this.view.cards?.some(card => !ids.has(card.boardId));
      this.publish({ boards, boardId, offered: true, refusedOn: undefined, ...(removed && { cards: null }) });
      if (boardId === NERVE_BOARD) return;

      const reconnect = this.lastConnection !== undefined && this.lastConnection !== connection.connectionEpoch;
      const changed = this.view.cards === null || boards.some(board =>
        (boardId === null || boardId === board.id) && !currentBoard(this.snapshots.get(board.id), board));
      if (!force && !reconnect && !changed) return;
      const cards: WorkboardCard[] = [];
      const scope = boardId === null ? boards : boards.filter(board => board.id === boardId);
      const preview = this.view.cards === null
        ? this.previews(cards, scope.reduce((sum, board) => sum + board.total, 0))
        : undefined;
      let completed = 0;
      for (const board of scope) {
        let snapshot = this.snapshots.get(board.id);
        if (force || reconnect || !snapshot || !currentBoard(snapshot, board)) {
          snapshot = await readCards(rpc, board, snapshot, signal, preview
            ? (read, rows, hasOpen) => preview(completed + read, rows, hasOpen)
            : undefined);
          if (signal.aborted) return;
          this.snapshots.set(board.id, snapshot);
        }
        for (const card of snapshot.cards) cards.push(card);
        completed += board.total;
        if (preview && board !== scope.at(-1)) {
          preview(completed, undefined, snapshot.cards.some(card => card.status !== 'done'));
        }
      }
      this.lastConnection = connection.connectionEpoch;
      this.publish({ cards, preview: undefined });
    } catch (error) {
      if (signal.aborted) return;
      if (isGatewayRefusal(error) && (error.code === 'FORBIDDEN' || error.code === 'UNAUTHORIZED'
        || error.code === 'INVALID_REQUEST' && /unknown method|missing scope|permission denied/i.test(error.message))) {
        this.snapshots.clear();
        this.publish({ refusedOn: connection.connectionEpoch, offered: false, boards: [], cards: null, preview: undefined });
      } else {
        this.publish({ error: 'Could not load Workboard. Try refreshing.', preview: undefined });
      }
    } finally {
      if (!signal.aborted) {
        clearTimeout(this.previewTimer);
        this.request = undefined;
        this.publish({ refreshing: false });
        if (this.pending) {
          this.pending = false;
          this.invalidate();
        }
      }
    }
  }

  activate(connection: Connection) {
    if (++this.readers === 1) {
      this.connection = connection;
      let previousEpoch: string | undefined;
      let previousRevision: number | undefined;
      const unsubscribe = connection.subscribe(({ event, payload }) => {
        if (event !== 'plugin.workboard.changed') return;
        // Session-only updates advance the event sequence but not cardsRevision.
        const change = payload as { epoch?: string; cardsRevision?: number } | undefined;
        if (change?.cardsRevision !== undefined && change.epoch === previousEpoch && change.cardsRevision === previousRevision) return;
        previousEpoch = change?.epoch;
        previousRevision = change?.cardsRevision;
        this.invalidate();
      });
      const onVisibility = () => {
        if (!canReadBoard()) this.cancel();
        else if (this.view.boardId !== NERVE_BOARD || !this.view.boards.length) void this.load();
      };
      document.addEventListener('visibilitychange', onVisibility);
      const offOnline = subscribeToOnlineStatus(onVisibility);
      // A missed notification costs a catalog read, not another download of every completed card.
      const fallback = setInterval(() => {
        if (this.view.boardId !== NERVE_BOARD) void this.load();
      }, 60_000);
      this.stop = () => {
        clearInterval(fallback);
        offOnline();
        document.removeEventListener('visibilitychange', onVisibility);
        unsubscribe();
        this.cancel();
        this.connection = undefined;
        // A choice made on a line that was already dead has asked for cards that will not come.
        if (this.view.cards === null) this.publish({ cards: this.lastRead(this.view.boardId) });
      };
      // Let explicit local task links select Nerve before the first request.
      queueMicrotask(() => {
        if (this.connection === connection) onVisibility();
      });
    }
    return () => {
      if (--this.readers === 0) {
        this.stop?.();
        this.stop = undefined;
      }
    };
  }
}

// useWebSocket's rpc is stable across reconnects. Its viewerEpoch changes on identity/gateway changes.
const stores = new WeakMap<WorkboardRead, WorkboardStore>();
const withoutGateway = new WorkboardStore(0);
function storeFor(rpc: WorkboardRead | undefined, viewerEpoch: number) {
  if (!rpc) return withoutGateway;
  let store = stores.get(rpc);
  if (!store || store.viewerEpoch !== viewerEpoch) {
    store = new WorkboardStore(viewerEpoch);
    stores.set(rpc, store);
  }
  return store;
}

export function useWorkboard(active = true): Workboard {
  const gateway = useGatewayOptional();
  const { rpc, subscribe, methods, connectionEpoch = 0, connectionState, viewerEpoch = 0, isPollDeferred } = gateway ?? {};
  const store = storeFor(rpc, viewerEpoch);
  const view = useSyncExternalStore(store.subscribe, store.snapshot);
  const connected = connectionState === 'connected' && !!methods?.has(LIST_BOARDS) && methods.has(LIST_CARDS)
    && !!rpc && !!subscribe && connectionEpoch !== view.refusedOn;
  const offline = connectionState === 'reconnecting' && view.offered === true && !gatewayLacks(methods, LIST_BOARDS, LIST_CARDS);
  const available = connected || offline;
  useEffect(() => {
    if (!active || !connected) return;
    return store.activate({ rpc, subscribe, connectionEpoch, isPollDeferred });
  }, [active, connected, store, rpc, subscribe, connectionEpoch, isPollDeferred]);

  const read = view.cards ?? view.preview?.cards ?? EMPTY;
  const all = useMemo(() => (view.written.size === 0 ? read : read.map((card) => {
    const mine = view.written.get(card.id);
    return mine && mine.boardId === card.boardId && mine.updatedAt > card.updatedAt ? mine : card;
  })), [read, view.written]);
  const { cards, unfinishedCount, doneCount } = useMemo(() => {
    const unfinished = all.filter(card => card.status !== 'done');
    return { cards: view.showDone ? all : unfinished, unfinishedCount: unfinished.length, doneCount: all.length - unfinished.length };
  }, [all, view.showDone]);
  const waiting = offline && view.cards === null;
  const error = waiting ? null : view.error;
  const loading = connected && active && view.boardId !== NERVE_BOARD && view.cards === null && !error;
  return {
    scopeKey: store.scopeKey, available, waiting, loading, refreshing: available && active && !loading && view.refreshing,
    error, boards: view.boards, cards, all, unfinishedCount, doneCount, progress: view.preview?.progress,
    boardId: view.boardId, setBoardId: store.setBoardId,
    showDone: view.showDone, setShowDone: store.setShowDone, refresh: store.refresh,
    canMove: connected && !!methods?.has(MOVE_CARD), canAssign: connected && !!methods?.has(UPDATE_CARD), change: store.change,
  };
}
