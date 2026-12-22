import { useMessagePins, useVisibleReply } from './useNightChat';
import { ActivityTimeline, ChatOutline, ReplyStats } from './NightConversation';
import { canPin, completedTurns, isWorkStep, messageKey, summarizeSteps } from './nightTurns';
import { replyIndex, type ReplyMarker } from '@/features/sessions/replyMarkers';
import { LoadingStatus } from '@/components/ui/LoadingStatus';
import { useRef, useEffect, useLayoutEffect, useState, useCallback, useMemo, forwardRef, useImperativeHandle, type ReactNode } from 'react';
import type { ProcessingStage, ActivityLogEntry, ChatStreamState } from '@/contexts/ChatContext';
import type { RunRetry } from '@/types';
import { ToolCallBlock } from './ToolCallBlock';
import { MessageBubble } from './MessageBubble';
import { dayKey, dayLabel, extractMemories } from './utils';
import { anchorOf, anchorShift, firstVisibleIndex } from './scrollAnchor';
import type { ScrollAnchor } from './scrollAnchor';
import { DEFAULT_VISIBLE_COUNT } from '@/hooks/useChatMessages';
import type { OlderHistoryStatus } from '@/hooks/useChatMessages';

/** A hairline across the transcript with a word on it: a day, or the way to older messages */
function TranscriptDivider({ label }: { label: string }) {
  return (
    <div className="nerve-divider" role="separator" aria-label={label}>
      <span>{label}</span>
    </div>
  );
}
/** The top of the transcript when reading older messages failed: the reason is in the title, the way on is the button */
function OlderHistoryError({ error, onRetry }: { error: string | null; onRetry?: () => void }) {
  return (
    <div className="nerve-divider" role="alert" title={error ?? undefined}>
      <span>
        Could not load older messages.{' '}
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="cursor-pointer rounded-sm text-foreground underline underline-offset-2 transition-colors duration-[120ms] hover:text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
          >
            Retry
          </button>
        )}
      </span>
    </div>
  );
}
import type { Intervention } from './useIntervention';
import { InputQueue, ProcessList } from './InterventionControls';
import { LiveHorizon } from './LiveHorizon';
import { RunClock } from './components/RunClock';
import { RetryTurn, type FailedTurn } from './components/RetryTurn';
import { InputBar, type InputBarHandle } from './InputBar';
import { SearchBar } from './SearchBar';
import { useMessageSearch, holdsQuery } from './useMessageSearch';
import { ChatHeader, LiveToolLine, ProcessingIndicator, ScrollToBottomButton, StreamingMessage, ToolGroupBlock, toolStackClass } from './components';
import { isBlankAssistantRow, isMessageCollapsible, type AgentMessage } from './types';
import { isLongAgentMessage, type AgentParty } from './agentMessages';
import type { ChatMsg, ComposerQuestion, ImageAttachment, OutgoingUploadPayload, SendResult } from './types';
import type { BeadLinkTarget } from '@/features/beads';

interface ChatPanelProps {
  night?: boolean;
  replyMarker?: ReplyMarker;
  onReadReply?: (key: string, expected: ReplyMarker) => void;
  messages: ChatMsg[];
  onSend: (text: string, attachments?: ImageAttachment[], uploadPayload?: OutgoingUploadPayload) => void | SendResult | Promise<void | SendResult>;
  onAbort: () => void;
  intervention?: Intervention;
  isGenerating: boolean;
  stream: ChatStreamState;
  processingStage?: ProcessingStage;
  lastEventTimestamp?: number;
  retry?: RunRetry | null;
  failedTurn?: FailedTurn | null;
  /** When the run on screen started (epoch ms); the clock counts from it */
  runStartedAt?: number | null;
  currentToolDescription?: string | null;
  activityLog?: ActivityLogEntry[];
  onWakeWordState?: (enabled: boolean, toggle: () => void) => void;
  onReset?: () => void;
  /** Externally controlled search open state */
  searchOpen?: boolean;
  searchTarget?: { query: string; message: ChatMsg; room: string; nonce: number } | null;
  /** Called when search should close */
  onSearchClose?: () => void;
  /** HTML id for skip-to-content link */
  id?: string;
  /** Who speaks for the agent: the name on its replies and the header nameplate. */
  agentName?: string;
  /** The open session's own name when it is not the agent's (a channel peer or room, a cron job). */
  sessionName?: string;
  /** Identity hue of the agent family; tints idle panes in the header and transcript. */
  agentHue?: string;
  /** Names one end of an agent-to-agent message, from the live session list. */
  describeParty?: DescribeParty;
  /** Opens another chat, for the other end of an agent message. */
  onOpenSession?: (sessionKey: string) => void;
  /** Load more (older) messages: returns true if still more available */
  loadMore?: () => boolean;
  /** Whether there are older messages to load */
  hasMore?: boolean;
  /** The way back to older messages: a page being read, a read that failed, the start of the conversation */
  olderHistory?: OlderHistoryStatus;
  /** Read the older page again after it failed */
  onRetryOlder?: () => void;
  /** Rows held above the window: a search looks in them too */
  rowsAbove?: ChatMsg[];
  /** Read the next older page for a search; false when there is none */
  onReadOlder?: () => boolean;
  /** Widen the window so it starts at the held row `index` (a search match above it) */
  onShowRowsFrom?: (index: number) => void;
  /** Read the rest of a message history cut short ("Show more") */
  onShowFullMessage?: (row: ChatMsg) => Promise<void>;
  /** The reader has seen that loaded pages were dropped: stop saying so */
  onDismissReloaded?: () => void;
  /** True once this room's history has been fetched; an empty room says so only then */
  historyLoaded?: boolean;
  /** The open room; a new one opens at its latest message. */
  roomKey?: string;
  /** Performance mode freezes cosmetic live visuals such as the horizon. */
  performanceMode?: boolean;
  /** Mobile file browser toggle handler */
  onToggleFileBrowser?: () => void;
  /** Whether the mobile file browser is currently collapsed. */
  isFileBrowserCollapsed?: boolean;
  /** Mobile top bar toggle handler. */
  onToggleMobileTopBar?: () => void;
  /** Whether the mobile top bar is currently hidden. */
  isMobileTopBarHidden?: boolean;
  /** Open or reveal a safe workspace path in the file explorer/editor. */
  onOpenWorkspacePath?: (path: string) => void | Promise<void>;
  /** Configured path prefixes that should render as clickable inline path links. */
  pathLinkPrefixes?: string[];
  /** Configured shorthand aliases that should normalize to canonical workspace paths. */
  pathLinkAliases?: Record<string, string>;
  /** Open a dedicated bead viewer tab. */
  onOpenBeadId?: (target: BeadLinkTarget) => void | Promise<void>;
  /** Whether to show the compact Commands launcher inside the composer. */
  showCommandPaletteButton?: boolean;
  /** Open the command palette from the compact composer launcher. */
  onOpenCommandPalette?: () => void;
  /** Whether the composer's back handlers should run (false while another view hides the Chat pane). */
  backEnabled?: boolean;
  /** Open a realtime voice call with this session's agent. */
  onCall?: () => void;
  progressCard?: ReactNode;
  /** The agent's pending ask_user questions, docked above the composer. */
  questionDock?: ReactNode;
  question?: ComposerQuestion;
}

export type DescribeParty = (who: Pick<AgentMessage, 'sessionKey' | 'agentId' | 'sessionLabel'>) => AgentParty & { hue?: string };

export interface ChatPanelHandle {
  focusInput: () => void;
  addWorkspacePath: (path: string, kind: 'file' | 'directory', agentId?: string) => Promise<void>;
}

// Size the card against the room left after the header, queue and composer have taken their share.
function ChatViewport({ children, progressCard }: { children: ReactNode; progressCard?: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="relative flex min-h-0 flex-1 flex-col">{children}</div>
      {progressCard}
    </div>
  );
}

/** Thinking, tool calls, system lines, notification strips and long agent messages start folded; replies start open. */
function isCollapsedByDefault(msg: ChatMsg): boolean {
  if (msg.agentMessage) return isLongAgentMessage(msg);
  return Boolean(msg.isThinking) || Boolean(msg.isSystemNotification) || isMessageCollapsible(msg);
}

const NO_OLDER_HISTORY: OlderHistoryStatus = { state: 'idle', error: null, start: false, reloaded: false, hidden: false };
const NO_ROWS: ChatMsg[] = [];

/** A room left reading older rows: the row being read, and the last row it showed (what arrived after is news) */
interface LeftRoom {
  anchor: ScrollAnchor;
  lastKey: string | null;
}

/** How long the search waits for a match's highlight to render (a lazy body) before it stops watching. */
const SEARCH_MARK_WAIT_MS = 2000;

/** Whether the list has no layout box: another view hides the mounted panel, so nothing in it can be measured. */
function hasNoLayout(el: HTMLElement): boolean {
  return !el.isConnected || (el.clientHeight === 0 && el.getBoundingClientRect().height === 0);
}

/** What a row is known by across renders, or an empty string for a row with no id. */
function rowKeyOf(msg: ChatMsg | undefined): string {
  return msg?.msgId || msg?.tempId || '';
}

/** The key a row's open or folded state is kept under. */
function collapseKeyOf(msg: ChatMsg | undefined, index: number): string | number {
  return msg?.msgId || msg?.tempId || index;
}

/** Whether a turn's referenced memories hold the search query. */
function memoriesHold(msg: ChatMsg, query: string): boolean {
  if (msg.role !== 'user' || !query.trim()) return false;
  const { memories } = extractMemories(msg.rawText);
  return Boolean(memories && memories.toLowerCase().includes(query.toLowerCase()));
}

/** Main chat panel with message list, infinite scroll, search, and input bar. */
export const ChatPanel = forwardRef<ChatPanelHandle, ChatPanelProps>(function ChatPanel({
  messages, night = false, replyMarker, onReadReply,
  onSend, onAbort, intervention, isGenerating, stream,
  processingStage,
  lastEventTimestamp = 0, retry, failedTurn, runStartedAt = null, currentToolDescription = null, activityLog = [],
  onWakeWordState, onReset, searchOpen, searchTarget, onSearchClose, id, agentName = 'Agent', sessionName, agentHue,
  describeParty, onOpenSession, loadMore, hasMore = false, olderHistory = NO_OLDER_HISTORY, onRetryOlder, rowsAbove = NO_ROWS, onReadOlder, onShowRowsFrom, onShowFullMessage, onDismissReloaded, historyLoaded = false, roomKey, performanceMode = false, onToggleFileBrowser, isFileBrowserCollapsed = true,
  onToggleMobileTopBar, isMobileTopBarHidden = false,
  onOpenWorkspacePath,
  pathLinkPrefixes,
  pathLinkAliases,
  onOpenBeadId,
  showCommandPaletteButton = false,
  onOpenCommandPalette,
  backEnabled = true,
  onCall,
  progressCard,
  questionDock,
  question,
}, ref) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const messageRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const inputBarRef = useRef<InputBarHandle>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [autoScroll, setAutoScroll] = useState(true);
  // The resize observer reads these between renders, so they are written where the panel
  // learns or sets them, not after the next render: whether the chat follows the
  // conversation, and the scroll position the panel last saw or set.
  const followingRef = useRef(true);
  const lastScrollTop = useRef(0);
  const [collapsed, setCollapsed] = useState<Record<string | number, boolean>>({});
  const [unreadCount, setUnreadCount] = useState(0);
  const [fallbackStart, setFallbackStart] = useState<{ roomKey: string | undefined; at: number } | null>(null);
  const prevMessageCount = useRef(0);
  const prevNewestKey = useRef('');
  const sentinelRef = useRef<HTMLDivElement>(null);
  // The room on screen, as of the last commit
  const roomRef = useRef(roomKey);
  const loadMoreRef = useRef(loadMore);
  const hasMoreRef = useRef(hasMore);

  // The way back to older messages as the observer callback should see it
  const olderStateRef = useRef(olderHistory.state);
  const hiddenRef = useRef(olderHistory.hidden);
  const reloadedRef = useRef(olderHistory.reloaded);
  const reloadedDividerRef = useRef<HTMLDivElement>(null);
  const onDismissReloadedRef = useRef(onDismissReloaded);
  // The first row in view and where it stands, so rows that come in above it (a page of older
  // messages, rows shown from above the window, an image that loads) never move what is read
  const anchorRef = useRef<ScrollAnchor | null>(null);
  const rowNodesRef = useRef<HTMLElement[]>([]);
  // Where each room was left, when it was left reading above its end; and where the room just opened was
  const anchorsByRoomRef = useRef(new Map<string, LeftRoom>());
  const leftAnchorRef = useRef<LeftRoom | null>(null);
  // What the room on screen shows, as of the last commit: what is remembered of it when it is left
  const shownRef = useRef<{ count: number; lastKey: string | null }>({ count: 0, lastKey: null });
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  // Keep refs in sync so the observer callback always sees current values
  useEffect(() => { loadMoreRef.current = loadMore; }, [loadMore]);
  useEffect(() => { hasMoreRef.current = hasMore; }, [hasMore]);
  useEffect(() => { olderStateRef.current = olderHistory.state; }, [olderHistory.state]);
  useEffect(() => { hiddenRef.current = olderHistory.hidden; }, [olderHistory.hidden]);
  useEffect(() => { reloadedRef.current = olderHistory.reloaded; }, [olderHistory.reloaded]);
  useEffect(() => { onDismissReloadedRef.current = onDismissReloaded; }, [onDismissReloaded]);

  /** The rows on the page, from top to bottom */
  const readRowNodes = useCallback(() => {
    const content = contentRef.current;
    rowNodesRef.current = content ? Array.from(content.querySelectorAll<HTMLElement>('[data-row-key]')) : [];
    return rowNodesRef.current;
  }, []);

  /** Remember the first row in view and where it stands. Nothing is held while the chat follows the conversation. */
  const captureAnchor = useCallback(() => {
    const el = scrollRef.current;
    if (!el || followingRef.current) {
      anchorRef.current = null;
      return;
    }
    // A hidden panel measures every row as zero: the row that was being read stays remembered until it shows again
    if (hasNoLayout(el)) return;
    const nodes = rowNodesRef.current;
    const edge = el.getBoundingClientRect().top;
    const first = firstVisibleIndex(nodes.length, (i) => nodes[i].getBoundingClientRect().bottom, edge);
    anchorRef.current = first < 0
      ? null
      : anchorOf(nodes.slice(first, first + 4).map((node) => ({ key: node.dataset.rowKey ?? '', top: node.getBoundingClientRect().top - edge })));
  }, []);

  /** Scroll until the remembered row stands where it did. */
  const restoreAnchor = useCallback(() => {
    const el = scrollRef.current;
    const anchor = anchorRef.current;
    if (!el || !anchor || followingRef.current || hasNoLayout(el)) return;
    const nodes = rowNodesRef.current;
    const edge = el.getBoundingClientRect().top;
    const shift = anchorShift(anchor, (key) => {
      const node = nodes.find((candidate) => candidate.dataset.rowKey === key);
      return node && node.isConnected ? node.getBoundingClientRect().top - edge : null;
    });
    if (Math.abs(shift) < 1) return;
    el.scrollTop += shift;
    lastScrollTop.current = el.scrollTop;
  }, []);

  /**
   * A room opened again after it was left reading above its end: once the rows it shows are the
   * ones it was left on, the view goes back to the row that was being read. When the room's first
   * rows do not hold that row (`final`), it is not there any more and the room opens at its end.
   */
  const takeLeftAnchor = useCallback((final: boolean) => {
    const left = leftAnchorRef.current;
    const nodes = rowNodesRef.current;
    if (!left || nodes.length === 0) return;
    if (left.anchor.rows.some((row) => nodes.some((node) => node.dataset.rowKey === row.key))) {
      leftAnchorRef.current = null;
      followingRef.current = false;
      setAutoScroll(false);
      anchorRef.current = left.anchor;
      // What arrived while the room was away is below the row being read: the way down says how much
      const rowsNow = messagesRef.current;
      const last = left.lastKey === null ? -1 : rowsNow.findIndex((row) => (row.msgId || row.tempId) === left.lastKey);
      setUnreadCount(last >= 0 ? rowsNow.length - last - 1 : 0);
      prevMessageCount.current = rowsNow.length;
      prevNewestKey.current = rowKeyOf(rowsNow[rowsNow.length - 1]);
    } else if (final) {
      leftAnchorRef.current = null;
    }
  }, []);

  // The rows changed above or below the view: read them again and hold the row in view where it was
  useLayoutEffect(() => {
    // A room just opened: the room effect below places the view
    if (roomRef.current !== roomKey) return;
    const lastRow = messages[messages.length - 1];
    shownRef.current = { count: messages.length, lastKey: lastRow ? lastRow.msgId || lastRow.tempId || null : null };
    readRowNodes();
    takeLeftAnchor(true);
    restoreAnchor();
    captureAnchor();
  }, [messages, olderHistory.state, hasMore, roomKey, readRowNodes, takeLeftAnchor, restoreAnchor, captureAnchor]);

  // Infinite scroll: load older messages when the sentinel enters the view. It is observed again
  // whenever the top of the list changes, so a sentinel still in view after rows came in asks for more.
  const topKey = `${messages[0]?.msgId ?? ''}:${messages.length}:${olderHistory.state}:${olderHistory.hidden}`;
  useEffect(() => {
    if (!loadMoreRef.current || !hasMoreRef.current) return;
    const sentinel = sentinelRef.current;
    const container = scrollRef.current;
    if (!sentinel || !container) return;

    let active = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!active || !entries[0].isIntersecting || !loadMoreRef.current || !hasMoreRef.current) return;
        // After a failure the Retry button asks for the page; rows read before it are still there to show
        if (olderStateRef.current === 'error' && !hiddenRef.current) return;
        captureAnchor();
        loadMoreRef.current();
      },
      // Fill a short room while following the latest reply. Only fetch beyond
      // the viewport once the reader has started scrolling back.
      { root: container, rootMargin: autoScroll ? '0px' : '200px 0px 0px 0px', threshold: 0 },
    );

    observer.observe(sentinel);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [autoScroll, loadMore, hasMore, topKey, captureAnchor]);

  // Pages the reader had loaded were dropped: the divider that says so is brought into view, unless the
  // chat follows the conversation (the reader is at the end, and has nothing above to miss)
  useEffect(() => {
    if (!olderHistory.reloaded) return;
    if (followingRef.current) {
      onDismissReloadedRef.current?.();
      return;
    }
    reloadedDividerRef.current?.scrollIntoView({ block: 'start' });
    // That scroll is the panel's own: it is not the reader moving up
    if (scrollRef.current) lastScrollTop.current = scrollRef.current.scrollTop;
  }, [olderHistory.reloaded]);

  // Expose focusInput to parent
  useImperativeHandle(ref, () => ({
    focusInput: () => inputBarRef.current?.focus(),
    addWorkspacePath: async (path: string, kind: 'file' | 'directory', agentId?: string) => {
      await inputBarRef.current?.addWorkspacePath(path, kind, agentId);
    },
  }), []);

  // Clean up stale messageRefs when messages change
  useEffect(() => {
    const validIndices = new Set(messages.map((_, i) => i));
    for (const key of messageRefs.current.keys()) {
      if (!validIndices.has(key)) messageRefs.current.delete(key);
    }
  }, [messages]);

  // Message search: the rows on screen and the rows held above them. A match above the
  // window widens it down to the match; the reveal and scroll below then find it on screen.
  const searchRows = useMemo(() => (rowsAbove.length > 0 ? [...rowsAbove, ...messages] : messages), [rowsAbove, messages]);
  const search = useMessageSearch(searchRows, rowsAbove.length);
  // The rows the search marks: only a row that holds the query is handed it, and only once typing
  // pauses, so the rest keep a stable prop and are not drawn again as the query changes
  const { settledQuery } = search;
  const markedRows = useMemo(() => {
    const rows = new Set<number>();
    messages.forEach((msg, index) => {
      if (holdsQuery(msg, settledQuery)) rows.add(index);
    });
    return rows;
  }, [messages, settledQuery]);
  const heldMatchIndex = search.currentMatch?.messageIndex;
  const matchAbove = heldMatchIndex !== undefined && heldMatchIndex < rowsAbove.length ? heldMatchIndex : null;
  useEffect(() => {
    if (matchAbove !== null) onShowRowsFrom?.(matchAbove);
  }, [matchAbove, onShowRowsFrom]);

  // Search older: pages are read for the query until it is found, the conversation's start
  // is reached or a read fails. Typing, closing the search or opening another room stops it.
  const [olderQuery, setOlderQuery] = useState<{ query: string; room: string | undefined } | null>(null);
  // Another room opened: coming back to this one does not take the reading up again
  const [olderRoom, setOlderRoom] = useState(roomKey);
  if (olderRoom !== roomKey) {
    setOlderRoom(roomKey);
    setOlderQuery(null);
  }
  const olderUnsearched = hasMore && !olderHistory.start;
  const searchingOlder = search.isActive && olderQuery !== null && olderQuery.query === search.query && olderQuery.room === roomKey
    && search.matchCount === 0 && olderUnsearched && olderHistory.state !== 'error';
  useEffect(() => {
    if (!searchingOlder || olderHistory.state !== 'idle') return;
    // The gateway has no older page after all: the search stops
    if (!onReadOlder?.()) setOlderQuery(null);
  }, [searchingOlder, olderHistory.state, onReadOlder]);
  const searchOlder = useCallback(() => {
    // The first page is asked for here, so a read that failed before is tried again
    if (onReadOlder?.()) setOlderQuery({ query: search.query, room: roomKey });
  }, [onReadOlder, search.query, roomKey]);
  const { setQuery } = search;
  const changeQuery = useCallback((q: string) => {
    setQuery(q);
    setOlderQuery(null);
  }, [setQuery]);

  // Search reveal (#412): the current match's row opens while it is the current match,
  // with its referenced memories when they hold the query (a tool group opens its own
  // matching entries). Nothing is written to `collapsed`, so moving to another match or
  // ending the search folds back what search opened, and what the operator opened or
  // folded by hand stays as they left it. Toggling a revealed row hands it to the operator.
  const matchIndex = heldMatchIndex !== undefined && matchAbove === null ? heldMatchIndex - rowsAbove.length : undefined;
  const matchMsg = matchIndex !== undefined ? messages[matchIndex] : undefined;
  const matchKey = matchIndex !== undefined ? collapseKeyOf(matchMsg, matchIndex) : null;
  const paletteRequest = searchOpen && searchTarget?.room === roomKey ? searchTarget?.nonce : undefined;
  const revealToken = matchKey !== null ? JSON.stringify([settledQuery, search.currentMatchIndex, matchKey, paletteRequest]) : null;
  const [handedOver, setHandedOver] = useState<{ token: string | null; keys: Array<string | number> }>({ token: null, keys: [] });
  // A new current match starts with nothing handed over
  if (handedOver.token !== revealToken) setHandedOver({ token: revealToken, keys: [] });
  const revealed = new Set<string | number>();
  if (matchKey !== null && matchMsg) {
    revealed.add(matchKey);
    if (memoriesHold(matchMsg, settledQuery)) revealed.add(`mem-${matchKey}`);
  }
  if (handedOver.token === revealToken) handedOver.keys.forEach((key) => revealed.delete(key));
  // Row components skip re-renders on new callbacks, so the toggles read the reveal from here
  const revealedRef = useRef(revealed);
  useLayoutEffect(() => { revealedRef.current = revealed; });
  const handOver = useCallback((key: string | number) => {
    setHandedOver((prev) => ({ token: prev.token, keys: [...prev.keys, key] }));
  }, []);

  // Sync external search state with internal
  // We intentionally only react to searchOpen changes to avoid infinite loops
  useEffect(() => {
    if (searchOpen && !search.isActive) {
      search.open();
    } else if (!searchOpen && search.isActive) {
      search.close();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only sync on external searchOpen changes
  }, [searchOpen]);

  const lastJump = useRef(0);
  const setSearchQuery = search.setQuery;
  useEffect(() => {
    if (!searchOpen || !searchTarget || searchTarget.room !== roomKey || lastJump.current === searchTarget.nonce) return;
    lastJump.current = searchTarget.nonce;
    setSearchQuery(searchTarget.query, searchTarget.message);
  }, [roomKey, searchOpen, searchTarget, setSearchQuery]);

  // Wrap close to also notify parent
  const handleSearchClose = useCallback(() => {
    search.close();
    setOlderQuery(null);
    onSearchClose?.();
  }, [search, onSearchClose]);

  const scrollToBottom = useCallback(() => {
    if (scrollRef.current && autoScroll) {
      requestAnimationFrame(() => {
        const el = scrollRef.current;
        if (!el || !followingRef.current) return;
        el.scrollTop = el.scrollHeight;
        lastScrollTop.current = el.scrollTop;
      });
    }
  }, [autoScroll]);

  useEffect(scrollToBottom, [messages, stream.html, scrollToBottom]);
  // The same before the frame paints, so rows that replace the room's (a room
  // opening, history arriving) never show from the top for a frame first.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    // (the ref knows at once what the state will say a render later: a room opened where it was left is not at its end)
    if (!el || !autoScroll || !followingRef.current) return;
    el.scrollTop = el.scrollHeight;
    lastScrollTop.current = el.scrollTop;
  }, [messages, autoScroll]);

  // The operator sends a message from this tab: it answers what is on screen, so the view goes to the end
  // with it, wherever they were reading, as the scroll to bottom button does. Their own message is not unread.
  useLayoutEffect(() => {
    const newest = messages[messages.length - 1];
    if (newest?.role !== 'user' || !newest.tempId || rowKeyOf(newest) === prevNewestKey.current) return;
    followingRef.current = true;
    setAutoScroll(true);
    setUnreadCount(0);
    anchorRef.current = null;
    // The unread count below then finds nothing new
    prevMessageCount.current = messages.length;
    prevNewestKey.current = rowKeyOf(newest);
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    lastScrollTop.current = el.scrollTop;
  }, [messages]);

  // A room opens at its latest message, wherever the last room was scrolled to: a
  // room shown from what was kept of it replaces the rows without emptying the view
  // first, so nothing else brings the view back down.
  useLayoutEffect(() => {
    if (roomRef.current === roomKey) return;
    // The room being left is remembered where it was read, unless it was left at its end
    const leftRoom = roomRef.current;
    const anchors = anchorsByRoomRef.current;
    if (leftRoom !== undefined) {
      anchors.delete(leftRoom);
      // Only a room left with older rows shown (beyond the default window) is worth coming back to where it was
      if (!followingRef.current && anchorRef.current && shownRef.current.count > DEFAULT_VISIBLE_COUNT) {
        anchors.set(leftRoom, { anchor: anchorRef.current, lastKey: shownRef.current.lastKey });
        while (anchors.size > 12) anchors.delete(anchors.keys().next().value as string);
      }
    }
    leftAnchorRef.current = roomKey !== undefined ? anchors.get(roomKey) ?? null : null;
    roomRef.current = roomKey;
    anchorRef.current = null;
    followingRef.current = true;
    setAutoScroll(true);
    setUnreadCount(0);
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    lastScrollTop.current = el.scrollTop;
    // The rows of the room may be here already (when they are the old room's, nothing matches yet)
    readRowNodes();
    takeLeftAnchor(false);
    restoreAnchor();
    captureAnchor();
  }, [roomKey, readRowNodes, takeLeftAnchor, restoreAnchor, captureAnchor]);

  // Content that grows after it rendered (a lazy chart, an image that loads, an embed)
  // changes no message, so follow it here while the chat follows the conversation.
  // The same when the list itself gets shorter (the phone keyboard, a taller composer,
  // the question dock): nothing scrolls and no row changes, so only this sees it.
  useEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!followingRef.current) {
        // Something above the view grew or shrank (an image loaded, a row opened): the row being read stays
        restoreAnchor();
        return;
      }
      el.scrollTop = el.scrollHeight;
      lastScrollTop.current = el.scrollTop;
    });
    observer.observe(content);
    observer.observe(el);
    return () => observer.disconnect();
  }, [restoreAnchor]);

  // NOTE: Cmd+F and Escape are now handled globally in App.tsx via useKeyboardShortcuts

  // Scroll to the current match when it changes (its row is already open, see the search reveal)
  useEffect(() => {
    if (revealToken === null || matchIndex === undefined) return;
    const row = messageRefs.current.get(matchIndex);
    if (!row || !scrollRef.current) return;
    followingRef.current = false;
    setAutoScroll(false);
    // Opening a search result changes the transcript height. Record the new
    // position before a resize can restore the old row mid-animation.
    const reveal = (target: Element) => {
      target.scrollIntoView({ behavior: night ? 'instant' : 'smooth', block: 'center' });
      if (night && scrollRef.current) {
        lastScrollTop.current = scrollRef.current.scrollTop;
        captureAnchor();
      }
    };
    reveal(row);
    // Then the marked text itself, once: it can sit in a result or memories box that
    // scrolls on its own, and a body drawn by the lazy markdown renderer shows only its
    // fallback until the chunk loads. Watch the row until the mark appears, for a while.
    // (The observer and frame callbacks run after this effect returns, so `frame` and `giveUp` are set by then.)
    const scrollToMark = () => {
      const mark = row.querySelector('mark.search-highlight');
      if (!mark) return;
      stop();
      reveal(mark);
    };
    const observer = new MutationObserver(scrollToMark);
    const stop = () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(giveUp);
    };
    observer.observe(row, { childList: true, subtree: true });
    const frame = requestAnimationFrame(scrollToMark);
    const giveUp = setTimeout(stop, SEARCH_MARK_WAIT_MS);
    return stop;
  }, [revealToken, matchIndex, night, captureAnchor]);

  // Track unread messages when scrolled up: the rows that came in after the newest one that was there.
  // Older rows read above do not count, whatever their number.
  useEffect(() => {
    if (!autoScroll) {
      const before = prevNewestKey.current;
      const at = before ? messages.findIndex((m) => rowKeyOf(m) === before) : -1;
      // When that row is gone (a live reply history has since recorded) the count is what the rows grew by
      const added = at >= 0 ? messages.length - at - 1 : Math.max(0, messages.length - prevMessageCount.current);
      if (added > 0) setUnreadCount(prev => prev + added);
    }
    prevMessageCount.current = messages.length;
    prevNewestKey.current = rowKeyOf(messages[messages.length - 1]);
  }, [messages, autoScroll]);

  // Processing timer: counts from the run's start while generating. When a caller
  // omits runStartedAt, falls back to when the open room began generating.
  useLayoutEffect(() => {
    if (!isGenerating) {
      setFallbackStart(null);
      return;
    }
    const now = Date.now();
    if (runStartedAt === null) {
      setFallbackStart((prev) => (prev !== null && prev.roomKey === roomKey ? prev : { roomKey, at: now }));
    } else {
      setFallbackStart(null);
    }
  }, [isGenerating, runStartedAt, roomKey]);

  const loadingRoom = !historyLoaded && messages.length === 0 && !isGenerating && olderHistory.state !== 'error';
  const activeRunStart = isGenerating
    ? (runStartedAt ?? (fallbackStart !== null && fallbackStart.roomKey === roomKey ? fallbackStart.at : null))
    : null;

  const handleScroll = () => {
    if (!scrollRef.current) return;
    const el = scrollRef.current;
    const isAtBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    // Only a move up leaves the bottom. Content growing under the view moves the bottom
    // away without moving the view, and must not read as the operator scrolling up.
    const movedUp = el.scrollTop < lastScrollTop.current;
    lastScrollTop.current = el.scrollTop;
    if (isAtBottom) {
      followingRef.current = true;
      setAutoScroll(true);
      setUnreadCount(0);
      if (reloadedRef.current) onDismissReloadedRef.current?.();
    } else if (movedUp) {
      followingRef.current = false;
      setAutoScroll(false);
    }
    // The reader scrolled up past the divider that says pages were dropped: it was seen
    if (movedUp && reloadedRef.current) {
      const divider = reloadedDividerRef.current;
      if (divider && divider.getBoundingClientRect().top > el.getBoundingClientRect().top) onDismissReloadedRef.current?.();
    }
    captureAnchor();
  };

  const handleScrollToBottom = () => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      lastScrollTop.current = scrollRef.current.scrollTop;
      followingRef.current = true;
      setAutoScroll(true);
      setUnreadCount(0);
    }
  };

  const toggleCollapse = useCallback((idx: number) => {
    // Resolve to stable msgId so collapse state survives list reordering.
    const msg = messagesRef.current[idx];
    const key = collapseKeyOf(msg, idx);
    if (revealedRef.current.has(key)) {
      // Open for search: the click folds it, and it is the operator's from now on
      handOver(key);
      setCollapsed(prev => ({ ...prev, [key]: true }));
      return;
    }
    // Flip what is on screen: a tool group or thinking block starts folded, so the first click opens it.
    setCollapsed(prev => ({ ...prev, [key]: !(prev[key] ?? (msg ? isCollapsedByDefault(msg) : false)) }));
  }, [handOver]);

  const toggleMemory = useCallback((key: string) => {
    if (revealedRef.current.has(key)) {
      handOver(key);
      setCollapsed(prev => ({ ...prev, [key]: true }));
      return;
    }
    setCollapsed(prev => ({ ...prev, [key]: !(prev[key] ?? true) }));
  }, [handOver]);

  const boundary = night ? replyIndex(messages, replyMarker) : -1;
  const isFolded = (row: ChatMsg, key: string | number) =>
    !revealed.has(key) && (collapsed[key] ?? isCollapsedByDefault(row));
  const answer = messages[boundary];
  useVisibleReply(scrollRef, roomKey, replyMarker, answer,
    night && backEnabled && !!answer && !isFolded(answer, collapseKeyOf(answer, boundary)), onReadReply);
  const pins = useMessagePins(night ? roomKey : undefined, searchRows);
  const summaries = useMemo(() => night ? completedTurns(messages) : null, [messages, night]);
  const [jump, setJump] = useState<{ room?: string; row: ChatMsg }>();
  const showMessage = (row: ChatMsg, at: number) => {
    if (at < rowsAbove.length) onShowRowsFrom?.(at);
    if (search.isActive) handleSearchClose();
    const key = collapseKeyOf(row, at - rowsAbove.length);
    setCollapsed(prev => ({ ...prev, [key]: false }));
    setJump({ room: roomKey, row });
  };
  const pauseFollow = () => {
    followingRef.current = false;
    setAutoScroll(false);
    captureAnchor();
  };
  useLayoutEffect(() => {
    if (!jump) return;
    if (jump.room !== roomKey) { setJump(undefined); return; }
    const targetKey = messageKey(jump.row);
    const index = messages.findIndex(row => row === jump.row || (canPin(row) && messageKey(row) === targetKey));
    const node = messageRefs.current.get(index);
    if (!node) { setJump(undefined); return; }
    followingRef.current = false;
    setAutoScroll(false);
    node.scrollIntoView({ block: 'center' });
    if (scrollRef.current) lastScrollTop.current = scrollRef.current.scrollTop;
    captureAnchor();
    setJump(undefined);
  }, [jump, messages, roomKey, captureAnchor]);

  // First message time for mission time calculation
  const firstMessageTime = messages.length > 0 ? messages[0].timestamp : null;

  const isToolMessage = (msg: ChatMsg) => (msg.role === 'tool' || msg.role === 'toolResult') && !msg.agentMessage;

  /** Both ends of an agent message: the other agent, and this chat's own. */
  const agentEnds = ({ agentMessage }: ChatMsg) => {
    if (!agentMessage || !describeParty) return undefined;
    const other = describeParty(agentMessage);
    const own = describeParty({ sessionKey: roomKey });
    return {
      from: agentMessage.direction === 'received' ? other : own,
      to: agentMessage.direction === 'received' ? own : other,
      openKey: other.listed && agentMessage.sessionKey !== roomKey ? agentMessage.sessionKey : undefined,
    };
  };

  const renderMessage = (msg: ChatMsg, i: number) => {
    const collapseKey = collapseKeyOf(msg, i);
    const isCollapsed = isFolded(msg, collapseKey);
    const memoryKey = `mem-${collapseKey}`;
    const isMemoryCollapsed = revealed.has(memoryKey) ? false : (collapsed[memoryKey] ?? true);
    const isCurrentMatch = matchIndex === i;
    const turn = summaries?.get(i);
    const stableKey = msg.msgId || msg.tempId || `${msg.role}-${msg.timestamp.getTime()}-${i}`;

    if (isToolMessage(msg)) {
      return (
        <div
          key={stableKey}
          data-row-key={stableKey}
          ref={(el) => { if (el) messageRefs.current.set(i, el); }}
        >
          {msg.toolGroup ? (
            // Grouped tool bubble (multiple consecutive tool calls)
            <ToolGroupBlock
              timeline={night}
              msg={msg}
              index={i}
              isCollapsed={isCollapsed}
              onToggleCollapse={toggleCollapse}
              searchQuery={markedRows.has(i) ? settledQuery : undefined}
              isCurrentMatch={isCurrentMatch}
            />
          ) : (
            // Single tool call
            <ToolCallBlock
              msg={msg}
              index={i}
              isCollapsed={isCollapsed}
              onToggleCollapse={toggleCollapse}
              searchQuery={markedRows.has(i) ? settledQuery : undefined}
              isCurrentMatch={isCurrentMatch}
            />
          )}
        </div>
      );
    }

    return (
      <div
        key={stableKey}
        data-row-key={stableKey}
        data-new-reply={boundary === i && !isCollapsed ? '' : undefined}
        ref={(el) => { if (el) messageRefs.current.set(i, el); }}
      >
        {night && boundary === i && <div className="night-new"><TranscriptDivider label="New since you left" /></div>}
        <MessageBubble
          pinned={night && pins.keys.size > 0 && pins.keys.has(messageKey(msg))}
          onPin={night && canPin(msg) ? pins.toggle : undefined}
          msg={msg}
          index={i}
          isCollapsed={isCollapsed}
          isMemoryCollapsed={isMemoryCollapsed}
          memoryKey={memoryKey}
          onToggleCollapse={toggleCollapse}
          onToggleMemory={toggleMemory}
          firstMessageTime={firstMessageTime}
          searchQuery={markedRows.has(i) ? settledQuery : undefined}
          isCurrentMatch={isCurrentMatch}
          agentName={agentName}
          agentHue={agentHue}
          agentEnds={agentEnds(msg)}
          onOpenSession={onOpenSession}
          onOpenWorkspacePath={onOpenWorkspacePath}
          pathLinkPrefixes={pathLinkPrefixes}
          pathLinkAliases={pathLinkAliases}
          onOpenBeadId={onOpenBeadId}
          onShowMore={onShowFullMessage}
        />
        {!isCollapsed && turn && <ReplyStats turn={turn} />}
      </div>
    );
  };

  // A reply with nothing in it is never a bubble, whatever put it in the list. The rows
  // that remain keep their place in `messages`: search and collapse key on that index.
  const shown = messages
    .map((msg, index) => ({ msg, index, day: dayKey(msg.timestamp) }))
    .filter(({ msg }) => !isBlankAssistantRow(msg));

  // Day dividers: only when the visible transcript spans more than one day, so a single
  // day's room carries no label at all. The first group gets its label too. A row that
  // is not drawn neither opens a day nor keeps one apart.
  const spansDays = new Set(shown.map((row) => row.day)).size > 1;
  const dividerBefore = (k: number): ReactNode | null => {
    if (!spansDays) return null;
    if (k > 0 && shown[k].day === shown[k - 1].day) return null;
    return <TranscriptDivider key={`day-${shown[k].day}-${shown[k].index}`} label={dayLabel(shown[k].msg.timestamp)} />;
  };

  // Consecutive tool messages share one bordered stack, rows split by 1px rules.
  const transcript: ReactNode[] = [];
  for (let k = 0; k < shown.length; k++) {
    const { msg, index } = shown[k];
    const divider = dividerBefore(k);
    if (divider) transcript.push(divider);
    if (night && isWorkStep(msg)) {
      const start = k;
      while (k + 1 < shown.length && shown[k + 1].day === shown[start].day && isWorkStep(shown[k + 1].msg)) k++;
      const steps = shown.slice(start, k + 1);
      if (steps.length === 1 && !isToolMessage(msg)) {
        transcript.push(renderMessage(msg, index));
        continue;
      }
      const stats = summarizeSteps(steps.map(step => step.msg), false);
      const key = 'activity-' + roomKey + '-' + collapseKeyOf(msg, index);
      transcript.push(
        <ActivityTimeline key={key} rowKey={key} calls={stats.calls} failed={stats.failed} names={[...stats.names.keys()]}
          onOpen={pauseFollow} onRowsChange={readRowNodes} reveal={steps.some(step => step.index === matchIndex) ? revealToken : null}>
          {steps.map(step => renderMessage(step.msg, step.index))}
        </ActivityTimeline>,
      );
      continue;
    }
    if (!isToolMessage(msg)) {
      transcript.push(renderMessage(msg, index));
      continue;
    }
    const runStart = k;
    const run: ReactNode[] = [];
    // A stack never crosses a day boundary: the next day's tools start a new stack after its divider.
    while (k < shown.length && isToolMessage(shown[k].msg) && (k === runStart || shown[k].day === shown[k - 1].day)) {
      run.push(renderMessage(shown[k].msg, shown[k].index));
      k++;
    }
    k--;
    const first = shown[runStart].msg;
    const runKey = `tools-${first.msgId || first.tempId || `${first.timestamp.getTime()}-${shown[runStart].index}`}`;
    transcript.push(
      <div key={runKey} className={`my-1.5 ml-6 ${toolStackClass}`}>
        {run}
      </div>,
    );
  }

  const panel = (
    <div id={id} data-night-chat={night ? '' : undefined} className="nerve-room-plate isolate h-full flex flex-col min-w-0 relative">
      {/* The live horizon: a faint equalizer behind the composer while this session works */}
      <LiveHorizon active={isGenerating} performanceMode={performanceMode} />
      {/* Session header */}
      <ChatHeader
        onReset={onReset}
        onAbort={onAbort}
        canStop={intervention?.canStop === true}
        processes={intervention?.processes && <ProcessList key={intervention.processes.revision} target={intervention.processes} />}
        isGenerating={isGenerating}
        agentName={agentName}
        sessionName={sessionName}
        agentHue={agentHue}
        processingStage={processingStage}
        currentToolDescription={currentToolDescription}
        retry={retry}
        onToggleFileBrowser={onToggleFileBrowser}
        isFileBrowserCollapsed={isFileBrowserCollapsed}
        onToggleMobileTopBar={onToggleMobileTopBar}
        isMobileTopBarHidden={isMobileTopBarHidden}
        onCall={onCall}
      />

      {/* Search Bar */}
      {search.isActive && (
        <SearchBar
          query={search.query}
          onQueryChange={changeQuery}
          matchCount={search.matchCount}
          currentMatchIndex={search.currentMatchIndex}
          onNext={search.nextMatch}
          onPrev={search.prevMatch}
          onClose={handleSearchClose}
          olderUnsearched={olderUnsearched}
          searchingOlder={searchingOlder}
          onSearchOlder={onReadOlder ? searchOlder : undefined}
        />
      )}

      {/* Messages */}
      <ChatViewport progressCard={progressCard}>
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          role="log"
          aria-label="Chat messages"
          aria-busy={loadingRoom}
          className="nerve-room flex-1 overflow-y-auto overflow-x-hidden px-3 sm:px-6"
          // The panel holds the row in view still itself (see scrollAnchor); the browser must not move it as well
          style={{ overflowAnchor: 'none' }}
        >
        {/* The transcript takes the whole column; prose is capped only on very wide screens (--reading-measure) */}
        <div ref={contentRef} className="flex w-full flex-col gap-1 py-4">
          {/* The way back to older messages: the sentinel that asks for more, a page being read, a read that failed, the start */}
          {olderHistory.state === 'error' && <OlderHistoryError error={olderHistory.error} onRetry={onRetryOlder} />}
          {(olderHistory.state !== 'error' || olderHistory.hidden) && hasMore && (
            <div ref={sentinelRef}>
              <TranscriptDivider label={olderHistory.state === 'loading' ? 'Loading older messages' : 'Older messages'} />
            </div>
          )}
          {!hasMore && olderHistory.state === 'idle' && olderHistory.start && messages.length > 0 && (
            <TranscriptDivider label="Start of conversation" />
          )}
          {olderHistory.reloaded && (
            <div ref={reloadedDividerRef} data-reloaded-divider>
              <TranscriptDivider label="Reloaded from the latest messages" />
            </div>
          )}

          {/* The empty room: said only once history has been fetched, never while it loads */}
          {historyLoaded && !hasMore && olderHistory.state === 'idle' && messages.length === 0 && !isGenerating && (
            <div className="flex flex-1 flex-col items-center justify-center gap-1 px-6 py-16 text-center select-none">
              <p className="text-[0.933rem] text-foreground">Nothing said here yet.</p>
              <p className="text-[0.867rem] text-muted-foreground">
                Your first message to {agentName || 'this agent'} opens the room.
              </p>
            </div>
          )}

          {transcript}

          {failedTurn && <RetryTurn key={`${roomKey}:${failedTurn.key}`} turn={failedTurn} />}

          {/* Processing indicator: visible while generating, persists during streaming */}
          {isGenerating && !stream.html && (
            <ProcessingIndicator
              stage={processingStage}
              lastEventTimestamp={lastEventTimestamp}
              retry={retry}
              isRecovering={Boolean(stream.isRecovering)}
              recoveryReason={stream.recoveryReason}
              agentName={agentName}
              agentHue={agentHue}
            />
          )}

          {isGenerating && stream.html && (
            <StreamingMessage html={stream.html} lastEventTimestamp={lastEventTimestamp} retry={retry} agentName={agentName} agentHue={agentHue} />
          )}

          {/* One place for both, so the line holds still when the first words arrive above it */}
          {isGenerating && activityLog.length > 0 && <LiveToolLine key={roomKey} entries={activityLog} />}
        </div>
        </div>

        {loadingRoom && (
          <div className="pointer-events-none absolute inset-0">
            <LoadingStatus label="Loading messages" fill />
          </div>
        )}

        {/* Scroll-to-bottom button anchored inside the message viewport above QuestionDock and InputBar */}
        {!autoScroll && (
          <ScrollToBottomButton onClick={handleScrollToBottom} unreadCount={unreadCount} />
        )}
      </ChatViewport>

      {/* An agent's question waits above the composer it would otherwise be typed into */}
      {intervention && <InputQueue value={intervention} />}
      {questionDock}

      {/* Input area */}
      <InputBar
        outline={night && roomKey ? (
          <ChatOutline key={roomKey} above={rowsAbove} messages={messages} pins={pins.keys} onJump={showMessage}
            loading={olderHistory.state === 'loading'} onOlder={olderUnsearched ? onReadOlder : undefined} />
        ) : undefined}
        ref={inputBarRef}
        onSend={onSend}
        question={question}
        isGenerating={isGenerating}
        onWakeWordState={onWakeWordState}
        agentName={agentName}
        showCommandPaletteButton={showCommandPaletteButton}
        onOpenCommandPalette={onOpenCommandPalette}
        backEnabled={backEnabled}
      />

    </div>
  );
  return <RunClock start={activeRunStart} visible={backEnabled}>{panel}</RunClock>;
});

// Re-export types for backward compatibility
export type { ChatMsg, ImageAttachment } from './types';
