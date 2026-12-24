/**
 * The way back to older messages at the top of the transcript, and the reading position
 * while rows come in above it.
 *
 * jsdom has no layout, so the rows are given heights by a model the test controls: a
 * row's top is the sum of the heights before it less the scroll position, as a browser
 * would report it. The resize observer and the sentinel's intersection are simulated.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { forwardRef } from 'react';
import type { ReactElement } from 'react';
import type { ChatMsg } from './types';
import type { OlderHistoryStatus } from '@/hooks/useChatMessages';
import { ChatPanel } from './ChatPanel';

vi.mock('./InputBar', () => ({
  InputBar: forwardRef(function InputBarStub() {
    return <div data-testid="input-bar" />;
  }),
}));
vi.mock('./components/useModelEffort', () => ({
  useModelEffort: () => ({
    modelOptions: [],
    effortOptions: [],
    selectedModel: '',
    selectedEffort: '',
    selectedEffortLabel: '',
    handleModelChange: vi.fn(),
    handleEffortChange: vi.fn(),
    controlsDisabled: true,
    uiError: null,
  }),
}));

const resizeObservers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];
class FakeResizeObserver {
  private entry: { callback: ResizeObserverCallback; targets: Set<Element> };
  constructor(callback: ResizeObserverCallback) {
    this.entry = { callback, targets: new Set() };
    resizeObservers.push(this.entry);
  }
  observe(target: Element) { this.entry.targets.add(target); }
  unobserve(target: Element) { this.entry.targets.delete(target); }
  disconnect() { this.entry.targets.clear(); }
}
const runResizeObservers = () => act(() => {
  for (const { callback, targets } of resizeObservers) if (targets.size > 0) callback([], {} as ResizeObserver);
});

const intersections: Array<{ callback: IntersectionObserverCallback; targets: Set<Element>; margin: number }> = [];
class FakeIntersectionObserver {
  private entry: typeof intersections[number];
  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.entry = { callback, targets: new Set(), margin: parseFloat(options?.rootMargin ?? '0') };
    intersections.push(this.entry);
  }
  observe(target: Element) { this.entry.targets.add(target); }
  unobserve(target: Element) { this.entry.targets.delete(target); }
  disconnect() { this.entry.targets.clear(); }
}
/** The sentinel comes into view: tell the observers watching it. */
const showSentinel = (above = 0) => act(() => {
  for (const { callback, targets, margin } of intersections) {
    if (targets.size > 0) callback([{ isIntersecting: above <= margin } as IntersectionObserverEntry], {} as IntersectionObserver);
  }
});

/** What a row weighs, by key; a row not named here is `ROW` tall. */
const ROW = 100;
const heights = new Map<string, number>();
const VIEWPORT = 500;
let scrollTop = 0;
let rowKeys: string[] = [];
/** Where the divider that says pages were dropped stands in the view */
let dividerTop = 0;
/** The panel is mounted but hidden (another view is on): it has no layout box */
let hiddenPanel = false;

const heightOf = (key: string) => heights.get(key) ?? ROW;
const offsetOf = (key: string) => rowKeys.slice(0, rowKeys.indexOf(key)).reduce((sum, k) => sum + heightOf(k), 0);
const contentHeight = () => rowKeys.reduce((sum, key) => sum + heightOf(key), 0);

beforeEach(() => {
  heights.clear();
  scrollTop = 0;
  dividerTop = 0;
  hiddenPanel = false;
  resizeObservers.length = 0;
  intersections.length = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 0; });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (hiddenPanel) return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
    if ((this as HTMLElement).dataset?.reloadedDivider !== undefined) {
      return { top: dividerTop, bottom: dividerTop + 28, left: 0, right: 0, width: 0, height: 28, x: 0, y: dividerTop, toJSON: () => ({}) };
    }
    const key = (this as HTMLElement).dataset?.rowKey;
    if (key !== undefined && rowKeys.includes(key)) {
      const top = offsetOf(key) - scrollTop;
      return { top, bottom: top + heightOf(key), left: 0, right: 0, width: 0, height: heightOf(key), x: 0, y: top, toJSON: () => ({}) };
    }
    return { top: 0, bottom: VIEWPORT, left: 0, right: 0, width: 0, height: VIEWPORT, x: 0, y: 0, toJSON: () => ({}) };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const at = (minute: number) => new Date(Date.UTC(2026, 10, 24, 12, minute));
const row = (n: number): ChatMsg => ({
  msgId: `h-e${String(n).padStart(3, '0')}-0`,
  role: n % 2 === 0 ? 'user' : 'assistant',
  html: `row ${n}`,
  rawText: `row ${n}`,
  timestamp: at(n),
});
const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => row(from + i));

const IDLE: OlderHistoryStatus = { state: 'idle', error: null, start: false, reloaded: false, hidden: false };

interface PanelProps {
  messages: ChatMsg[];
  older?: OlderHistoryStatus;
  hasMore?: boolean;
  loadMore?: () => boolean;
  onRetryOlder?: () => void;
  onDismissReloaded?: () => void;
  roomKey?: string;
}

function panel({ messages, older = IDLE, hasMore = false, loadMore, onRetryOlder, onDismissReloaded, roomKey }: PanelProps): ReactElement {
  rowKeys = messages.map((m) => m.msgId!);
  return (
    <ChatPanel
      messages={messages}
      onSend={vi.fn()}
      onAbort={vi.fn()}
      isGenerating={false}
      stream={{ html: '', text: '' } as never}
      historyLoaded
      hasMore={hasMore}
      loadMore={loadMore}
      olderHistory={older}
      onRetryOlder={onRetryOlder}
      onDismissReloaded={onDismissReloaded}
      roomKey={roomKey}
    />
  );
}

/** Give the scrolling list the viewport and the content of the model, with a scroll position clamped to them. */
function layOut(list: HTMLElement) {
  Object.defineProperties(list, {
    clientHeight: { configurable: true, get: () => (hiddenPanel ? 0 : VIEWPORT) },
    scrollHeight: { configurable: true, get: () => contentHeight() },
    scrollTop: {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = Math.max(0, Math.min(value, contentHeight() - VIEWPORT)); },
    },
  });
}

/** A room of the rows from `from` to `to`, opened at its end and then scrolled back to `top`. */
function openAndScrollTo(top: number, from = 10, to = 30) {
  const view = render(panel({ messages: rows(from, to), hasMore: true, loadMore: vi.fn(() => true) }));
  const list = screen.getByRole('log', { name: /^Chat: / });
  layOut(list);
  // Following the conversation: the room opens at its end
  view.rerender(panel({ messages: rows(from, to), hasMore: true, loadMore: vi.fn(() => true) }));
  expect(scrollTop).toBe(contentHeight() - VIEWPORT);
  scrollTop = top;
  fireEvent.scroll(list);
  return { view, list };
}

describe('the top of the transcript', () => {
  it('shows the divider that asks for more while older messages remain', () => {
    render(panel({ messages: rows(10, 14), hasMore: true, loadMore: () => true }));
    expect(screen.getByRole('separator', { name: 'Older messages' })).toBeTruthy();
    expect(screen.queryByRole('separator', { name: 'Start of conversation' })).toBeNull();
  });

  it('says a page is being read, in place of the divider that asks for more', () => {
    render(panel({ messages: rows(10, 14), hasMore: true, loadMore: () => true, older: { ...IDLE, state: 'loading' } }));
    expect(screen.getByRole('separator', { name: 'Loading older messages' })).toBeTruthy();
    expect(screen.queryByRole('separator', { name: 'Older messages' })).toBeNull();
  });

  it('says a read failed, at the top, with a Retry that reads it again', () => {
    const onRetryOlder = vi.fn();
    render(panel({ messages: rows(10, 14), hasMore: true, loadMore: () => true, older: { ...IDLE, state: 'error', error: 'timed out' }, onRetryOlder }));
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Could not load older messages');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetryOlder).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('separator', { name: 'Older messages' })).toBeNull();
  });

  it('offers Retry without calling the room empty when all rows so far are hidden', () => {
    const onRetryOlder = vi.fn();
    const view = render(panel({ messages: [], hasMore: true, older: { ...IDLE, state: 'error', error: 'timed out' }, onRetryOlder }));
    expect(screen.queryByText(/Nothing said/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetryOlder).toHaveBeenCalledTimes(1);
    view.rerender(panel({ messages: [], hasMore: true, older: { ...IDLE, state: 'loading' } }));
    expect(screen.queryByText(/Nothing said/)).toBeNull();
    view.rerender(panel({ messages: [] }));
    expect(screen.getByText(/Nothing said/)).toBeTruthy();
  });

  it('marks the start of the conversation once nothing older remains', () => {
    const view = render(panel({ messages: rows(12, 14), hasMore: true }));
    view.rerender(panel({ messages: rows(10, 14), older: { ...IDLE, start: true } }));
    expect(screen.getByRole('separator', { name: 'Start of conversation' })).toBeTruthy();
  });

  it('says nothing of the start in a chat that was there whole when it opened', () => {
    render(panel({ messages: rows(10, 14), older: { ...IDLE, start: true } }));
    expect(screen.queryByRole('separator', { name: 'Start of conversation' })).toBeNull();
  });

  it('keeps the start marker away while rows are still hidden above the window, and from an empty room', () => {
    const { rerender } = render(panel({ messages: rows(10, 14), hasMore: true, loadMore: () => true, older: { ...IDLE, start: true } }));
    expect(screen.queryByRole('separator', { name: 'Start of conversation' })).toBeNull();
    rerender(panel({ messages: [], older: { ...IDLE, start: true } }));
    expect(screen.queryByRole('separator', { name: 'Start of conversation' })).toBeNull();
  });

  it('says loaded pages were dropped when a read could not be joined to them', () => {
    render(panel({ messages: rows(10, 14), hasMore: true, loadMore: () => true, older: { ...IDLE, reloaded: true } }));
    expect(screen.getByRole('separator', { name: 'Reloaded from the latest messages' })).toBeTruthy();
  });

  it('reads ahead above the viewport only while scrolling back', () => {
    const loadMore = vi.fn(() => true);
    const view = render(panel({ messages: rows(10, 17), hasMore: true, loadMore }));
    const list = screen.getByRole('log', { name: /^Chat: / });
    layOut(list);
    view.rerender(panel({ messages: rows(10, 17), hasMore: true, loadMore }));
    expect(scrollTop).toBe(200);
    showSentinel(162);
    expect(loadMore).not.toHaveBeenCalled();
    scrollTop = 140;
    fireEvent.scroll(list);
    showSentinel(102);
    expect(loadMore).toHaveBeenCalledTimes(1);
    scrollTop = 200;
    fireEvent.scroll(list);
    showSentinel(162);
    expect(loadMore).toHaveBeenCalledTimes(1);
  });

  it('asks for more when the sentinel comes into view, also while a page is out, so rows read ahead show', () => {
    const loadMore = vi.fn(() => true);
    const { rerender } = render(panel({ messages: rows(10, 14), hasMore: true, loadMore }));
    showSentinel();
    expect(loadMore).toHaveBeenCalledTimes(1);

    rerender(panel({ messages: rows(10, 14), hasMore: true, loadMore, older: { ...IDLE, state: 'loading', hidden: true } }));
    showSentinel();
    expect(loadMore).toHaveBeenCalledTimes(2);
  });

  it('does not ask after a failure while nothing is hidden: the Retry button asks', () => {
    const loadMore = vi.fn(() => true);
    render(panel({ messages: rows(10, 14), hasMore: true, loadMore, older: { ...IDLE, state: 'error', error: 'x' } }));
    showSentinel();
    expect(loadMore).not.toHaveBeenCalled();
  });

  it('keeps a sentinel after a failure while rows read before it are still hidden, so they can be shown', () => {
    const loadMore = vi.fn(() => true);
    render(panel({ messages: rows(10, 14), hasMore: true, loadMore, older: { ...IDLE, state: 'error', error: 'x', hidden: true } }));
    expect(screen.getByRole('alert').textContent).toContain('Could not load older messages');
    expect(screen.getByRole('separator', { name: 'Older messages' })).toBeTruthy();
    showSentinel();
    expect(loadMore).toHaveBeenCalledTimes(1);
  });

  it('asks again when the sentinel is still in view after rows came in above it', () => {
    const loadMore = vi.fn(() => true);
    const { rerender } = render(panel({ messages: rows(20, 24), hasMore: true, loadMore }));
    showSentinel();
    rerender(panel({ messages: rows(14, 24), hasMore: true, loadMore }));
    // The list changed at its top: the sentinel is watched again, and reports it is in view
    showSentinel();
    expect(loadMore).toHaveBeenCalledTimes(2);
  });
});

describe('the count of unread messages', () => {
  it('counts only rows that arrived after the newest one, not older rows that came in above', () => {
    const { view } = openAndScrollTo(700);
    const button = () => screen.getByRole('button', { name: /^Latest message/ });
    expect(button().textContent).toBe('Latest message');

    // 10 older rows are shown above what the reader sees
    view.rerender(panel({ messages: rows(0, 30), hasMore: true, loadMore: vi.fn(() => true) }));
    expect(button().textContent).toBe('Latest message');

    // Two replies arrive at the end
    view.rerender(panel({ messages: rows(0, 32), hasMore: true, loadMore: vi.fn(() => true) }));
    expect(button().textContent).toBe('Latest message, 2 new');

    // More older rows above, one more reply below
    view.rerender(panel({ messages: [...rows(0, 5).map((m) => ({ ...m, msgId: `${m.msgId}-older` })), ...rows(0, 33)], hasMore: true, loadMore: vi.fn(() => true) }));
    expect(button().textContent).toBe('Latest message, 3 new');
  });
});

describe('the reading position while the panel is hidden', () => {
  it('is kept when older rows come in while another view hides the panel, and held once it shows again', () => {
    const { view } = openAndScrollTo(700);
    const reading = rowKeys[7];
    const topBefore = offsetOf(reading) - scrollTop;

    // The panel is hidden: it has no layout, and the browser forgets its scroll position
    hiddenPanel = true;
    scrollTop = 0;
    view.rerender(panel({ messages: rows(0, 30), hasMore: true, loadMore: vi.fn(() => true) }));

    // It shows again: the row that was being read stands where it did
    hiddenPanel = false;
    runResizeObservers();
    expect(offsetOf(reading) - scrollTop).toBe(topBefore);
  });
});

describe('the divider that says loaded pages were dropped', () => {
  const reloaded = { ...IDLE, reloaded: true };

  it('is brought into view when it appears while the reader is above the end', () => {
    const { view } = openAndScrollTo(700);
    const scrollIntoView = vi.mocked(Element.prototype.scrollIntoView);
    scrollIntoView.mockClear();
    view.rerender(panel({ messages: rows(20, 30), hasMore: true, loadMore: vi.fn(() => true), older: reloaded }));
    expect(screen.getByRole('separator', { name: 'Reloaded from the latest messages' })).toBeTruthy();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('is dismissed at once when the chat follows the conversation', () => {
    const onDismissReloaded = vi.fn();
    const following = render(panel({ messages: rows(10, 30), hasMore: true, loadMore: vi.fn(() => true) }));
    layOut(screen.getByRole('log', { name: /^Chat: / }));
    following.rerender(panel({ messages: rows(10, 30), hasMore: true, loadMore: vi.fn(() => true), older: reloaded, onDismissReloaded }));
    expect(onDismissReloaded).toHaveBeenCalledTimes(1);
  });

  it('is dismissed when the reader comes back to the end, or scrolls up past it, and not by what the panel does itself', () => {
    const dismissed = vi.fn();
    const { view, list } = openAndScrollTo(700);
    view.rerender(panel({ messages: rows(20, 30), hasMore: true, loadMore: vi.fn(() => true), older: reloaded, onDismissReloaded: dismissed }));
    expect(dismissed).not.toHaveBeenCalled();

    // The divider was brought to the top of the view; older rows come in below it and the panel holds the
    // row being read where it was: the view moves, and that is not the reader
    dividerTop = 0;
    scrollTop = 300;
    view.rerender(panel({ messages: rows(10, 30), hasMore: true, loadMore: vi.fn(() => true), older: reloaded, onDismissReloaded: dismissed }));
    expect(dismissed).not.toHaveBeenCalled();

    // The reader scrolls down from the divider (it leaves above the view): they have seen it
    dividerTop = -120;
    scrollTop = 420;
    fireEvent.scroll(list);
    expect(dismissed).not.toHaveBeenCalled();

    // The reader scrolls up past it: the view's top is above the divider now
    dividerTop = 80;
    scrollTop = 340;
    fireEvent.scroll(list);
    expect(dismissed).toHaveBeenCalledTimes(1);
  });

  it('is dismissed when the reader scrolls back to the bottom', () => {
    const dismissed = vi.fn();
    const { view, list } = openAndScrollTo(700);
    view.rerender(panel({ messages: rows(20, 30), hasMore: true, loadMore: vi.fn(() => true), older: reloaded, onDismissReloaded: dismissed }));
    scrollTop = contentHeight() - VIEWPORT;
    fireEvent.scroll(list);
    expect(dismissed).toHaveBeenCalledTimes(1);
  });
});

describe('the reading position as rows come in above it', () => {
  it('stays on the row being read when older rows are shown above it', () => {
    const { view } = openAndScrollTo(700);
    // The first row in view is row 17 (top 0): 7 rows above it are in the model
    const reading = rowKeys[7];
    const topBefore = offsetOf(reading) - scrollTop;
    view.rerender(panel({ messages: rows(0, 30), hasMore: true, loadMore: vi.fn(() => true) }));
    expect(offsetOf(reading) - scrollTop).toBe(topBefore);
    expect(scrollTop).toBe(700 + 1000);
  });

  it('stays on the row being read when the page that lands brings the rows of its turn again', () => {
    const { view } = openAndScrollTo(300);
    const reading = rowKeys[3];
    const topBefore = offsetOf(reading) - scrollTop;
    // 4 older rows arrive, and the turn that was cut at the top has one more row in it now
    const grown = [...rows(2, 10), { ...row(10), rawText: 'row 10 with the rest of its turn' }, ...rows(11, 30)];
    heights.set(grown[8].msgId!, 160);
    view.rerender(panel({ messages: grown, hasMore: true, loadMore: vi.fn(() => true) }));
    expect(offsetOf(reading) - scrollTop).toBe(topBefore);
  });

  it('moves to the next row when the one being read is gone', () => {
    const { view } = openAndScrollTo(400);
    const gone = rowKeys[4];
    const next = rowKeys[5];
    const topBefore = offsetOf(next) - scrollTop;
    const messages = [...rows(0, 4), ...rows(15, 30)];
    expect(messages.some((m) => m.msgId === gone)).toBe(false);
    view.rerender(panel({ messages, hasMore: true, loadMore: vi.fn(() => true) }));
    expect(rowKeys).toContain(next);
    expect(offsetOf(next) - scrollTop).toBe(topBefore);
  });

  it('stays on the row being read when an image above it loads', () => {
    const { list } = openAndScrollTo(700);
    const reading = rowKeys[7];
    const topBefore = offsetOf(reading) - scrollTop;
    heights.set(rowKeys[2], 100 + 340);
    runResizeObservers();
    expect(offsetOf(reading) - scrollTop).toBe(topBefore);
    expect(scrollTop).toBe(700 + 340);
    expect(list.scrollTop).toBe(scrollTop);
  });

  it('is not moved by rows growing below the one being read', () => {
    openAndScrollTo(700);
    heights.set(rowKeys[15], 400);
    runResizeObservers();
    expect(scrollTop).toBe(700);
  });

  it('is not moved by the divider that says a page is being read', () => {
    const { view } = openAndScrollTo(700);
    const reading = rowKeys[7];
    const topBefore = offsetOf(reading) - scrollTop;
    view.rerender(panel({ messages: rows(10, 30), hasMore: true, loadMore: vi.fn(() => true), older: { ...IDLE, state: 'loading' } }));
    expect(offsetOf(reading) - scrollTop).toBe(topBefore);
  });

  it('keeps the end in view while the chat follows the conversation, whatever comes in above', () => {
    const view = render(panel({ messages: rows(10, 30), hasMore: true, loadMore: vi.fn(() => true) }));
    layOut(screen.getByRole('log', { name: /^Chat: / }));
    view.rerender(panel({ messages: rows(10, 30), hasMore: true, loadMore: vi.fn(() => true) }));
    view.rerender(panel({ messages: rows(0, 30), hasMore: true, loadMore: vi.fn(() => true) }));
    expect(scrollTop).toBe(contentHeight() - VIEWPORT);
  });

  it('takes the position of an anchor only while reading above the end', () => {
    const { view, list } = openAndScrollTo(700);
    // Back at the bottom: following again
    scrollTop = contentHeight() - VIEWPORT;
    fireEvent.scroll(list);
    view.rerender(panel({ messages: rows(0, 30), hasMore: true, loadMore: vi.fn(() => true) }));
    expect(scrollTop).toBe(contentHeight() - VIEWPORT);
  });
});

describe('a room opened again', () => {
  const more = () => vi.fn(() => true);

  /** What App does on a switch: the panel gets the new room's key with the old rows, then the new rows. */
  function switchTo(view: ReturnType<typeof render>, from: ChatMsg[], to: ChatMsg[], roomKey: string, hasMore = true) {
    view.rerender(panel({ messages: from, hasMore, loadMore: more(), roomKey }));
    view.rerender(panel({ messages: to, hasMore, loadMore: more(), roomKey }));
  }

  /** A room read above its end: `shown` rows on screen, scrolled to `top`. */
  function readingRoom(shown: ChatMsg[], top: number) {
    const view = render(panel({ messages: shown, hasMore: true, loadMore: more(), roomKey: 'a' }));
    const list = screen.getByRole('log', { name: /^Chat: / });
    layOut(list);
    // Opened at its end, as a room opens
    view.rerender(panel({ messages: [...shown], hasMore: true, loadMore: more(), roomKey: 'a' }));
    expect(scrollTop).toBe(contentHeight() - VIEWPORT);
    scrollTop = top;
    fireEvent.scroll(list);
    return { view, list, reading: rowKeys[Math.floor(top / ROW) + 2] };
  }

  it('opens where the reader left it when older rows had been shown beyond the default window, and was reading above the end', () => {
    // 80 rows are on screen: more than the default window shows
    const shown = rows(0, 80);
    const { view, reading } = readingRoom(shown, 3000);
    const topBefore = offsetOf(reading) - scrollTop;

    switchTo(view, shown, rows(100, 110), 'b');
    // The other room opens at its newest message
    expect(scrollTop).toBe(contentHeight() - VIEWPORT);

    switchTo(view, rows(100, 110), shown, 'a');
    expect(offsetOf(reading) - scrollTop).toBe(topBefore);
    expect(scrollTop).toBe(3000);
    expect(screen.queryByRole('button', { name: /^Latest message/ })).not.toBeNull();
  });

  it('shows how many rows arrived while it was away, on the way down', () => {
    const shown = rows(0, 80);
    const { view } = readingRoom(shown, 3000);
    switchTo(view, shown, rows(100, 110), 'b');
    switchTo(view, rows(100, 110), [...shown, ...rows(80, 83)], 'a');
    expect(screen.getByRole('button', { name: 'Latest message, 3 new' })).toBeTruthy();
  });

  it('opens at its newest message when no more than the default window was shown', () => {
    // 40 rows: the default window; reading above the end of it is nothing to come back to
    const shown = rows(0, 40);
    const { view } = readingRoom(shown, 1500);
    switchTo(view, shown, rows(100, 110), 'b');
    switchTo(view, rows(100, 110), shown, 'a');
    expect(scrollTop).toBe(contentHeight() - VIEWPORT);
    expect(screen.queryByRole('button', { name: /^Latest message/ })).toBeNull();
  });

  it('opens at its newest message when it was left at the end', () => {
    const shown = rows(0, 80);
    const view = render(panel({ messages: shown, hasMore: true, loadMore: more(), roomKey: 'a' }));
    layOut(screen.getByRole('log', { name: /^Chat: / }));
    view.rerender(panel({ messages: [...shown], hasMore: true, loadMore: more(), roomKey: 'a' }));
    expect(scrollTop).toBe(contentHeight() - VIEWPORT);
    switchTo(view, shown, rows(100, 110), 'b');
    switchTo(view, rows(100, 110), shown, 'a');
    expect(scrollTop).toBe(contentHeight() - VIEWPORT);
  });

  it('opens at its newest message when the rows it was left on are not there any more', () => {
    const shown = rows(0, 80);
    const { view } = readingRoom(shown, 3000);
    switchTo(view, shown, rows(100, 110), 'b');
    switchTo(view, rows(100, 110), rows(200, 280), 'a');
    expect(scrollTop).toBe(contentHeight() - VIEWPORT);
  });
});
