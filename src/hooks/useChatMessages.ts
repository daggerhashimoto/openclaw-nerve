/**
 * useChatMessages — Message CRUD, deduplication, normalization, and history
 *
 * Manages the full message buffer, visible window for infinite scroll,
 * history loading, and message merge/dedup utilities.
 */
import { useState, useRef, useCallback, useMemo } from 'react';
import { isUnsentPrompt, keepUnsentMessages, loadChatHistory, transcriptRowId } from '@/features/chat/operations';
import type { RunReport } from '@/features/chat/operations';
import { generateMsgId, systemNotice } from '@/features/chat/types';
import type { ChatMsg } from '@/features/chat/types';

// ─── Constants ──────────────────────────────────────────────────────────────────

export const DEFAULT_VISIBLE_COUNT = 50;
const LOAD_MORE_BATCH = 30;

/** Messages in a full history read: what scrolling back can reach without asking again. */
export const HISTORY_LIMIT = 500;
/**
 * The first read of a room with nothing on screen yet. It fills the screen at a
 * fifth of a full read's size, so the room shows sooner; the full read follows.
 */
export const FIRST_PAGE_LIMIT = 100;
/** Rows kept for each room left: one screen's worth, shown at once when it opens again. */
const CACHED_ROWS = DEFAULT_VISIBLE_COUNT;
/** Rooms kept; the one left longest ago goes first. */
const CACHED_ROOMS = 12;
/** A room read this recently (by a hover) is not read again before it opens. */
const PREFETCH_FRESH_MS = 30_000;

/** A row worth showing again when its room reopens: not a prompt still sending, a live stream or a local notice. */
function isSettledRow(msg: ChatMsg): boolean {
  if (isUnsentPrompt(msg) || msg.streaming) return false;
  return !(msg.role === 'system' && transcriptRowId(msg) === null);
}

interface HistoryPage {
  rows: ChatMsg[];
  /** The read holds the whole transcript. */
  complete: boolean;
  heartbeatAt: number | null;
  /** What the read says of a run going on the room */
  run: RunReport;
  /** The run read token taken as the read went out */
  runToken: number;
}

interface CachedRoom {
  rows: ChatMsg[];
  at: number;
}

// ─── Pure helpers (exported for testing / reuse) ────────────────────────────────

export function normalizeComparableText(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

export function isLikelyDuplicateMessage(a: ChatMsg, b: ChatMsg): boolean {
  // Require timestamps within 60s to avoid suppressing legitimately repeated messages.
  const timeDiffMs = Math.abs(a.timestamp.getTime() - b.timestamp.getTime());
  if (timeDiffMs > 60_000) return false;

  // Compare extracted image URLs — same text with different images is NOT a duplicate.
  const aImgs = (a.extractedImages || []).map(i => i.url).sort().join('|');
  const bImgs = (b.extractedImages || []).map(i => i.url).sort().join('|');

  return (
    a.role === b.role &&
    normalizeComparableText(a.rawText) === normalizeComparableText(b.rawText) &&
    Boolean(a.isThinking) === Boolean(b.isThinking) &&
    (a.toolGroup?.length || 0) === (b.toolGroup?.length || 0) &&
    (a.images?.length || 0) === (b.images?.length || 0) &&
    aImgs === bImgs
  );
}

/**
 * Index of the first row of the turn a live final belongs to: the row after the
 * latest prompt. A prompt still sending or not sent is not in the transcript yet,
 * so it does not start a turn.
 */
function currentTurnStart(msgs: ChatMsg[]): number {
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === 'user' && !isUnsentPrompt(msgs[i])) return i + 1;
  }
  return 0;
}

/**
 * Index of the reply history recorded as the last one of run `runId` when its text
 * is the live final's, or -1. The gateway marks one such reply per run, so it is
 * this final wherever it sits and however far apart their times are: a compaction
 * can hold the final back for minutes, and a prompt sent meanwhile starts a new
 * turn. The history copy can also carry an attachment the final lacks.
 */
function runTerminalCopy(msgs: ChatMsg[], live: ChatMsg, runId: string | undefined, claimed: Set<ChatMsg>): number {
  if (!runId || live.role !== 'assistant' || live.isThinking) return -1;
  const text = normalizeComparableText(live.rawText);
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].terminalRunId === runId && !claimed.has(msgs[i]) && normalizeComparableText(msgs[i].rawText) === text) return i;
  }
  return -1;
}

/**
 * Merge the rows of a live final into the transcript. `runId` is the run the final
 * frame names, when it names one.
 */
export function mergeFinalMessages(existing: ChatMsg[], incoming: ChatMsg[], runId?: string): ChatMsg[] {
  if (incoming.length === 0) return existing;
  const merged = [...existing];
  // Rows that already took an incoming row's place, so one row never stands in for two.
  const claimed = new Set<ChatMsg>();

  for (const msg of incoming) {
    let match = runTerminalCopy(merged, msg, runId, claimed);
    // Otherwise a history read can show the reply before its live final arrives, and
    // by then other rows can follow it (a tool result, a system line), so the whole
    // turn is searched, not just the last row. A live final carries no transcript id,
    // so the match is by content and time (isLikelyDuplicateMessage).
    const turnStart = currentTurnStart(merged);
    for (let i = merged.length - 1; match < 0 && i >= turnStart; i--) {
      if (!claimed.has(merged[i]) && isLikelyDuplicateMessage(merged[i], msg)) match = i;
    }
    if (match >= 0) {
      // The history copy stays: it has the transcript id and whatever history adds to it.
      if (transcriptRowId(merged[match])) {
        claimed.add(merged[match]);
      } else {
        merged[match] = msg;
        claimed.add(msg);
      }
      continue;
    }

    // Avoid duplicating optimistic user bubbles if final payload repeats them.
    if (msg.role === 'user') {
      const recent = merged.slice(-6);
      const msgImgs = (msg.extractedImages || []).map(i => i.url).sort().join('|');
      const duplicateRecentUser = recent.some(
        (m) => {
          if (m.role !== 'user') return false;
          if (normalizeComparableText(m.rawText) !== normalizeComparableText(msg.rawText)) return false;
          const mImgs = (m.extractedImages || []).map(i => i.url).sort().join('|');
          return mImgs === msgImgs;
        },
      );
      if (duplicateRecentUser) continue;
    }

    merged.push(msg.msgId ? msg : { ...msg, msgId: generateMsgId() });
  }

  return merged;
}

export function patchThinkingDuration(messages: ChatMsg[], durationMs: number): ChatMsg[] {
  if (!durationMs || durationMs <= 0) return messages;

  const updated = [...messages];
  const lastUserIdx = updated.reduce((acc, m, i) => (m.role === 'user' ? i : acc), -1);

  for (let i = updated.length - 1; i > lastUserIdx; i--) {
    if (updated[i].role === 'assistant' && updated[i].isThinking) {
      updated[i] = { ...updated[i], thinkingDurationMs: durationMs };
      return updated;
    }
  }

  return messages;
}

// ─── Hook ───────────────────────────────────────────────────────────────────────

interface UseChatMessagesDeps {
  rpc: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  currentSessionRef: React.RefObject<string>;
  onLatestHeartbeat?: (at: number | null) => void;
  /** A token taken as each read goes out; handed back with the read's run report */
  getRunReadToken?: () => number;
  /** What a read of the open room says of a run going on it */
  onRunReport?: (room: string, report: RunReport, token: number) => void;
}

export function useChatMessages({ rpc, currentSessionRef, onLatestHeartbeat, getRunReadToken, onRunReport }: UseChatMessagesDeps) {
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [, setVisibleCount] = useState(DEFAULT_VISIBLE_COUNT);
  const [hasMore, setHasMore] = useState(false);
  // True once the current room's history has been fetched (or failed), so an empty room can say so
  const [historyLoaded, setHistoryLoaded] = useState(false);

  // Full history buffer + visible window for infinite scroll
  const allMessagesRef = useRef<ChatMsg[]>([]);
  const visibleCountRef = useRef(DEFAULT_VISIBLE_COUNT);
  // Identity of the latest history request; a reset or a newer load makes earlier completions stale
  const historyRequestRef = useRef(0);
  // The room whose rows are in the buffer
  const bufferRoomRef = useRef<string | null>(null);
  // The last screen of each room left (or read by a hover), shown at once when it opens again
  const roomCacheRef = useRef(new Map<string, CachedRoom>());
  // First-page reads a hover started, by room; the room's load uses one still out
  const prefetchesRef = useRef(new Map<string, Promise<HistoryPage | null>>());
  // Bumped when kept rooms are forgotten, so a read started before cannot keep one again
  const keptEpochRef = useRef(0);
  // How many times each room has opened: a hover read keeps its answer only for a room
  // not opened since it started (the room may have been reset meanwhile)
  const roomOpensRef = useRef(new Map<string, number>());

  const readHistory = useCallback(async (sessionKey: string, limit: number): Promise<HistoryPage> => {
    let complete = false;
    let heartbeatAt: number | null = null;
    let run: RunReport = { active: null, run: null };
    const runToken = getRunReadToken?.() ?? 0;
    const rows = await loadChatHistory({
      rpc,
      sessionKey,
      limit,
      onComplete: (value) => { complete = value; },
      onLatestHeartbeat: (at) => { heartbeatAt = at; },
      onRunReport: (report) => { run = report; },
    });
    return { rows, complete, heartbeatAt, run, runToken };
  }, [rpc, getRunReadToken]);

  /** Keep the last screen of `room`'s rows, or forget the room when none is worth keeping (after a reset). */
  const rememberRoom = useCallback((room: string | null, rows: ChatMsg[]) => {
    if (!room) return;
    const cache = roomCacheRef.current;
    cache.delete(room);
    const settled = rows.filter(isSettledRow).slice(-CACHED_ROWS);
    if (settled.length === 0) return;
    cache.set(room, { rows: settled, at: Date.now() });
    while (cache.size > CACHED_ROOMS) cache.delete(cache.keys().next().value as string);
  }, []);

  /** Apply the windowed view of messages to React state. */
  const applyMessageWindow = useCallback((all: ChatMsg[], resetVisibleWindow = false) => {
    allMessagesRef.current = all;

    if (resetVisibleWindow) {
      const nextVisible = all.length <= DEFAULT_VISIBLE_COUNT ? all.length : DEFAULT_VISIBLE_COUNT;
      setVisibleCount(nextVisible);
      visibleCountRef.current = nextVisible;
      setHasMore(all.length > nextVisible);
      setMessages(all.slice(-nextVisible));
      return;
    }

    const currentVisible = all.length === 0
      ? 0
      : Math.max(DEFAULT_VISIBLE_COUNT, Math.min(visibleCountRef.current, all.length));
    // The window can widen here (a room opened with a few rows gets its full read);
    // loading more starts from what is shown
    visibleCountRef.current = Math.max(visibleCountRef.current, currentVisible);
    setHasMore(all.length > currentVisible);
    setMessages(all.slice(-currentVisible));
  }, []);

  /**
   * Load chat history from the gateway. A room with nothing on screen reads a
   * short first page, shows it, then reads the full window; rows already on
   * screen (kept from an earlier visit, or live) stay up while the full read is out.
   */
  const loadHistory = useCallback(async (session?: string) => {
    const sk = session || currentSessionRef.current;
    const requestId = ++historyRequestRef.current;
    const isCurrent = () => historyRequestRef.current === requestId;
    let onScreen = bufferRoomRef.current === sk && allMessagesRef.current.length > 0;
    const apply = (page: HistoryPage) => {
      if (sk === currentSessionRef.current) onLatestHeartbeat?.(page.heartbeatAt);
      // Prompts still sending or that failed to send are not in history; keep them
      // (read now, so one sent while the request was out is kept too).
      const sameRoom = sk === currentSessionRef.current;
      // Rows on screen keep their place: the reader may have started scrolling back.
      applyMessageWindow(sameRoom ? keepUnsentMessages(allMessagesRef.current, page.rows) : page.rows, !onScreen);
      bufferRoomRef.current = sk;
      onScreen = true;
      if (sameRoom) onRunReport?.(sk, page.run, page.runToken);
    };
    try {
      // A hover may have started this room's first page already
      const pending = prefetchesRef.current.get(sk);
      const first = pending ? await pending : onScreen ? null : await readHistory(sk, FIRST_PAGE_LIMIT);
      if (!isCurrent()) return;
      if (first) {
        apply(first);
        setHistoryLoaded(true);
        // A hover read went out before the room opened, so what it says of a run is
        // too old to show; a run it saw going is read again now. One it missed is
        // reported by the read that follows the subscription.
        if (first.complete && !(pending && first.run.active)) return;
      }
      const full = await readHistory(sk, HISTORY_LIMIT);
      if (!isCurrent()) return;
      apply(full);
    } catch (e) {
      if (!isCurrent()) return;
      const errMsg = e instanceof Error ? e.message : String(e);
      // A read lost with the connection says nothing about the transcript
      // already on screen; keep it and only note that this refresh failed.
      applyMessageWindow([...allMessagesRef.current, systemNotice(`Failed to load history: ${errMsg}`)], false);
    } finally {
      if (isCurrent()) setHistoryLoaded(true);
    }
  }, [applyMessageWindow, currentSessionRef, onLatestHeartbeat, onRunReport, readHistory]);

  /** Load more (older) messages — returns true if there are still more to show. */
  const loadMore = useCallback(() => {
    const all = allMessagesRef.current;
    const currentVisible = visibleCountRef.current;
    if (all.length <= currentVisible) {
      setHasMore(false);
      return false;
    }

    const newCount = Math.min(all.length, currentVisible + LOAD_MORE_BATCH);
    setVisibleCount(newCount);
    visibleCountRef.current = newCount;
    setMessages(all.slice(-newCount));
    const stillMore = newCount < all.length;
    setHasMore(stillMore);
    return stillMore;
  }, []);

  /** Get all messages (full buffer, not just visible window). */
  const getAllMessages = useCallback(() => allMessagesRef.current, []);

  /** Set all messages buffer directly, or via functional updater for atomic read-then-write. */
  const setAllMessages = useCallback((updater: ChatMsg[] | ((prev: ChatMsg[]) => ChatMsg[])) => {
    allMessagesRef.current = typeof updater === 'function' ? updater(allMessagesRef.current) : updater;
  }, []);

  /**
   * Reset message state for a session switch. The room being left keeps its
   * last screen; `room`, the room opening, shows its own kept screen at once
   * when it has one, and the history load brings it up to date.
   */
  const resetMessageState = useCallback((room?: string) => {
    rememberRoom(bufferRoomRef.current, allMessagesRef.current);
    historyRequestRef.current += 1;
    bufferRoomRef.current = room ?? null;
    if (room) roomOpensRef.current.set(room, (roomOpensRef.current.get(room) ?? 0) + 1);
    setHistoryLoaded(false);
    const kept = room ? roomCacheRef.current.get(room) : undefined;
    if (kept) {
      applyMessageWindow(kept.rows, true);
      return;
    }
    setMessages([]);
    setVisibleCount(DEFAULT_VISIBLE_COUNT);
    visibleCountRef.current = DEFAULT_VISIBLE_COUNT;
    setHasMore(false);
    allMessagesRef.current = [];
  }, [applyMessageWindow, rememberRoom]);

  /**
   * Read a room's first page before it opens (the pointer is on its row), so
   * opening it shows rows at once or sooner. Rooms on screen, kept recently or
   * already being read are left alone.
   */
  const prefetchHistory = useCallback((room: string) => {
    if (!room || room === currentSessionRef.current || prefetchesRef.current.has(room)) return;
    const kept = roomCacheRef.current.get(room);
    if (kept && Date.now() - kept.at < PREFETCH_FRESH_MS) return;
    const epoch = keptEpochRef.current;
    const opens = roomOpensRef.current.get(room) ?? 0;
    const read = readHistory(room, FIRST_PAGE_LIMIT)
      .then((page) => {
        // A room opened meanwhile takes this page through its load, and keeps what it shows when left
        if (epoch === keptEpochRef.current && opens === (roomOpensRef.current.get(room) ?? 0)) rememberRoom(room, page.rows);
        return page;
      })
      .catch(() => null)
      .finally(() => { if (prefetchesRef.current.get(room) === read) prefetchesRef.current.delete(room); });
    prefetchesRef.current.set(room, read);
  }, [currentSessionRef, readHistory, rememberRoom]);

  /**
   * Forget every room kept or being read ahead. The next connection can be to
   * another gateway, where the same session key holds another conversation.
   */
  const forgetRooms = useCallback(() => {
    keptEpochRef.current += 1;
    roomCacheRef.current.clear();
    prefetchesRef.current.clear();
    // The rows on screen came from the last connection too: leaving them keeps nothing
    // until a read on this one has replaced them
    bufferRoomRef.current = null;
  }, []);

  return useMemo(() => ({
    messages,
    setMessages,
    hasMore,
    historyLoaded,
    applyMessageWindow,
    loadHistory,
    loadMore,
    getAllMessages,
    setAllMessages,
    resetMessageState,
    prefetchHistory,
    forgetRooms,
  }), [
    messages,
    hasMore,
    historyLoaded,
    setMessages,
    applyMessageWindow,
    loadHistory,
    loadMore,
    getAllMessages,
    setAllMessages,
    resetMessageState,
    prefetchHistory,
    forgetRooms,
  ]);
}
