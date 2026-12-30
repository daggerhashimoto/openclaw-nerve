import {
  forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode,
} from 'react';
import { Button } from '@/components/ui/button';
import { LoadingStatus } from '@/components/ui/LoadingStatus';
import { WordButton } from '@/components/ui/WordButton';
import type { ActivityLogEntry, ChatStreamState, ProcessingStage } from '@/contexts/ChatContext';
import type { BeadLinkTarget } from '@/features/beads';
import type { ChipAgent } from '@/features/markdown/chipReferences';
import type { SessionPlan } from '@/features/progress/SessionPlan';
import { replyIndex, type ReplyMarker } from '@/features/sessions/replyMarkers';
import type { OlderHistoryStatus } from '@/hooks/useChatMessages';
import type { RunRetry } from '@/types';
import { ChatHeader } from './components/ChatHeader';
import type { ChatNeeds } from './box/needs';
import type { FailedTurn } from './components/RetryTurn';
import { RunClock } from './components/RunClock';
import { HandedChat } from './HandedChat';
import type { InputBarHandle } from './InputBar';
import { MessageBox } from './MessageBox';
import { ProcessList } from './ProcessList';
import { SearchBar } from './SearchBar';
import { DividerLine } from './transcript/DividerLine';
import { ComposeLocked, type DescribeParty } from './transcript/env';
import { rowKey } from './transcript/rows';
import { Ruler } from './transcript/Ruler';
import { streamedText, type TranscriptRun, type TranscriptWaits } from './transcript/run';
import { TurnList } from './transcript/Transcript';
import { TranscriptReferences } from './transcript/TranscriptReferences';
import type { Turn } from './transcript/turns';
import { isPinned, useMessagePins } from './transcript/useMessagePins';
import { useReadingPlace } from './transcript/useReadingPlace';
import { useTurns } from './transcript/useTurns';
import { bringIntoLine, lightWords, rangeOfWords } from './transcript/wordsInPlace';
import { useVisibleReply } from './transcript/useVisibleReply';
import type { ChatMsg, ImageAttachment, OutgoingUploadPayload, SendResult } from './types';
import type { Intervention } from './useIntervention';
import { useCronWords } from './useCronWords';
import { useMessageSearch } from './useMessageSearch';
import { useSteadyEnv } from './useSteadyEnv';

export type { DescribeParty } from './transcript/env';

interface ChatPanelProps {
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
  onSearchOpen?: () => void;
  /** Called when search should close */
  onSearchClose?: () => void;
  /** HTML id for skip-to-content link */
  id?: string;
  /** Who answers in this chat. */
  agentName?: string;
  /** The letters of the agent's key, told apart from every other agent's. */
  agentLetters?: string;
  agentId?: string;
  /** Every agent an @ in a message can name. */
  agents?: readonly ChipAgent[];
  /** The open chat's own name when it is not the agent's (a channel peer or room, a cron job). */
  title?: string;
  /** What kind of chat it is: "Main chat", "Ada, cron". */
  kind?: string;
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
  /** Performance mode leaves decoration out, such as the lamp strip. */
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
  /** Reads the chat's plan and tells of it; it draws nothing. */
  renderPlanSource?: (onPlan: (plan: SessionPlan | null) => void) => ReactNode;
  /** What this chat waits for: a command that needs an OK, an open question. */
  waits?: TranscriptWaits;
  /** What stands above the field of the message box: questions, OKs, a failed run, a task to review. */
  needs?: ChatNeeds;
}

export interface ChatPanelHandle {
  focusInput: () => void;
  addWorkspacePath: (path: string, kind: 'file' | 'directory', agentId?: string) => Promise<void>;
}

const NO_OLDER_HISTORY: OlderHistoryStatus = { state: 'idle', error: null, start: false, reloaded: false, hidden: false };
const NO_ROWS: ChatMsg[] = [];
const NO_AGENTS: ChipAgent[] = [];
const NO_LOG: ActivityLogEntry[] = [];
const NO_KEYS: ReadonlySet<string> = new Set();

/** How long the search waits for a match's highlight to render (a lazy body) before it stops watching. */
const SEARCH_MARK_WAIT_MS = 2000;

/** Send keys of the messages the box shows as waiting; the transcript has them once they went in. */
function useWaitingKeys(rows: Intervention['rows'] | undefined): ReadonlySet<string> {
  const list = (rows ?? []).flatMap(({ runId, state }) => (runId && (state === 'queued' || state === 'waiting') ? [runId] : [])).join('\n');
  return useMemo(() => (list ? new Set(list.split('\n')) : NO_KEYS), [list]);
}

/** A chat: its head, the transcript with search and ruler, and the message box. */
export const ChatPanel = forwardRef<ChatPanelHandle, ChatPanelProps>(function ChatPanel({
  messages, replyMarker, onReadReply, onSend, onAbort, intervention, isGenerating, stream,
  processingStage = null, lastEventTimestamp = 0, retry, failedTurn, runStartedAt = null, activityLog = NO_LOG,
  onWakeWordState, onReset, searchOpen, searchTarget, onSearchOpen, onSearchClose, id,
  agentName = 'Agent', agentLetters, agentId, agents = NO_AGENTS, title = agentName, kind, describeParty, onOpenSession,
  loadMore, hasMore = false, olderHistory = NO_OLDER_HISTORY, onRetryOlder, rowsAbove = NO_ROWS, onReadOlder, onShowRowsFrom,
  onShowFullMessage, onDismissReloaded, historyLoaded = false, roomKey, performanceMode = false,
  onToggleFileBrowser, isFileBrowserCollapsed = true, onToggleMobileTopBar, isMobileTopBarHidden = false,
  onOpenWorkspacePath, pathLinkPrefixes, pathLinkAliases, onOpenBeadId,
  showCommandPaletteButton = false, onOpenCommandPalette, backEnabled = true, onCall, renderPlanSource, waits, needs,
}, ref) {
  const inputBarRef = useRef<InputBarHandle>(null);
  const [composeLocked, setComposeLocked] = useState(false);
  const attachInputBar = useCallback((bar: InputBarHandle | null) => {
    inputBarRef.current = bar;
    if (bar) setComposeLocked(!bar.compose);
  }, []);
  useImperativeHandle(ref, () => ({
    focusInput: () => inputBarRef.current?.focus(),
    addWorkspacePath: async (path: string, pathKind: 'file' | 'directory', targetAgentId?: string) => {
      await inputBarRef.current?.addWorkspacePath(path, pathKind, targetAgentId);
    },
  }), []);

  // ─── The run on screen ────────────────────────────────────────────────────
  const [fallbackStart, setFallbackStart] = useState<{ roomKey: string | undefined; at: number } | null>(null);
  // The clock counts from the run's start. When nobody gives it, from when this room began to generate.
  useLayoutEffect(() => {
    if (!isGenerating || runStartedAt !== null) {
      setFallbackStart(null);
      return;
    }
    const at = Date.now();
    setFallbackStart((prev) => (prev !== null && prev.roomKey === roomKey ? prev : { roomKey, at }));
  }, [isGenerating, runStartedAt, roomKey]);
  const activeRunStart = isGenerating
    ? (runStartedAt ?? (fallbackStart !== null && fallbackStart.roomKey === roomKey ? fallbackStart.at : null))
    : null;
  const text = isGenerating ? streamedText(stream) : '';
  const run = useMemo<TranscriptRun | null>(() => (isGenerating ? {
    startedAt: activeRunStart, stage: processingStage, stream, text, activityLog, lastEventAt: lastEventTimestamp, retry,
  } : null), [isGenerating, activeRunStart, processingStage, stream, text, activityLog, lastEventTimestamp, retry]);
  const [plan, setPlan] = useState<SessionPlan | null>(null);

  // ─── Turns ────────────────────────────────────────────────────────────────
  const steered = intervention?.steered ?? NO_KEYS;
  const waiting = useWaitingKeys(intervention?.rows);
  const turns = useTurns(messages, { steered, waiting });
  const turnsAbove = useTurns(rowsAbove, { steered });
  const searchRows = useMemo(() => (rowsAbove.length > 0 ? [...rowsAbove, ...messages] : messages), [rowsAbove, messages]);
  const pins = useMessagePins(roomKey, searchRows);
  const cronWords = useCronWords(turns.some((turn) => turn.head === 'cron'));
  const env = useSteadyEnv({
    agentName, agentLetters, agentId, sessionKey: roomKey, onOpenWorkspacePath, pathLinkPrefixes, pathLinkAliases, onOpenBeadId,
    describeParty, onOpenSession, onShowMore: onShowFullMessage, cronWords, HandedWork: HandedChat,
    onCompose: (action) => inputBarRef.current?.compose?.(action, roomKey),
  }, messages);

  const place = useReadingPlace({ roomKey, messages, text, olderHistory, hasMore, loadMore, onDismissReloaded });
  const { scrollRef, contentRef, goTo } = place;

  // ─── Unread reply ─────────────────────────────────────────────────────────
  const unseen = messages[replyIndex(messages, replyMarker)];
  useVisibleReply(scrollRef, roomKey, replyMarker, unseen, backEnabled && Boolean(unseen), onReadReply);

  // ─── Search ───────────────────────────────────────────────────────────────
  // The rows on screen and the rows held above them. A match above the window widens it down to
  // the match; the reveal and scroll below then find it on screen.
  const search = useMessageSearch(searchRows, rowsAbove.length);
  const { settledQuery, setQuery } = search;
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
  const changeQuery = useCallback((q: string) => {
    setQuery(q);
    setOlderQuery(null);
  }, [setQuery]);

  // The current match opens what holds it for as long as the search stands there (`useDisclosure`).
  // Moving on folds it back, and what the operator opened or folded by hand stays as they left it.
  const match = heldMatchIndex !== undefined && matchAbove === null ? searchRows[heldMatchIndex] : undefined;
  const paletteRequest = searchOpen && searchTarget?.room === roomKey ? searchTarget?.nonce : undefined;
  const matchKey = match ? rowKey(match) : null;
  const visit = matchKey !== null && settledQuery ? JSON.stringify([settledQuery, search.currentMatchIndex, matchKey, paletteRequest]) : null;
  const marks = useMemo(() => ({ query: settledQuery, at: match ?? null, visit }), [settledQuery, match, visit]);
  const matchTurn = useMemo(() => (match ? turns.find((turn) => turn.rows.includes(match))?.key : undefined), [match, turns]);

  // We intentionally only react to searchOpen changes to avoid infinite loops
  useEffect(() => {
    if (searchOpen && !search.isActive) search.open();
    else if (!searchOpen && search.isActive) search.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only sync on external searchOpen changes
  }, [searchOpen]);
  const lastJump = useRef(0);
  useEffect(() => {
    if (!searchOpen || !searchTarget || searchTarget.room !== roomKey || lastJump.current === searchTarget.nonce) return;
    lastJump.current = searchTarget.nonce;
    setQuery(searchTarget.query, searchTarget.message);
  }, [roomKey, searchOpen, searchTarget, setQuery]);
  const closeSearch = useCallback(() => {
    search.close();
    setOlderQuery(null);
    onSearchClose?.();
  }, [search, onSearchClose]);

  // Scroll to the current match when it changes (what holds it is open by now), then to the marked text
  // itself, once: it can sit in a result that scrolls on its own, and a body drawn by the lazy renderer
  // shows only its words until the chunk loads. Watch the turn until the mark appears, for a while.
  useEffect(() => {
    if (visit === null || matchKey === null) return;
    const content = contentRef.current;
    const row = content?.querySelector(`[data-row-key="${CSS.escape(matchKey)}"]`)
      ?? content?.querySelector(`[data-turn="${CSS.escape(matchTurn ?? '')}"]`);
    const turn = row?.closest('[data-turn]') ?? row;
    if (!row || !turn) return;
    goTo(row);
    const marksOf = () => {
      const own = [...turn.querySelectorAll('mark.search-highlight')];
      // From the matching row on: another row of the turn can hold the words too
      return own.find((mark) => row === turn || row.contains(mark) || Boolean(row.compareDocumentPosition(mark) & Node.DOCUMENT_POSITION_FOLLOWING)) ?? own[0];
    };
    const scrollToMark = () => {
      const mark = marksOf();
      if (!mark) return;
      stop();
      // The one the search stands at, among all that are marked
      mark.setAttribute('data-current', '');
      goTo(mark);
    };
    // Code and diffs carry no marks. Their words are lit in place, until a mark comes after all
    let unlight = () => {};
    const lightInPlace = () => {
      if (marksOf()) return;
      const range = rangeOfWords(row, settledQuery) ?? rangeOfWords(turn, settledQuery);
      if (!range?.startContainer.parentElement) return;
      unlight();
      unlight = lightWords(range);
      goTo(range.startContainer.parentElement);
      bringIntoLine(range);
    };
    const look = () => {
      scrollToMark();
      lightInPlace();
    };
    const observer = new MutationObserver(look);
    const stop = () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(giveUp);
    };
    observer.observe(turn, { childList: true, subtree: true });
    const frame = requestAnimationFrame(look);
    const giveUp = setTimeout(stop, SEARCH_MARK_WAIT_MS);
    return () => {
      stop();
      unlight();
      turn.querySelectorAll('mark[data-current]').forEach((mark) => mark.removeAttribute('data-current'));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a visit happens once, however often the rows change meanwhile. A turn that a page had cut in two is drawn anew with its prompt, and is gone to again.
  }, [visit, matchTurn, goTo, contentRef]);

  // ─── Going to a turn from the ruler ───────────────────────────────────────
  const [jump, setJump] = useState<{ room: string | undefined; key: string } | null>(null);
  const goToTurn = useCallback((turn: Turn) => {
    const first = turn.rows[0];
    const above = first ? rowsAbove.indexOf(first) : -1;
    if (above >= 0) onShowRowsFrom?.(above);
    setJump({ room: roomKey, key: turn.key });
  }, [rowsAbove, onShowRowsFrom, roomKey]);
  useLayoutEffect(() => {
    if (!jump) return;
    const node = jump.room === roomKey ? contentRef.current?.querySelector<HTMLElement>(`[data-turn="${CSS.escape(jump.key)}"]`) : null;
    // A turn from above the window is there with the next render
    if (!node && jump.room === roomKey && turnsAbove.some((turn) => turn.key === jump.key)) return;
    setJump(null);
    if (node) goTo(node, 'start');
  }, [jump, turns, turnsAbove, roomKey, goTo, contentRef]);
  const rulerTurns = useMemo(() => {
    const shown = new Set(turns.map((turn) => turn.key));
    return turnsAbove.length > 0 ? [...turnsAbove.filter((turn) => !shown.has(turn.key)), ...turns] : turns;
  }, [turns, turnsAbove]);
  const pinnedTurns = useMemo(() => new Set(rulerTurns.filter((turn) => isPinned(turn, pins.keys)).map((turn) => turn.key)), [rulerTurns, pins.keys]);

  const canReadOlder = Boolean(olderUnsearched && onReadOlder);
  const loadingOlder = olderHistory.state === 'loading';
  /** What was asked here, for the ruler and for the list behind Prompts. */
  const prompts = useMemo(() => ({
    turns: rulerTurns, pinned: pinnedTurns, onGo: goToTurn, onOlder: canReadOlder ? () => { onReadOlder?.(); } : undefined, loadingOlder,
  }), [rulerTurns, pinnedTurns, goToTurn, canReadOlder, onReadOlder, loadingOlder]);

  // The first message says itself that the chat begins there. Whoever came up to it page by page is told.
  const [pagedRoom, setPagedRoom] = useState<string | undefined | null>(null);
  if (hasMore && pagedRoom !== roomKey) setPagedRoom(roomKey);
  const loadingRoom = !historyLoaded && messages.length === 0 && !isGenerating && olderHistory.state !== 'error';
  const empty = historyLoaded && !hasMore && olderHistory.state === 'idle' && messages.length === 0 && !isGenerating;

  const panel = (
    <div id={id} className="chat">
      {renderPlanSource?.(setPlan)}
      <ChatHeader
        title={title}
        kind={kind}
        agentName={agentName}
        onSearch={onSearchOpen}
        searching={search.isActive}
        onCall={onCall}
        onReset={onReset}
        processes={intervention?.processes && <ProcessList target={intervention.processes} moment={`${isGenerating} ${activityLog.length}`} />}
        onToggleFileBrowser={onToggleFileBrowser}
        isFileBrowserCollapsed={isFileBrowserCollapsed}
        onToggleMobileTopBar={onToggleMobileTopBar}
        isMobileTopBarHidden={isMobileTopBarHidden}
      />

      {search.isActive && (
        <SearchBar
          query={search.query}
          onQueryChange={changeQuery}
          matchCount={search.matchCount}
          currentMatchIndex={search.currentMatchIndex}
          onNext={search.nextMatch}
          onPrev={search.prevMatch}
          onClose={closeSearch}
          olderUnsearched={olderUnsearched}
          searchingOlder={searchingOlder}
          onSearchOlder={onReadOlder ? searchOlder : undefined}
        />
      )}

      <div className="chat-view">
        {/* The transcript scrolls by itself, so the keyboard has to reach it */}
        <div
          ref={scrollRef}
          onScroll={place.onScroll}
          onClickCapture={(event) => {
            // Something opens where it was pressed: from now on the view stays with it
            if (event.target instanceof Element && event.target.closest('[aria-expanded]')) place.stay();
          }}
          role="log"
          aria-label={`Chat: ${title}`}
          aria-busy={loadingRoom}
          tabIndex={0}
          data-reading={place.reading ? '' : undefined}
          className="chat-scroll"
        >
          <div ref={contentRef} className="chat-log">
            {olderHistory.state === 'error' && (
              <DividerLine day alert title={olderHistory.error ?? undefined}>
                Could not load older messages.{onRetryOlder && <> <WordButton onClick={onRetryOlder}>Retry</WordButton></>}
              </DividerLine>
            )}
            {(olderHistory.state !== 'error' || olderHistory.hidden) && hasMore && (
              <DividerLine day ref={place.sentinelRef} label={olderHistory.state === 'loading' ? 'Loading older messages' : 'Older messages'} />
            )}
            {!hasMore && olderHistory.state === 'idle' && olderHistory.start && pagedRoom === roomKey && messages.length > 0 && <DividerLine day label="Start of conversation" />}
            {olderHistory.reloaded && (
              <div ref={place.reloadedDividerRef} data-reloaded-divider><DividerLine day label="Reloaded from the latest messages" /></div>
            )}
            {empty && (
              <div className="chat-empty">
                <p className="type-text">Nothing said here yet.</p>
                <p className="type-small">Your first message to {agentName || 'this agent'} opens the room.</p>
              </div>
            )}
            <ComposeLocked.Provider value={composeLocked}>
              <TranscriptReferences agents={agents} agentId={agentId}>
                <TurnList
                  key={roomKey}
                  turns={turns}
                  env={env}
                  run={run}
                  plan={plan}
                  waits={waits}
                  search={marks}
                  newFrom={unseen}
                  failedTurn={failedTurn}
                  pins={pins.keys}
                  onPin={pins.toggle}
                />
              </TranscriptReferences>
            </ComposeLocked.Provider>
          </div>
        </div>

        {loadingRoom && <div className="pointer-events-none absolute inset-0"><LoadingStatus label="Loading messages" fill /></div>}

        <Ruler
          key={roomKey}
          {...prompts}
          scroller={scrollRef}
        />

        {place.away && (
          <Button size="small" className="chat-latest" onClick={place.toEnd}>
            {place.unread > 0 ? `Latest message, ${place.unread} new` : 'Latest message'}
          </Button>
        )}
      </div>

      <MessageBox
        ref={attachInputBar}
        agentName={agentName}
        agentLetters={agentLetters}
        agentId={agentId}
        onSend={onSend}
        onAbort={onAbort}
        isGenerating={isGenerating}
        intervention={intervention}
        needs={needs}
        prompts={prompts}
        onWakeWordState={onWakeWordState}
        showCommandPaletteButton={showCommandPaletteButton}
        onOpenCommandPalette={onOpenCommandPalette}
        backEnabled={backEnabled}
        performanceMode={performanceMode}
      />
    </div>
  );
  return <RunClock start={activeRunStart} visible={backEnabled}>{panel}</RunClock>;
});

// Re-export types for backward compatibility
export type { ChatMsg, ImageAttachment } from './types';
