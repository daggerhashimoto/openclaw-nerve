/**
 * Where the reader is in a chat, and keeping them there.
 *
 * A chat opens at its end and follows it as long as the reader stays within 40 of it. Once they scroll up,
 * what they read stands still: whatever loads, grows or folds above it is made up for before it is painted.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { DEFAULT_VISIBLE_COUNT, type OlderHistoryStatus } from '@/hooks/useChatMessages';
import { anchorOf, anchorShift, firstVisibleIndex, type AnchorRow, type ScrollAnchor } from '../scrollAnchor';
import type { ChatMsg } from '../types';

/** Within this distance of the end the chat follows it. */
const NEAR_END = 40;
/** Further than this from the end, the way back is offered. */
const FAR_FROM_END = 160;
const ROOMS_REMEMBERED = 12;
/** Older messages are asked for this far before the reader reaches the top. */
const READ_AHEAD = 200;
const LOOK_AGAIN_MS = 250;

/** A room left reading older rows: the row being read, and the last row it showed (what arrived after is news). */
interface LeftRoom {
  anchor: ScrollAnchor;
  lastKey: string | null;
}

/** Whether the list has no layout box: another view hides the mounted panel, so nothing in it can be measured. */
function hasNoLayout(el: HTMLElement): boolean {
  return !el.isConnected || (el.clientHeight === 0 && el.getBoundingClientRect().height === 0);
}

/** The work of the run on screen, and work that folds into its line now that its run is over. */
const LIVE_WORK = '.turn-work[data-live]';
const FOLDING_WORK = '.work-steps[data-folding]';

interface ReadingAnchor extends ScrollAnchor {
  /** The answer under the work that is under way or folds, where it is in view: what is read once that work is gone. */
  answer?: AnchorRow;
  /** The work the first row in view belongs to, for when its rows go away. */
  work?: AnchorRow;
}

const keyOf = (msg: ChatMsg | undefined): string => msg?.msgId || msg?.tempId || '';

/** The blocks of an answer, which can be longer than the window: a paragraph is held, not the whole of it. */
function blocksOf(row: HTMLElement): HTMLElement[] {
  if (!row.classList.contains('turn-body')) return [];
  return ([...row.children] as HTMLElement[]).flatMap((child) => (child.classList.contains('markdown-content') ? [...child.children] as HTMLElement[] : [child]));
}

/** The rows on the page from top to bottom, and the groups and turns they are in. */
interface Rows {
  all: readonly HTMLElement[];
  groups: readonly { node: HTMLElement; turns: readonly HTMLElement[] }[];
  /** The place in `all` of the first row of each turn. */
  startOf: ReadonlyMap<HTMLElement, number>;
}

const NO_ROWS: Rows = { all: [], groups: [], startOf: new Map() };

function readRows(content: HTMLElement): Rows {
  const all = [...content.querySelectorAll<HTMLElement>('[data-row-key]')];
  const startOf = new Map<HTMLElement, number>();
  all.forEach((row, i) => {
    const turn = row.closest<HTMLElement>('[data-turn]');
    if (turn && !startOf.has(turn)) startOf.set(turn, i);
  });
  const groups = [...content.querySelectorAll<HTMLElement>('.turn-group')]
    .map((node) => ({ node, turns: ([...node.children] as HTMLElement[]).filter((child) => startOf.has(child)) }))
    .filter(({ turns }) => turns.length > 0);
  return { all, groups, startOf };
}

/**
 * The place of the first row that ends below `edge`, looked for from the groups down to the turns and then to
 * the rows. What rests out of view has a size, but to measure inside it the browser would have to lay it out,
 * and with every step of a scroll again.
 */
function firstRowBelow({ all, groups, startOf }: Rows, edge: number): number {
  const bottomOf = (node: HTMLElement) => node.getBoundingClientRect().bottom;
  const { turns = [] } = groups[firstVisibleIndex(groups.length, (i) => bottomOf(groups[i].node), edge)] ?? {};
  const turn = turns[firstVisibleIndex(turns.length, (i) => bottomOf(turns[i]), edge)];
  // From there on it is one of the next few: the turn's own, or the first of the turn after it
  for (let i = turn ? startOf.get(turn) ?? all.length : all.length; i < all.length; i += 1) if (bottomOf(all[i]) > edge) return i;
  return -1;
}

interface Options {
  roomKey: string | undefined;
  messages: readonly ChatMsg[];
  /** Changes whenever text arrives. */
  text: string;
  olderHistory: OlderHistoryStatus;
  hasMore: boolean;
  loadMore?: () => boolean;
  onDismissReloaded?: () => void;
}

export function useReadingPlace({ roomKey, messages, text, olderHistory, hasMore, loadMore, onDismissReloaded }: Options) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const reloadedDividerRef = useRef<HTMLDivElement>(null);
  const [autoScroll, setAutoScroll] = useState(true);
  const [far, setFar] = useState(false);
  const [unread, setUnread] = useState(0);
  // The resize observer reads these between renders, so they are written where the panel
  // learns or sets them, not after the next render: whether the chat follows the
  // conversation, and the scroll position the panel last saw or set.
  const followingRef = useRef(true);
  const lastScrollTop = useRef(0);
  const prevMessageCount = useRef(0);
  const prevNewestKey = useRef('');
  // The room on screen, as of the last commit
  const roomRef = useRef(roomKey);
  // The way back to older messages as the observer callback should see it
  const latest = useRef({ loadMore, hasMore, state: olderHistory.state, hidden: olderHistory.hidden, reloaded: olderHistory.reloaded, onDismissReloaded });
  useEffect(() => {
    latest.current = { loadMore, hasMore, state: olderHistory.state, hidden: olderHistory.hidden, reloaded: olderHistory.reloaded, onDismissReloaded };
  }, [loadMore, hasMore, olderHistory.state, olderHistory.hidden, olderHistory.reloaded, onDismissReloaded]);
  // The first row in view and where it stands, so rows that come in above it never move what is read
  const anchorRef = useRef<ReadingAnchor | null>(null);
  const rowsRef = useRef<Rows>(NO_ROWS);
  // Where each room was left, when it was left reading above its end; and where the room just opened was
  const anchorsByRoomRef = useRef(new Map<string, LeftRoom>());
  const leftAnchorRef = useRef<LeftRoom | null>(null);
  // What the room on screen shows, as of the last commit: what is remembered of it when it is left
  const shownRef = useRef<{ count: number; lastKey: string | null }>({ count: 0, lastKey: null });
  const messagesRef = useRef(messages);
  useLayoutEffect(() => { messagesRef.current = messages; });

  /** The rows on the page, from top to bottom. */
  const readRowNodes = useCallback(() => {
    rowsRef.current = contentRef.current ? readRows(contentRef.current) : NO_ROWS;
  }, []);

  const measureEnd = useCallback(() => {
    const el = scrollRef.current;
    if (el && !hasNoLayout(el)) setFar(el.scrollHeight - el.scrollTop - el.clientHeight > FAR_FROM_END);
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
    const nodes = rowsRef.current.all;
    const edge = el.getBoundingClientRect().top;
    const topOf = (node: HTMLElement) => node.getBoundingClientRect().top - edge;
    const bottomOf = (list: HTMLElement[]) => (i: number) => list[i].getBoundingClientRect().bottom;
    const first = firstRowBelow(rowsRef.current, edge);
    if (first < 0) {
      anchorRef.current = null;
      return;
    }
    const rows = nodes.slice(first, first + 3).map((node) => ({ key: node.dataset.rowKey ?? '', top: topOf(node) }));
    const blocks = rows[0].top < 0 ? blocksOf(nodes[first]) : [];
    const block = firstVisibleIndex(blocks.length, bottomOf(blocks), edge);
    const anchor: ReadingAnchor | null = anchorOf(block < 0 ? rows : [{ key: `${rows[0].key}\n${block}`, top: topOf(blocks[block]) }, ...rows]);
    const work = nodes[first].closest<HTMLElement>('.turn-work');
    if (anchor && work) anchor.work = { key: work.dataset.work ?? '', top: Math.max(0, topOf(work)) };
    const live = contentRef.current?.querySelector<HTMLElement>(LIVE_WORK)
      // Folding can take more than one frame
      ?? contentRef.current?.querySelector(FOLDING_WORK)?.closest<HTMLElement>('.turn-work');
    if (anchor && live && live.getBoundingClientRect().bottom > edge) {
      const after = nodes.slice(first).find((node) => live.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING && !live.contains(node));
      const top = after ? topOf(after) : el.clientHeight;
      if (after && top < el.clientHeight) anchor.answer = { key: after.dataset.rowKey ?? '', top };
    }
    anchorRef.current = anchor;
  }, []);

  /**
   * Scroll until the remembered row stands where it did. The place stays remembered as it was: measured
   * again after every step of something that moves, the rests of rounding would add up.
   */
  const restoreAnchor = useCallback(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    const anchor = anchorRef.current;
    if (!el || !content || !anchor || followingRef.current || hasNoLayout(el)) return;
    const nodes = rowsRef.current.all;
    const edge = el.getBoundingClientRect().top;
    const topOf = (node: HTMLElement | null | undefined) => (node?.isConnected ? node.getBoundingClientRect().top - edge : null);
    const topOfRow = (key: string) => {
      const [rowKey, block] = key.split('\n');
      const row = nodes.find((node) => node.dataset.rowKey === rowKey)
        // The words that were arriving are the last answer now
        ?? (rowKey === 'arriving' ? nodes.filter((node) => node.classList.contains('turn-body')).at(-1) : undefined);
      // A step that folds away stands nowhere any more
      if (row?.closest(FOLDING_WORK)) return null;
      return topOf(row && block !== undefined ? blocksOf(row)[Number(block)] : row);
    };
    const folds = anchor.answer && content.querySelector(FOLDING_WORK);
    const held = [...(folds && anchor.answer ? [anchor.answer] : []), ...anchor.rows, ...(anchor.answer ? [anchor.answer] : [])];
    const row = held.find(({ key }) => topOfRow(key) !== null);
    const shift = row ? anchorShift({ rows: [row] }, topOfRow)
      : anchor.work ? anchorShift({ rows: [anchor.work] }, (key) => topOf(content.querySelector<HTMLElement>(`[data-work="${CSS.escape(key)}"]`))) : 0;
    if (Math.abs(shift) >= 0.5) {
      el.scrollTop += shift;
      lastScrollTop.current = el.scrollTop;
    }
    // Another row stands in for the one that was held: from now on the place is measured anew
    if (row !== anchor.rows[0]) captureAnchor();
  }, [captureAnchor]);

  const follow = useCallback((on: boolean) => {
    followingRef.current = on;
    setAutoScroll(on);
  }, []);

  const jumpToEnd = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    lastScrollTop.current = el.scrollTop;
    setFar(false);
  }, []);

  /**
   * A room opened again after it was left reading above its end: once the rows it shows are the
   * ones it was left on, the view goes back to the row that was being read. When the room's first
   * rows do not hold that row (`final`), it is not there any more and the room opens at its end.
   */
  const takeLeftAnchor = useCallback((final: boolean) => {
    const left = leftAnchorRef.current;
    const nodes = rowsRef.current.all;
    if (!left || nodes.length === 0) return;
    if (left.anchor.rows.some((row) => nodes.some((node) => node.dataset.rowKey === row.key.split('\n')[0]))) {
      leftAnchorRef.current = null;
      follow(false);
      anchorRef.current = left.anchor;
      // What arrived while the room was away is below the row being read: the way down says how much
      const rowsNow = messagesRef.current;
      const last = left.lastKey === null ? -1 : rowsNow.findIndex((row) => keyOf(row) === left.lastKey);
      setUnread(last >= 0 ? rowsNow.length - last - 1 : 0);
      prevMessageCount.current = rowsNow.length;
      prevNewestKey.current = keyOf(rowsNow[rowsNow.length - 1]);
    } else if (final) {
      leftAnchorRef.current = null;
    }
  }, [follow]);

  // Whatever was drawn, a word that arrived or a run that ended: the place is held before anybody can see it move
  useLayoutEffect(() => {
    const held = anchorRef.current?.rows[0]?.key.split('\n')[0];
    if (followingRef.current || roomRef.current !== roomKey || held === undefined) return;
    // Every word that arrives comes by here. The rows are only read again when what is held is not where it was
    const node = rowsRef.current.all.find((row) => row.dataset.rowKey === held);
    if (!node?.isConnected || node.closest(FOLDING_WORK) || contentRef.current?.querySelector(FOLDING_WORK)) readRowNodes();
    restoreAnchor();
  });

  // The rows changed above or below the view: read them again and hold the row in view where it was
  useLayoutEffect(() => {
    // A room just opened: the room effect below places the view
    if (roomRef.current !== roomKey) return;
    shownRef.current = { count: messages.length, lastKey: keyOf(messages[messages.length - 1]) || null };
    readRowNodes();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the view is placed before this frame is painted, and the state says so to the next render
    takeLeftAnchor(true);
    restoreAnchor();
    if (!anchorRef.current) captureAnchor();
    measureEnd();
  }, [messages, olderHistory.state, hasMore, roomKey, readRowNodes, takeLeftAnchor, restoreAnchor, captureAnchor, measureEnd]);

  /** Ask for older messages: the top of the list is near. */
  const askForOlder = useCallback(() => {
    const way = latest.current;
    if (!way.loadMore || !way.hasMore) return;
    // After a failure the Retry button asks for the page; rows read before it are still there to show
    if (way.state === 'error' && !way.hidden) return;
    captureAnchor();
    way.loadMore();
  }, [captureAnchor]);

  // Infinite scroll: load older messages when the sentinel enters the view. It is observed again
  // whenever the top of the list changes, so a sentinel still in view after rows came in asks for more.
  const topKey = `${messages[0]?.msgId ?? ''}:${messages.length}:${olderHistory.state}:${olderHistory.hidden}`;
  useEffect(() => {
    if (!latest.current.loadMore || !latest.current.hasMore) return;
    const sentinel = sentinelRef.current;
    const container = scrollRef.current;
    if (!sentinel || !container) return;

    let active = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (active && entries[0].isIntersecting) askForOlder();
      },
      // Fill a short room while following the latest reply. Only fetch beyond
      // the viewport once the reader has started scrolling back.
      { root: container, rootMargin: autoScroll ? '0px' : `${READ_AHEAD}px 0px 0px 0px`, threshold: 0 },
    );

    observer.observe(sentinel);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [autoScroll, loadMore, hasMore, topKey, askForOlder]);

  // Rows that land move the view in the same frame, and the observer can then miss that the reader is at
  // the top again. So once the list has been still for a moment, it is looked at without the observer.
  const [topReached, setTopReached] = useState(0);
  useEffect(() => {
    const timer = setTimeout(() => {
      const el = scrollRef.current;
      if (el && !followingRef.current && !hasNoLayout(el) && el.scrollTop < READ_AHEAD && latest.current.state !== 'loading') askForOlder();
    }, LOOK_AGAIN_MS);
    return () => clearTimeout(timer);
  }, [topKey, topReached, askForOlder]);

  // Pages the reader had loaded were dropped: the divider that says so is brought into view, unless the
  // chat follows the conversation (the reader is at the end, and has nothing above to miss)
  useEffect(() => {
    if (!olderHistory.reloaded) return;
    if (followingRef.current) {
      latest.current.onDismissReloaded?.();
      return;
    }
    reloadedDividerRef.current?.scrollIntoView({ block: 'start' });
    // That scroll is the panel's own: it is not the reader moving up
    if (scrollRef.current) lastScrollTop.current = scrollRef.current.scrollTop;
  }, [olderHistory.reloaded]);

  useEffect(() => {
    if (!autoScroll) return;
    const frame = requestAnimationFrame(() => {
      if (followingRef.current) jumpToEnd();
    });
    return () => cancelAnimationFrame(frame);
  }, [messages, text, autoScroll, jumpToEnd]);
  // The same before the frame paints, so rows that replace the room's (a room
  // opening, history arriving) never show from the top for a frame first.
  useLayoutEffect(() => {
    // (the ref knows at once what the state will say a render later: a room opened where it was left is not at its end)
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the view is placed before this frame is painted, and the state says so to the next render
    if (autoScroll && followingRef.current) jumpToEnd();
  }, [messages, autoScroll, jumpToEnd]);

  // The operator sends a message from this tab: it answers what is on screen, so the view goes to the end
  // with it, wherever they were reading, as the way back does. Their own message is not unread.
  useLayoutEffect(() => {
    const newest = messages[messages.length - 1];
    if (newest?.role !== 'user' || !newest.tempId || keyOf(newest) === prevNewestKey.current) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the view is placed before this frame is painted, and the state says so to the next render
    follow(true);
    setUnread(0);
    anchorRef.current = null;
    // The unread count below then finds nothing new
    prevMessageCount.current = messages.length;
    prevNewestKey.current = keyOf(newest);
    jumpToEnd();
  }, [messages, follow, jumpToEnd]);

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
        while (anchors.size > ROOMS_REMEMBERED) anchors.delete(anchors.keys().next().value as string);
      }
    }
    leftAnchorRef.current = roomKey !== undefined ? anchors.get(roomKey) ?? null : null;
    roomRef.current = roomKey;
    anchorRef.current = null;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the view is placed before this frame is painted, and the state says so to the next render
    follow(true);
    setUnread(0);
    if (!scrollRef.current) return;
    jumpToEnd();
    // The rows of the room may be here already (when they are the old room's, nothing matches yet)
    readRowNodes();
    takeLeftAnchor(false);
    restoreAnchor();
    captureAnchor();
    measureEnd();
  }, [roomKey, follow, jumpToEnd, readRowNodes, takeLeftAnchor, restoreAnchor, captureAnchor, measureEnd]);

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
        // Something above the view grew or shrank (an image loaded, a row opened): the row being read stays.
        // Steps open and fold without a message changing, so the rows are read again.
        readRowNodes();
        restoreAnchor();
        if (!anchorRef.current) captureAnchor();
        measureEnd();
        return;
      }
      jumpToEnd();
    });
    observer.observe(content);
    observer.observe(el);
    return () => observer.disconnect();
  }, [readRowNodes, restoreAnchor, captureAnchor, measureEnd, jumpToEnd]);

  // Track unread messages when scrolled up: the rows that came in after the newest one that was there.
  // Older rows read above do not count, whatever their number.
  useEffect(() => {
    if (!autoScroll) {
      const before = prevNewestKey.current;
      const at = before ? messages.findIndex((row) => keyOf(row) === before) : -1;
      // When that row is gone (a live reply history has since recorded) the count is what the rows grew by
      const added = at >= 0 ? messages.length - at - 1 : Math.max(0, messages.length - prevMessageCount.current);
      // eslint-disable-next-line react-hooks/set-state-in-effect -- counts what the last commit brought
      if (added > 0) setUnread((count) => count + added);
    }
    prevMessageCount.current = messages.length;
    prevNewestKey.current = keyOf(messages[messages.length - 1]);
  }, [messages, autoScroll]);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const isAtEnd = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_END;
    // Only a move up leaves the end. Content growing under the view moves the end
    // away without moving the view, and must not read as the reader scrolling up.
    const movedUp = el.scrollTop < lastScrollTop.current;
    // The panel moved the view itself, to hold what is read. What it holds stays what it was
    const own = !followingRef.current && el.scrollTop === lastScrollTop.current;
    lastScrollTop.current = el.scrollTop;
    if (own) {
      measureEnd();
      return;
    }
    const { reloaded, onDismissReloaded: dismiss } = latest.current;
    if (isAtEnd) {
      follow(true);
      setUnread(0);
      if (reloaded) dismiss?.();
    } else if (movedUp) follow(false);
    // The reader scrolled up past the divider that says pages were dropped: it was seen
    if (movedUp && reloaded) {
      const divider = reloadedDividerRef.current;
      if (divider && divider.getBoundingClientRect().top > el.getBoundingClientRect().top) dismiss?.();
    }
    measureEnd();
    captureAnchor();
    if (movedUp && el.scrollTop < READ_AHEAD && latest.current.hasMore) setTopReached((times) => times + 1);
  }, [follow, measureEnd, captureAnchor]);

  const toEnd = useCallback(() => {
    follow(true);
    setUnread(0);
    jumpToEnd();
  }, [follow, jumpToEnd]);

  /** Stop following, and hold what is in view: something is about to open. */
  const stay = useCallback(() => {
    follow(false);
    readRowNodes();
    captureAnchor();
    measureEnd();
  }, [follow, readRowNodes, captureAnchor, measureEnd]);

  /** Bring something into the middle of the view, or its start to the top, and hold it there. */
  const goTo = useCallback((target: Element, block: 'center' | 'start' = 'center') => {
    follow(false);
    target.scrollIntoView({ block, behavior: 'instant' });
    if (scrollRef.current) lastScrollTop.current = scrollRef.current.scrollTop;
    readRowNodes();
    captureAnchor();
    measureEnd();
  }, [follow, readRowNodes, captureAnchor, measureEnd]);

  return {
    scrollRef, contentRef, sentinelRef, reloadedDividerRef, onScroll, toEnd, stay, goTo,
    /** The end is far, or something new came in below. */
    away: !autoScroll && (far || unread > 0),
    /** The reader is further up. What moves by itself then has to be done at once, or the text they read would move with it. */
    reading: !autoScroll,
    unread,
  };
}
