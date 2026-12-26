import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { useGatewayOptional } from '@/contexts/GatewayContext';
import { isGatewayRefusal } from '@/lib/gatewayRequestError';
import { subscribeToOnlineStatus } from '@/pwa/online';
import type { GatewayEvent } from '@/types';
import {
  currentBoard, LIST_BOARDS, LIST_CARDS, NERVE_BOARD, readBoards, readCards,
  type BoardSelection, type BoardSnapshot, type WorkboardBoard, type WorkboardCard, type WorkboardRead,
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
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  boards: WorkboardBoard[];
  cards: WorkboardCard[];
  boardId: BoardSelection;
  setBoardId(id: BoardSelection): void;
  showDone: boolean;
  setShowDone(show: boolean): void;
  unfinishedCount: number;
  doneCount: number;
  refresh(): void;
}
interface View {
  boardId: BoardSelection;
  showDone: boolean;
  boards: WorkboardBoard[];
  cards: WorkboardCard[] | null;
  refreshing: boolean;
  error: string | null;
  refusedOn?: number;
}

const EMPTY: WorkboardCard[] = [];
let nextScope = 0;

/** The side panel and the full view share one read, not a poller per component. Only a mounted,
 * visible Tasks surface owns the subscription. A viewer change gets an entirely new store. */
class WorkboardStore {
  readonly scopeKey = `workboard-${++nextScope}`;
  private view: View = { boardId: null, showDone: false, boards: [], cards: null, refreshing: false, error: null };
  private listeners = new Set<() => void>();
  private snapshots = new Map<string, BoardSnapshot>();
  private readers = 0;
  private connection?: Connection;
  private stop?: () => void;
  private request?: AbortController;
  private scheduled?: number;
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
    this.publish({ boardId, cards: boardId === NERVE_BOARD ? EMPTY : null, error: null, refreshing: false });
    if (boardId !== NERVE_BOARD || !this.view.boards.length) void this.load();
  };

  private cancel() {
    clearTimeout(this.scheduled);
    this.scheduled = undefined;
    this.pending = false;
    this.request?.abort();
    this.request = undefined;
    if (this.view.refreshing) this.publish({ refreshing: false });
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
      this.publish({ boards, boardId, refusedOn: undefined, ...(removed && { cards: null }) });
      if (boardId === NERVE_BOARD) return;

      const reconnect = this.lastConnection !== undefined && this.lastConnection !== connection.connectionEpoch;
      const changed = this.view.cards === null || boards.some(board =>
        (boardId === null || boardId === board.id) && !currentBoard(this.snapshots.get(board.id), board));
      if (!force && !reconnect && !changed) return;
      const cards: WorkboardCard[] = [];
      for (const board of boards) {
        if (boardId !== null && board.id !== boardId) continue;
        let snapshot = this.snapshots.get(board.id);
        if (force || reconnect || !snapshot || !currentBoard(snapshot, board)) {
          snapshot = await readCards(rpc, board, snapshot, signal);
          if (signal.aborted) return;
          this.snapshots.set(board.id, snapshot);
        }
        for (const card of snapshot.cards) cards.push(card);
      }
      this.lastConnection = connection.connectionEpoch;
      this.publish({ cards });
    } catch (error) {
      if (signal.aborted) return;
      if (isGatewayRefusal(error) && (error.code === 'FORBIDDEN' || error.code === 'UNAUTHORIZED'
        || error.code === 'INVALID_REQUEST' && /unknown method|missing scope|permission denied/i.test(error.message))) {
        this.snapshots.clear();
        this.publish({ refusedOn: connection.connectionEpoch, boards: [], cards: null });
      } else {
        this.publish({ error: 'Could not load Workboard. Try refreshing.' });
      }
    } finally {
      if (!signal.aborted) {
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
  const available = connected || (connectionState === 'reconnecting' && view.cards !== null && view.refusedOn === undefined);
  useEffect(() => {
    if (!active || !connected) return;
    return store.activate({ rpc, subscribe, connectionEpoch, isPollDeferred });
  }, [active, connected, store, rpc, subscribe, connectionEpoch, isPollDeferred]);

  const { cards, unfinishedCount, doneCount } = useMemo(() => {
    const all = view.cards ?? EMPTY;
    const unfinished = all.filter(card => card.status !== 'done');
    return { cards: view.showDone ? all : unfinished, unfinishedCount: unfinished.length, doneCount: all.length - unfinished.length };
  }, [view.cards, view.showDone]);
  const loading = available && active && view.boardId !== NERVE_BOARD && view.cards === null && !view.error;
  return {
    scopeKey: store.scopeKey, available, loading, refreshing: available && active && !loading && view.refreshing,
    error: view.error, boards: view.boards, cards, unfinishedCount, doneCount,
    boardId: view.boardId, setBoardId: store.setBoardId,
    showDone: view.showDone, setShowDone: store.setShowDone, refresh: store.refresh,
  };
}
