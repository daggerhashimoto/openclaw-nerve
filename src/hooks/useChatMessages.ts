/**
 * useChatMessages — Message CRUD, deduplication, normalization, and history
 *
 * Manages the full message buffer, visible window for infinite scroll,
 * history loading, and message merge/dedup utilities.
 */
import { useState, useRef, useCallback, useMemo, useEffect } from 'react';
import { isUnsentPrompt, keepUnsentMessages, mergeRecoveredTail, processChatMessages, transcriptRowId } from '@/features/chat/operations';
import {
  absorbTail,
  hasEntryIds,
  heldEntry,
  historyRows,
  holdsRecordedLiveFinal,
  joinsHeld,
  prependPage,
  readChatHistory,
  rowEntryId,
  screenRows,
  uniteEntries,
  withEntry,
} from '@/features/chat/operations/historyPaging';
import { clearRecoveredRows, clearSessionRecoveredRows, readWholeMessage } from '@/features/chat/operations/oversizedRows';
import { canBeFinalOfRun, isReplyOfOtherRun, saysTheSame, withShownImages } from '@/features/chat/operations/replyCopies';
import type { ChatHistoryRead, RoomHistory } from '@/features/chat/operations/historyPaging';
import { generateMsgId, systemNotice } from '@/features/chat/types';
import type { ChatMsg } from '@/features/chat/types';
import type { RunReport } from '@/features/chat/operations';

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
// Before cursor support is known, limit the first reply by entry count so it
// can arrive ahead of the full session list. Read another screen right away.
const STARTUP_PAGE_LIMIT = 12;
/** Rows kept for each room left: one screen's worth, shown at once when it opens again. */
const CACHED_ROWS = DEFAULT_VISIBLE_COUNT;
/** Rooms kept; the one left longest ago goes first. */
const CACHED_ROOMS = 12;
/** Rooms kept with every older page loaded (the others keep their last screen): pages are large. */
const CACHED_PAGED_ROOMS = 3;
/** Entries asked for in each older page; the gateway's byte budget usually ends a page sooner. */
export const OLDER_PAGE_LIMIT = 200;
/**
 * Bound the first screen and refresh traffic on a gateway known to page.
 * The next room shares the same socket with previous reads.
 */
export const FIRST_PAGE_MAX_BYTES = 64 * 1024;
/** Older rows left hidden below which the next page is read ahead, so scrolling up does not wait for it. */
const READ_AHEAD_ROWS = 60;
/** Pages in a row that bring no row (hidden entries) before the read waits for the reader to scroll again. */
const MAX_EMPTY_PAGES = 12;
/** Pages read back from a read of the newest entries that joins nothing held, before the loaded pages are given up. */
export const MAX_JOIN_PAGES = 5;
// A pointer crossing the session list must leave room for the selected room's own read.
const PREFETCH_LIMIT = 2;
// The lifecycle end often arrives just before the final with the reply itself.
const REPLY_NOTICE_DELAY_MS = 100;

/** A row worth showing again when its room reopens: not a prompt still sending, a live stream or a local notice. */
function isSettledRow(msg: ChatMsg): boolean {
  if (isUnsentPrompt(msg) || msg.streaming) return false;
  return !(msg.role === 'system' && transcriptRowId(msg) === null);
}

interface HistoryPage {
  read: ChatHistoryRead;
  /** The run read token taken as the read went out */
  runToken: number;
}

interface CachedRoom {
  rows: ChatMsg[];
  speculative: boolean;
  /** How many of the newest rows the room showed when it was left */
  visible: number;
  /** The transcript with its older pages, for a room left with some loaded */
  history: RoomHistory | null;
}

/** When reading back, keep the top row visible as replies arrive, even while away. */
function visibleAfterAppend(previous: ChatMsg[], visible: number, rows: ChatMsg[]): number {
  if (visible > DEFAULT_VISIBLE_COUNT && previous.length >= visible) {
    const top = previous[previous.length - visible];
    const at = top?.msgId ? rows.findIndex(row => row.msgId === top.msgId) : -1;
    if (at >= 0) return rows.length - at;
  }
  return rows.length === 0 ? 0 : Math.max(DEFAULT_VISIBLE_COUNT, Math.min(visible, rows.length));
}

/** What the top of the transcript shows of the way back to older messages. */
export interface OlderHistoryStatus {
  /** `loading` while a page is read, `error` when the last read failed (the cursor is kept for a retry) */
  state: 'idle' | 'loading' | 'error';
  error: string | null;
  /** A gateway cursor can fetch another page. Hidden rows alone do not imply this. */
  canRead?: boolean;
  /** The first message of the conversation is loaded */
  start: boolean;
  /** Pages the reader had loaded were dropped: a read could not be joined to them */
  reloaded: boolean;
  /** Rows read are still hidden above the window: showing them needs no page */
  hidden: boolean;
}

const NO_OLDER: OlderHistoryStatus = { state: 'idle', error: null, start: false, reloaded: false, hidden: false };

/** What a read of the transcript brings to the screen, before it is put there. */
export interface StagedRead {
  /** The rows of the transcript held with the read united to it */
  rows: ChatMsg[];
  /** The read joins nothing held: applying it starts the transcript over, and the rows and pages held go */
  replaces: boolean;
  /** Show them: with what only this screen holds put back on top. Returns the rows now on screen. */
  apply: (options?: {
    /** The window shows the newest rows again (a room with nothing on screen) */
    resetVisible?: boolean;
    /** Show the rows even when the read changed nothing */
    force?: boolean;
    /** Rows of the transcript to leave out (a reply the live stream shows) */
    without?: (row: ChatMsg) => boolean;
    /** For entries with no ids, which a read cannot be united by: keep the rows on screen and merge into them */
    merge?: boolean;
    /** Only if no read was put on screen since `readsApplied()` gave this count: a read that went out earlier is older */
    after?: number;
  }) => ChatMsg[];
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
  // Inline images of a reply are compared by their bytes, for two screenshots under one caption. A
  // prompt's local preview is not the picture history gives back, so a prompt's are only counted.
  const inline = (row: ChatMsg) => (row.role === 'assistant'
    ? (row.images || []).map(i => i.preview || `${i.mimeType}:${i.content}`).sort().join('|')
    : row.images?.length || 0);

  return (
    a.role === b.role &&
    normalizeComparableText(a.rawText) === normalizeComparableText(b.rawText) &&
    Boolean(a.isThinking) === Boolean(b.isThinking) &&
    (a.toolGroup?.length || 0) === (b.toolGroup?.length || 0) &&
    inline(a) === inline(b) &&
    aImgs === bImgs
  );
}

/**
 * Index of the first row of the turn a live final belongs to: the row after the
 * latest prompt. A prompt still sending or not sent is not in the transcript yet,
 * so it does not start a turn, unless the final names it: the run goes by its send key.
 */
function currentTurnStart(msgs: ChatMsg[], runId?: string): number {
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === 'user' && (!isUnsentPrompt(msgs[i]) || (runId && msgs[i].tempId === runId))) return i + 1;
  }
  return 0;
}

/**
 * Index of the reply history recorded as the last one of run `runId`, or -1. The gateway
 * marks one such reply per run, so it is this final wherever it sits, however far apart
 * their times are and however the words differ: a compaction can hold the final back for
 * minutes, a prompt sent meanwhile starts a new turn, and the final's text can be worded
 * a little differently from the record (`endsRun`: the last reply of the frame, which is the one
 * that ends the run). A reply with the live final's words comes first. One only inferred to
 * be the last has to hold the final's words, or they its own (see canBeFinalOfRun).
 * The history copy can also carry an attachment the final lacks.
 */
function runTerminalCopy(msgs: ChatMsg[], live: ChatMsg, runId: string | undefined, claimed: Set<ChatMsg>, endsRun: boolean): number {
  if (!runId || live.role !== 'assistant' || live.isThinking) return -1;
  let primary = -1;
  let found = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].isThinking || msgs[i].terminalRunId !== runId || claimed.has(msgs[i])) continue;
    if (!canBeFinalOfRun(msgs[i], live)) continue;
    if (saysTheSame(live, msgs[i])) return i;
    if (msgs[i].terminalPart === undefined && primary < 0) primary = i;
    if (found < 0) found = i;
  }
  // The run id alone says it only for the reply that ends the run; an earlier reply of the frame has its words or nothing
  return endsRun ? (primary >= 0 ? primary : found) : -1;
}

/**
 * A reply history recorded as the end of a run, with the live final's words (or images when
 * text-less): the final's copy when the frame names no run history knows. Meant for the rows
 * of the current turn, so how long ago it was recorded does not matter.
 */
function isRecordedEndingReply(row: ChatMsg, live: ChatMsg): boolean {
  if (
    live.role !== 'assistant'
    || row.role !== 'assistant'
    || row.isThinking
    || !row.terminalRunId
    || !transcriptRowId(row)
  ) {
    return false;
  }
  return saysTheSame(live, row);
}

/**
 * Mark the replies among the rows of a final frame, with the run the frame names when it
 * names one: once history holds the reply that ended that run, or the current turn's
 * recorded ending reply with the same words, the marked row is a second copy of it.
 */
export function markLiveFinal(rows: ChatMsg[], runId?: string): ChatMsg[] {
  return rows.map((row) => (row.role === 'assistant' && !row.isThinking ? { ...row, liveFinal: runId ? { runId } : {} } : row));
}

/**
 * Merge the rows of a live final into the transcript. `runId` is the run the final
 * frame names, when it names one.
 */
export function mergeFinalMessages(existing: ChatMsg[], incoming: ChatMsg[], runId?: string): ChatMsg[] {
  return mergeFinalRows(existing, incoming, runId).rows;
}

/** Return the row that actually represents the final, including when history arrived first. */
function mergeFinalRows(existing: ChatMsg[], incoming: ChatMsg[], runId?: string): { rows: ChatMsg[]; final?: ChatMsg } {
  if (incoming.length === 0) return { rows: existing };
  const merged = [...existing];
  // Rows that already took an incoming row's place, so one row never stands in for two.
  const claimed = new Set<ChatMsg>();

  // The reply that ends the run is the last of the frame that is not thinking
  const endsRun = incoming.map((row) => row.role === 'assistant' && !row.isThinking).lastIndexOf(true);
  let final = incoming[endsRun];

  for (const [index, msg] of incoming.entries()) {
    let match = runTerminalCopy(merged, msg, runId, claimed, index === endsRun);
    // Otherwise a history read can show the reply before its live final arrives, and
    // by then other rows can follow it (a tool result, a system line), so the whole
    // turn is searched, not just the last row. A live final carries no transcript id,
    // so the match is by content and time (isLikelyDuplicateMessage).
    const turnStart = currentTurnStart(merged, runId);
    for (let i = merged.length - 1; match < 0 && i >= turnStart; i--) {
      if (claimed.has(merged[i]) || isReplyOfOtherRun(merged[i], msg, runId, merged)) continue;
      // A background prompt may be missing. A nearby timestamp and repeated
      // words cannot establish that the cached answer belongs to this turn.
      if (msg.liveFinal?.background) {
        const id = transcriptRowId(msg);
        if (id ? id !== transcriptRowId(merged[i]) : merged[i].timestamp.getTime() !== msg.timestamp.getTime()) continue;
      }
      // A frame can name another run than history does, or none, and come minutes late: the
      // turn's recorded ending reply with the same words is its copy, whenever it was recorded.
      if (isLikelyDuplicateMessage(merged[i], msg) || (!msg.isThinking && isRecordedEndingReply(merged[i], msg))) match = i;
    }
    if (match >= 0) {
      // The history copy stays: it has the transcript id and whatever history adds to it.
      if (transcriptRowId(merged[match])) {
        // ...with the images the live reply carries, when history's copy lacks them
        merged[match] = withShownImages(merged[match], msg);
        if (index === endsRun) final = merged[match];
        claimed.add(merged[match]);
      } else {
        merged[match] = msg;
        claimed.add(msg);
      }
      continue;
    }

    // Do not show a sent message twice when the final payload repeats it.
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

  return { rows: merged, final };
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

interface OlderReadOptions {
  retry?: boolean;
  maxBytes?: number;
  startup?: boolean;
}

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
  const [older, setOlderState] = useState<OlderHistoryStatus>(NO_OLDER);
  // The status as the code that reads pages sees it (a failure stops reading on its own)
  const olderRef = useRef<OlderHistoryStatus>(NO_OLDER);
  const setOlder = useCallback((next: OlderHistoryStatus | ((prev: OlderHistoryStatus) => OlderHistoryStatus)) => {
    const value = typeof next === 'function' ? next(olderRef.current) : next;
    if (value === olderRef.current) return;
    olderRef.current = value;
    setOlderState(value);
  }, []);

  // Full history buffer + visible window for infinite scroll
  const allMessagesRef = useRef<ChatMsg[]>([]);
  const visibleCountRef = useRef(DEFAULT_VISIBLE_COUNT);
  // Identity of the latest history request; a reset or a newer load makes earlier completions stale
  const historyRequestRef = useRef(0);
  // The room whose rows are in the buffer
  const bufferRoomRef = useRef<string | null>(null);
  // The transcript held for the room on screen: its entries, their rows, the way back to older ones
  const heldRef = useRef<{ room: string; history: RoomHistory } | null>(null);
  // Identity of the transcript held; a room switch, a reset or a reload makes a page still out stale
  const heldEpochRef = useRef(0);
  // The epoch a page is being read in, so one read is out at a time
  const pageEpochRef = useRef<number | null>(null);
  // The gateway has answered with a cursor: it takes `maxBytes` too
  const cursorsRef = useRef(false);
  // How many reads were put on screen, for a read that was out meanwhile to know it is older
  const appliedReadsRef = useRef(0);
  // The last read put on screen left rows out (a reply that is still arriving on screen)
  const filteredRef = useRef(false);
  // The pages the last walk back through a cursor read, while no read of the room has used them
  const walkRef = useRef<{ room: string; epoch: number; read: ChatHistoryRead } | null>(null);
  // The last screen of each room left (or read by a hover), shown at once when it opens again
  const roomCacheRef = useRef(new Map<string, CachedRoom>());
  // First-page reads a hover or completion notice started. A click can use one still out.
  const prefetchesRef = useRef(new Map<string, Promise<HistoryPage | null>>());
  const replyTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const cancelReplyRead = useCallback((room: string) => {
    clearTimeout(replyTimers.current.get(room));
    replyTimers.current.delete(room);
  }, []);
  const clearReplyReads = useCallback(() => {
    for (const timer of replyTimers.current.values()) clearTimeout(timer);
    replyTimers.current.clear();
  }, []);
  useEffect(() => clearReplyReads, [clearReplyReads]);
  // Bumped when kept rooms are forgotten, so a read started before cannot keep one again
  const keptEpochRef = useRef(0);

  /** The transcript held for `room`, when it is the room on screen. */
  const heldFor = useCallback((room: string | null): RoomHistory | null => {
    const held = heldRef.current;
    return room !== null && held && held.room === room && bufferRoomRef.current === room ? held.history : null;
  }, []);

  /** The conversation the transcript held for this room was read from, when the gateway said so. */
  const heldSessionId = useCallback((room: string) => heldFor(room)?.sessionId ?? null, [heldFor]);

  /** Whether an older page can be read for the room on screen. */
  const hasCursor = useCallback(() => Boolean(heldFor(bufferRoomRef.current)?.cursor), [heldFor]);

  /**
   * Read the newest entries of a room. A read that joins nothing of what is held for the
   * room (the transcript grew by more than it holds, as it can between short reads) is
   * followed back through its cursor until it does, up to `MAX_JOIN_PAGES` pages, and
   * the entries read on the way come with it: the loaded pages are given up only when
   * it still joins nothing, or the gateway says the conversation changed. Every read of
   * the newest end that is put on screen goes through here.
   */
  const readTail = useCallback(async (
    room: string,
    limit: number,
    options: { maxBytes?: number; join?: boolean } = {},
  ): Promise<ChatHistoryRead> => {
    const connection = keptEpochRef.current;
    const maxBytes = options.maxBytes ?? (options.join === true && cursorsRef.current && heldFor(room)
      ? FIRST_PAGE_MAX_BYTES : undefined);
    let read = await readChatHistory({ rpc, sessionKey: room, limit, maxBytes });
    if (connection !== keptEpochRef.current) return read;
    if (read.olderCursor) cursorsRef.current = true;
    if (options.join === false) return read;
    const epoch = heldEpochRef.current;
    const needsWalk = () => {
      const held = heldFor(room);
      return Boolean(read.olderCursor)
        && held !== null
        && heldEpochRef.current === epoch
        && !joinsHeld(held, read.raw)
        && !(held.sessionId && read.sessionId && held.sessionId !== read.sessionId);
    };

    // A read that was not used (a run frame came while it was out) leaves the pages it read back: they
    // are still the pages before this read, when it shares an entry with them
    const walked = walkRef.current;
    let carriesWalk = false;
    if (needsWalk() && walked && walked.room === room && walked.epoch === epoch) {
      const united = uniteEntries(walked.read.raw, read.raw);
      if (united) {
        read = { ...read, raw: united, olderCursor: walked.read.olderCursor, complete: walked.read.complete };
        carriesWalk = true;
      }
    }

    let pagesRead = 0;
    while (pagesRead < MAX_JOIN_PAGES && needsWalk()) {
      let page: ChatHistoryRead;
      try {
        page = await readChatHistory({ rpc, sessionKey: room, limit: OLDER_PAGE_LIMIT, cursor: read.olderCursor! });
      } catch {
        // A page that cannot be read does not take the read that was with it: it stands as it is
        break;
      }
      pagesRead += 1;
      if (page.windowReset || heldEpochRef.current !== epoch) break;
      const known = new Set(read.raw.map((message) => message.__openclaw?.id));
      read = {
        ...read,
        raw: [...page.raw.filter((message) => !known.has(message.__openclaw?.id)), ...read.raw],
        olderCursor: page.olderCursor,
        complete: page.olderCursor === null,
      };
    }
    // Kept for the next read of the room: this one may be thrown away before it reaches the screen
    if ((carriesWalk || pagesRead > 0) && heldEpochRef.current === epoch) walkRef.current = { room, epoch, read };
    return read;
  }, [heldFor, rpc]);

  const readHistory = useCallback(async (sessionKey: string, limit: number): Promise<HistoryPage> => {
    const runToken = getRunReadToken?.() ?? 0;
    const read = await readTail(sessionKey, limit, cursorsRef.current && limit === FIRST_PAGE_LIMIT ? { maxBytes: FIRST_PAGE_MAX_BYTES } : {});
    return { read, runToken };
  }, [readTail, getRunReadToken]);

  /**
   * Keep the last screen of `room`'s rows, or forget the room when none is worth keeping (after a reset).
   * A room left with older pages loaded keeps them all, for the few rooms that can afford it.
   */
  const rememberRoom = useCallback((room: string | null, rows: ChatMsg[], history: RoomHistory | null, visible = DEFAULT_VISIBLE_COUNT, speculative = false) => {
    if (!room) return;
    const cache = roomCacheRef.current;
    cache.delete(room);
    const settled = rows.filter(isSettledRow);
    const paged = history !== null && history.pages > 0;
    const kept = paged ? settled : settled.slice(-CACHED_ROWS);
    if (kept.length === 0) return;
    cache.set(room, { rows: kept, speculative, visible, history: paged ? history : null });
    const previews = [...cache].filter(([, value]) => value.speculative);
    if (previews.length > PREFETCH_LIMIT || cache.size > CACHED_ROOMS) {
      cache.delete(previews[0]?.[0] ?? cache.keys().next().value as string);
    }
    // Older pages are kept for the rooms left most recently; the rest keep their last screen
    const pagedRooms = [...cache.entries()].filter(([, value]) => value.history !== null);
    for (const [key, value] of pagedRooms.slice(0, Math.max(0, pagedRooms.length - CACHED_PAGED_ROOMS))) {
      cache.set(key, { ...value, rows: value.rows.slice(-CACHED_ROWS), history: null });
    }
  }, []);

  /** Whether rows read are hidden above the window. */
  const setHidden = useCallback((hidden: boolean) => {
    setOlder((prev) => (prev.hidden === hidden ? prev : { ...prev, hidden }));
  }, [setOlder]);

  /** Apply the windowed view of messages to React state. */
  const applyMessageWindow = useCallback((all: ChatMsg[], resetVisibleWindow = false) => {
    const previous = allMessagesRef.current;
    allMessagesRef.current = all;
    // Older rows are there to scroll back to while some are hidden, or while a page can be read
    const olderBeyond = hasCursor();

    if (resetVisibleWindow) {
      const nextVisible = all.length <= DEFAULT_VISIBLE_COUNT ? all.length : DEFAULT_VISIBLE_COUNT;
      setVisibleCount(nextVisible);
      visibleCountRef.current = nextVisible;
      setHasMore(all.length > nextVisible || olderBeyond);
      setHidden(all.length > nextVisible);
      setMessages(all.slice(-nextVisible));
      return;
    }

    const currentVisible = visibleAfterAppend(previous, visibleCountRef.current, all);
    // The window can widen here (a room opened with a few rows gets its full read);
    // loading more starts from what is shown
    // While rows are hidden above the window the count is what is shown, so loading more reveals them
    // (rows taken away below the top make it smaller); with everything shown the wider count is kept
    visibleCountRef.current = all.length > currentVisible ? currentVisible : Math.max(visibleCountRef.current, currentVisible);
    setHasMore(all.length > currentVisible || olderBeyond);
    setHidden(all.length > currentVisible);
    setMessages(all.slice(-currentVisible));
  }, [hasCursor, setHidden]);

  /** What the top of the transcript says, from the transcript held. */
  const syncOlder = useCallback((history: RoomHistory | null, patch: Partial<OlderHistoryStatus> = {}) => {
    setOlder((prev) => {
      const next = { ...prev, start: Boolean(history?.start && !history.cursor), canRead: Boolean(history?.cursor), ...patch };
      return next.state === prev.state && next.error === prev.error && next.start === prev.start
        && next.canRead === prev.canRead && next.reloaded === prev.reloaded ? prev : next;
    });
  }, [setOlder]);

  /**
   * Unite a read with the room's transcript. Nothing is shown until `apply` is called, so
   * a caller can look at the rows first (whether the read holds a run's reply).
   */
  const stageRead = useCallback((sk: string, read: ChatHistoryRead): StagedRead => {
    if (!hasEntryIds(read.raw)) {
      // Entries with no ids cannot be united or told apart: the read stands alone, as rows
      const fresh = processChatMessages(read.raw, { sessionKey: sk });
      return {
        rows: fresh,
        replaces: false,
        apply: ({ resetVisible = false, merge = false, after } = {}) => {
          if (after !== undefined && after !== appliedReadsRef.current) return allMessagesRef.current;
          appliedReadsRef.current += 1;
          const onScreen = allMessagesRef.current;
          const rows = sk !== currentSessionRef.current
            ? fresh
            : merge ? mergeRecoveredTail(onScreen, fresh) : keepUnsentMessages(onScreen, fresh);
          heldRef.current = null;
          bufferRoomRef.current = sk;
          syncOlder(null, { start: read.complete });
          applyMessageWindow(rows, resetVisible);
          return rows;
        },
      };
    }

    const held = heldFor(sk);
    // Nothing is held for the room to say another conversation is meant, and an empty read says nothing else: it changes nothing
    if (!held && read.raw.length === 0) return { rows: [], replaces: false, apply: () => allMessagesRef.current };
    const { history, dropped, replaced } = absorbTail(held, read, { sessionKey: sk });
    return {
      rows: historyRows(history),
      replaces: replaced,
      apply: ({ resetVisible = false, force = false, without, after } = {}) => {
        if (after !== undefined && after !== appliedReadsRef.current) return allMessagesRef.current;
        // A read that says nothing new changes nothing, unless a live final on screen is the copy of a reply it holds
        // ...and unless a display filter comes with it, or the last read had one (the rows it left out are due back)
        const filtered = Boolean(without) || filteredRef.current;
        if (history === held && !force && !filtered && !holdsRecordedLiveFinal(allMessagesRef.current, history)) return allMessagesRef.current;
        filteredRef.current = Boolean(without);
        appliedReadsRef.current += 1;
        // A page still out belongs to the transcript that was replaced
        if (replaced) heldEpochRef.current += 1;
        // What a walk read back is held now, or was left behind with the transcript it belonged to
        walkRef.current = null;
        heldRef.current = { room: sk, history };
        bufferRoomRef.current = sk;
        // A read that joined nothing held starts the transcript over: rows made of the entries dropped go with them
        const onScreen = replaced ? allMessagesRef.current.filter((row) => rowEntryId(row) === null) : allMessagesRef.current;
        const rows = sk === currentSessionRef.current ? screenRows(onScreen, history, without) : historyRows(history);
        // The page that was out was read for the transcript that is gone: it is dropped when it lands, so nothing is loading
        syncOlder(history, replaced ? { state: 'idle', error: null, ...(dropped ? { reloaded: true } : {}) } : {});
        applyMessageWindow(rows, resetVisible);
        return rows;
      },
    };
  }, [applyMessageWindow, currentSessionRef, heldFor, syncOlder]);

  /**
   * Load chat history from the gateway. A room with nothing on screen reads a
   * short first page, shows it, then reads the full window; rows already on
   * screen (kept from an earlier visit, or live) stay up while the full read is out.
   * A gateway that gives cursors needs no full read: older pages come as the reader
   * scrolls back.
   */
  const loadHistory = useCallback(async (session?: string, options: { restart?: boolean; startup?: boolean } = {}) => {
    const sk = session || currentSessionRef.current;
    const requestId = ++historyRequestRef.current;
    const isCurrent = () => historyRequestRef.current === requestId;
    if (options.restart) {
      // The transcript held no longer joins what is on screen: read it again from its newest end
      heldRef.current = null;
      heldEpochRef.current += 1;
      walkRef.current = null;
      syncOlder(null, { reloaded: true, state: 'idle', error: null });
    }
    let onScreen = bufferRoomRef.current === sk && allMessagesRef.current.length > 0;
    const apply = (page: HistoryPage) => {
      const sameRoom = sk === currentSessionRef.current;
      if (sameRoom) onLatestHeartbeat?.(page.read.heartbeatAt);
      // Prompts still sending or that failed to send are not in history; keep them
      // (read now, so one sent while the request was out is kept too).
      // Rows on screen keep their place: the reader may have started scrolling back.
      stageRead(sk, page.read).apply({ resetVisible: !onScreen, force: true });
      onScreen = true;
      if (sameRoom) onRunReport?.(sk, page.read.run, page.runToken);
    };
    try {
      // A hover or a completion notice may have started the first page already.
      const pending = prefetchesRef.current.get(sk);
      // The room now owns this request. A late hover completion cannot repopulate
      // the cache after a reset or keep a counter for every room ever visited.
      if (pending) prefetchesRef.current.delete(sk);
      const startup = options.startup && !pending && !cursorsRef.current;
      const firstLimit = startup ? STARTUP_PAGE_LIMIT : FIRST_PAGE_LIMIT;
      // A kept screen without its transcript used to wait for 500 entries on return.
      // With cursors, refresh its newest rows first and page back as on a cold open.
      const refreshKept = onScreen && cursorsRef.current && !heldFor(sk) && !options.restart;
      const first = pending ? await pending : !onScreen || refreshKept ? await readHistory(sk, firstLimit) : null;
      if (!isCurrent()) return;
      if (first) {
        apply(first);
        // The newest entries can all be hidden. Keep the room loading until
        // older rows arrive instead of briefly offering a new conversation.
        const hasRows = allMessagesRef.current.length > 0;
        if (hasRows) setHistoryLoaded(true);
        // A hover read went out before the room opened, so what it says of a run is
        // too old to show; a run it saw going is read again now. One it missed is
        // reported by the read that follows the subscription.
        const runToCheck = Boolean(pending && first.read.run.active);
        if (first.read.complete && !runToCheck) return;
        if (first.read.olderCursor && !runToCheck && heldFor(sk)?.cursor) {
          // If even the short page hit the gateway's own cap, leave that smaller
          // budget alone. Otherwise bound the speculative read, not user scrolls.
          const budget = first.read.raw.length >= firstLimit ? FIRST_PAGE_MAX_BYTES * 2 : undefined;
          // On startup the short first read tells us little about how many
          // entries fit. Preload at most one more screen alongside discovery.
          const older = fetchOlderRef.current({ maxBytes: budget, startup: startup || refreshKept });
          if (!hasRows) await older;
          return;
        }
      }
      // A paged room can join its newest entries to the pages already held. A
      // legacy room or a reset still needs the full window.
      const full = await readHistory(sk, cursorsRef.current && heldFor(sk) ? FIRST_PAGE_LIMIT : HISTORY_LIMIT);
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
  }, [applyMessageWindow, currentSessionRef, heldFor, onLatestHeartbeat, onRunReport, readHistory, stageRead, syncOlder]);

  // The page read goes through a ref: loadHistory is defined first and reads ahead after its own read
  const fetchOlderRef = useRef<(options?: OlderReadOptions) => Promise<void>>(async () => {});

  /**
   * Read the page before the oldest entries held and put it on screen. Pages that bring
   * no row (the gateway hides entries) are followed by the next, up to a point; one
   * page is read at a time, and one that lands after the room changed is dropped.
   */
  const fetchOlder = useCallback(async ({ retry, maxBytes, startup }: OlderReadOptions = {}) => {
    const limit = startup ? DEFAULT_VISIBLE_COUNT : OLDER_PAGE_LIMIT;
    const room = bufferRoomRef.current;
    if (!room || !heldFor(room)?.cursor) return;
    // After a failure the reader asks again with Retry; scrolling does not
    if (olderRef.current.state === 'error' && !retry) return;
    const epoch = heldEpochRef.current;
    if (pageEpochRef.current === epoch) return;
    const isCurrent = () => heldEpochRef.current === epoch && bufferRoomRef.current === room;
    pageEpochRef.current = epoch;
    syncOlder(heldFor(room), { state: 'loading', error: null });
    try {
      for (let empty = 0; empty < MAX_EMPTY_PAGES; empty++) {
        const before = heldFor(room);
        if (!before?.cursor) break;
        const page = await readChatHistory({ rpc, sessionKey: room, limit, cursor: before.cursor, maxBytes });
        if (!isCurrent()) return;
        if (page.windowReset || (before.sessionId && page.sessionId && before.sessionId !== page.sessionId)) {
          // The conversation changed under the cursor: what is loaded no longer joins it
          pageEpochRef.current = null;
          void loadHistoryRef.current(room, { restart: true });
          return;
        }
        const now = heldFor(room);
        if (!now) break;
        if (now.cursor !== before.cursor) {
          // The subscription refresh can extend the transcript while the first
          // page is in flight. Leave further pages for scrolling or search.
          // Keep reading for explicit requests and rooms with no visible rows.
          if (startup && allMessagesRef.current.length > 0 && now.raw[0]?.__openclaw?.id !== before.raw[0]?.__openclaw?.id) break;
          continue;
        }
        const joined = prependPage(now, page, { sessionKey: room });
        if (!joined) throw new Error('older messages came without ids');
        if (room === currentSessionRef.current && joined.heartbeatAt !== null && joined.heartbeatAt !== now.heartbeatAt) {
          onLatestHeartbeat?.(joined.heartbeatAt);
        }
        const rowsBefore = historyRows(now).length;
        heldRef.current = { room, history: joined };
        applyMessageWindow(screenRows(allMessagesRef.current, joined), false);
        syncOlder(joined, { state: 'loading', error: null });
        if (!joined.cursor || historyRows(joined).length > rowsBefore) break;
      }
      syncOlder(heldFor(room), { state: 'idle', error: null });
    } catch (e) {
      if (isCurrent()) syncOlder(heldFor(room), { state: 'error', error: e instanceof Error ? e.message : String(e) });
    } finally {
      if (pageEpochRef.current === epoch) pageEpochRef.current = null;
    }
  }, [applyMessageWindow, currentSessionRef, heldFor, onLatestHeartbeat, rpc, syncOlder]);
  fetchOlderRef.current = fetchOlder;
  const loadHistoryRef = useRef(loadHistory);
  loadHistoryRef.current = loadHistory;

  /**
   * Read the rest of a row chat.history cut short ("Show more"), and put the message whole in its
   * place. Throws when the gateway cannot give it whole; a room switch or reload meanwhile drops it.
   */
  const showFullMessage = useCallback(async (row: ChatMsg): Promise<void> => {
    const room = bufferRoomRef.current;
    const id = rowEntryId(row);
    const held = heldFor(room);
    const reference = held && id ? heldEntry(held, id) : null;
    if (!room || !held || !reference) throw new Error('This message is no longer loaded');
    const epoch = heldEpochRef.current;
    const whole = await readWholeMessage(rpc, room, held.sessionId ?? undefined, reference);
    const now = heldEpochRef.current === epoch ? heldFor(room) : null;
    if (!now) return;
    const next = withEntry(now, whole, { sessionKey: room });
    if (next === now) return;
    heldRef.current = { room, history: next };
    applyMessageWindow(screenRows(allMessagesRef.current, next), false);
  }, [applyMessageWindow, heldFor, rpc]);

  /**
   * Show older messages: reveal the rows buffered above the window, and read the
   * next page while few are left. Returns true while older messages remain.
   */
  const loadMore = useCallback(() => {
    const all = allMessagesRef.current;
    const currentVisible = visibleCountRef.current;
    const hidden = all.length - currentVisible;
    if (hidden > 0) {
      const newCount = Math.min(all.length, currentVisible + LOAD_MORE_BATCH);
      setVisibleCount(newCount);
      visibleCountRef.current = newCount;
      setMessages(all.slice(-newCount));
      if (all.length - newCount < READ_AHEAD_ROWS) void fetchOlderRef.current();
    } else {
      void fetchOlderRef.current();
    }
    setHidden(all.length > visibleCountRef.current);
    const more = all.length > visibleCountRef.current || hasCursor();
    setHasMore(more);
    return more;
  }, [hasCursor, setHidden]);

  /** Read the older page again after it failed. */
  const retryOlder = useCallback(() => { void fetchOlderRef.current({ retry: true }); }, []);

  /**
   * Read the next older page for a search, after a failed read too. Returns false when the
   * gateway has no older page to give. The window stays as it is: the rows land above it.
   */
  const readOlder = useCallback(() => {
    if (!hasCursor()) return false;
    void fetchOlderRef.current({ retry: true });
    return true;
  }, [hasCursor]);

  /** Widen the window so it starts at the held row `index` (a search match above it). Reads nothing. */
  const showFrom = useCallback((index: number) => {
    const all = allMessagesRef.current;
    const count = all.length - Math.max(0, index);
    if (count <= visibleCountRef.current) return;
    setVisibleCount(count);
    visibleCountRef.current = count;
    setMessages(all.slice(-count));
    setHidden(all.length > count);
    setHasMore(all.length > count || hasCursor());
  }, [hasCursor, setHidden]);

  /** How many reads were put on screen so far (see `after` of a staged read). */
  const readsApplied = useCallback(() => appliedReadsRef.current, []);

  /** The reader has seen that loaded pages were dropped. */
  const dismissReloaded = useCallback(() => {
    setOlder((prev) => (prev.reloaded ? { ...prev, reloaded: false } : prev));
  }, [setOlder]);

  /** Get all messages (full buffer, not just visible window). */
  const getAllMessages = useCallback(() => allMessagesRef.current, []);

  // The rows held above the window, which a search looks in too. The buffer never
  // changes without new rows on screen, so they are worked out again with those.
  const rowsAbove = useMemo(() => {
    const all = getAllMessages();
    return all.slice(0, Math.max(0, all.length - messages.length));
  }, [getAllMessages, messages]);

  /** Set all messages buffer directly, or via functional updater for atomic read-then-write. */
  const setAllMessages = useCallback((updater: ChatMsg[] | ((prev: ChatMsg[]) => ChatMsg[])) => {
    allMessagesRef.current = typeof updater === 'function' ? updater(allMessagesRef.current) : updater;
  }, []);

  /** Forget the transcript held for a reset room (or the room on screen when omitted). */
  const discardHistory = useCallback((sessionKey?: string) => {
    const target = sessionKey ?? currentSessionRef.current;
    if (target) {
      cancelReplyRead(target);
      roomCacheRef.current.delete(target);
      prefetchesRef.current.delete(target);
      clearSessionRecoveredRows(target);
    }
    if (sessionKey && sessionKey !== currentSessionRef.current) {
      return;
    }
    // A read that went out for the conversation that is gone must not bring it back, whichever way it lands
    historyRequestRef.current += 1;
    appliedReadsRef.current += 1;
    heldRef.current = null;
    heldEpochRef.current += 1;
    walkRef.current = null;
    setOlder(NO_OLDER);
  }, [cancelReplyRead, currentSessionRef, setOlder]);

  /**
   * Reset message state for a session switch. The room being left keeps its
   * last screen; `room`, the room opening, shows its own kept screen at once
   * when it has one, and the history load brings it up to date.
   */
  const resetMessageState = useCallback((room?: string) => {
    if (room) cancelReplyRead(room);
    rememberRoom(bufferRoomRef.current, allMessagesRef.current, heldFor(bufferRoomRef.current), visibleCountRef.current);
    historyRequestRef.current += 1;
    heldEpochRef.current += 1;
    walkRef.current = null;
    bufferRoomRef.current = room ?? null;
    setHistoryLoaded(false);
    const kept = room ? roomCacheRef.current.get(room) : undefined;
    heldRef.current = room && kept?.history ? { room, history: kept.history } : null;
    setOlder({ ...NO_OLDER, start: Boolean(kept?.history?.start && !kept.history.cursor), canRead: Boolean(kept?.history?.cursor) });
    if (kept) {
      applyMessageWindow(kept.rows, true);
      // A room left with older rows shown opens with them shown: the reader is where they were
      const visible = Math.min(kept.rows.length, kept.visible);
      if (kept.history && visible > visibleCountRef.current) {
        setVisibleCount(visible);
        visibleCountRef.current = visible;
        setHidden(kept.rows.length > visible);
        setHasMore(kept.rows.length > visible || hasCursor());
        setMessages(kept.rows.slice(-visible));
      }
      return;
    }
    setMessages([]);
    setVisibleCount(DEFAULT_VISIBLE_COUNT);
    visibleCountRef.current = DEFAULT_VISIBLE_COUNT;
    setHasMore(false);
    allMessagesRef.current = [];
  }, [applyMessageWindow, cancelReplyRead, hasCursor, heldFor, rememberRoom, setHidden, setOlder]);

  /**
   * A hover needs only an uncached room. A completion notice can also refresh a
   * room we left before the reply arrived. Both share the same in-flight limit.
   */
  const prefetchHistory = useCallback((room: string, refresh = false) => {
    if (!room || room === currentSessionRef.current || prefetchesRef.current.has(room)) return;
    const kept = roomCacheRef.current.get(room);
    if ((kept && !refresh) || prefetchesRef.current.size >= PREFETCH_LIMIT) return;
    if (document.visibilityState === 'hidden' || navigator.onLine === false) return;
    const epoch = keptEpochRef.current;
    const read = readHistory(room, FIRST_PAGE_LIMIT)
      .then((page) => {
        // A final received since this request is newer. Never cover it with the old page.
        if (roomCacheRef.current.get(room) !== kept) return null;
        // A short read can miss every loaded page. Let the opening read walk the
        // gap with the room on screen, where readTail can join it to those pages.
        if (kept?.history && page.read.olderCursor && !joinsHeld(kept.history, page.read.raw)
          && !(kept.history.sessionId && page.read.sessionId && kept.history.sessionId !== page.read.sessionId)) return null;
        if (prefetchesRef.current.get(room) === read && epoch === keptEpochRef.current) {
          const { history } = hasEntryIds(page.read.raw)
            ? absorbTail(kept?.history ?? null, page.read, { sessionKey: room })
            : { history: null };
          const rows = history
            ? screenRows(kept?.rows ?? [], history)
            : keepUnsentMessages(kept?.rows ?? [], processChatMessages(page.read.raw, { sessionKey: room }));
          const visible = kept && visibleAfterAppend(kept.rows, kept.visible, rows);
          if (rows.length) rememberRoom(room, rows, history, visible, kept?.speculative ?? true);
        }
        return page;
      })
      .catch(() => null)
      .finally(() => { if (prefetchesRef.current.get(room) === read) prefetchesRef.current.delete(room); });
    prefetchesRef.current.set(room, read);
  }, [currentSessionRef, readHistory, rememberRoom]);

  /** Only update the kept room. Its normal opening read reconciles the reply with the transcript. */
  const rememberBackgroundReply = useCallback((room: string, runId?: string, replies: ChatMsg[] = []) => {
    if (!room || room === currentSessionRef.current) return;
    const kept = roomCacheRef.current.get(room);
    const sameRun = runId && kept
      ? kept.rows.filter(row => row.liveFinal?.runId === runId || row.terminalRunId === runId || row.reconciledRunId === runId)
      : [];
    if (sameRun.length && replies.every(reply => sameRun.some(row => isLikelyDuplicateMessage(row, reply)))) return;
    if (replies.length && !sameRun.length) {
      cancelReplyRead(room);
      // A background cache may lack the new prompt. Its last answer can
      // have identical words while belonging to a different completed run.
      const previous = kept?.rows ?? [];
      const incoming = replies.map(row => ({ ...row, liveFinal: { runId, background: true } }));
      const { rows, final } = runId
        ? { rows: previous.concat(incoming), final: incoming.at(-1) }
        : mergeFinalRows(previous, incoming);
      const visible = kept && visibleAfterAppend(kept.rows, kept.visible, rows);
      rememberRoom(room, rows, kept?.history ?? null, visible, kept?.speculative ?? true);
      return final;
    }
    // History supplies missing text and puts a distinct second final in transcript order.
    // Coalesce notices and let a following final cancel the read.
    if (replyTimers.current.has(room) || replyTimers.current.size >= PREFETCH_LIMIT) return;
    replyTimers.current.set(room, setTimeout(() => {
      replyTimers.current.delete(room);
      prefetchHistory(room, true);
    }, REPLY_NOTICE_DELAY_MS));
  }, [cancelReplyRead, currentSessionRef, prefetchHistory, rememberRoom]);

  /**
   * Forget every room kept or being read ahead. The next connection can be to
   * another gateway, where the same session key holds another conversation.
   */
  const forgetRooms = useCallback(() => {
    clearReplyReads();
    historyRequestRef.current += 1;
    keptEpochRef.current += 1;
    roomCacheRef.current.clear();
    prefetchesRef.current.clear();
    clearRecoveredRows();
    // The rows on screen came from the last connection too: leaving them keeps nothing
    // until a read on this one has replaced them
    bufferRoomRef.current = null;
    heldRef.current = null;
    heldEpochRef.current += 1;
    walkRef.current = null;
    cursorsRef.current = false;
    setOlder(NO_OLDER);
  }, [clearReplyReads, setOlder]);

  return useMemo(() => ({
    messages,
    rowsAbove,
    setMessages,
    hasMore,
    older,
    historyLoaded,
    applyMessageWindow,
    stageRead,
    readTail,
    loadHistory,
    loadMore,
    retryOlder,
    readOlder,
    showFrom,
    showFullMessage,
    dismissReloaded,
    readsApplied,
    getAllMessages,
    setAllMessages,
    discardHistory,
    heldSessionId,
    resetMessageState,
    prefetchHistory,
    rememberBackgroundReply,
    forgetRooms,
  }), [
    messages,
    rowsAbove,
    hasMore,
    older,
    historyLoaded,
    setMessages,
    applyMessageWindow,
    stageRead,
    readTail,
    loadHistory,
    loadMore,
    retryOlder,
    readOlder,
    showFrom,
    showFullMessage,
    dismissReloaded,
    readsApplied,
    getAllMessages,
    setAllMessages,
    discardHistory,
    heldSessionId,
    resetMessageState,
    prefetchHistory,
    rememberBackgroundReply,
    forgetRooms,
  ]);
}
