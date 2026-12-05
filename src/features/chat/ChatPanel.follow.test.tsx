/**
 * Following the conversation when content grows after it rendered.
 *
 * A reply can grow after it is on screen without the messages changing: a lazy chart
 * shows a one-line fallback and then takes its full height, an image finishes loading,
 * an embed sizes itself. While the chat follows the conversation it keeps the end in
 * view as that content grows, and the growth alone never reads as the operator scrolling
 * up. Once the operator has scrolled up, growth leaves them where they are.
 *
 * jsdom has no layout, so the list's heights, its clamped scroll position, the frame
 * callbacks and the resize observer are simulated. A browser delivers the scroll event
 * for a scroll the panel makes at the next frame, and runs resize observers after
 * layout, after that frame's scroll events.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { forwardRef } from 'react';
import type { ChatMsg } from './types';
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

/** Frame callbacks, run when the test says a frame has passed. */
let frames: FrameRequestCallback[] = [];
const nextFrame = () => act(() => {
  const due = frames;
  frames = [];
  due.forEach((callback) => callback(0));
});

/** The resize observers the panel registered, and what each watches. */
const observers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];
class FakeResizeObserver {
  private entry: { callback: ResizeObserverCallback; targets: Set<Element> };
  constructor(callback: ResizeObserverCallback) {
    this.entry = { callback, targets: new Set() };
    observers.push(this.entry);
  }
  observe(target: Element) { this.entry.targets.add(target); }
  unobserve(target: Element) { this.entry.targets.delete(target); }
  disconnect() { this.entry.targets.clear(); }
}
/** What the browser does after layout: tell each observer watching something that it changed size. */
const runResizeObservers = () => {
  for (const { callback, targets } of observers) {
    if (targets.size > 0) callback([], {} as ResizeObserver);
  }
};
/** The same when only this element changed size: only the observers watching it hear of it. */
const resized = (target: Element) => {
  for (const { callback, targets } of observers) {
    if (targets.has(target)) callback([], {} as ResizeObserver);
  }
};

beforeEach(() => {
  frames = [];
  observers.length = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const at = (minute: number) => new Date(Date.UTC(2026, 10, 24, 12, minute));
const question: ChatMsg = { msgId: 'u-1', role: 'user', html: '', rawText: 'How has gold done this year?', timestamp: at(0) };
const reply: ChatMsg = { msgId: 'a-1', role: 'assistant', html: '', rawText: 'Up about a quarter. The weekly chart:', timestamp: at(1) };

const VIEWPORT = 500;
const CONTENT = 1000;
/** A TradingView chart replacing its one-line fallback. */
const CHART_GROWTH = 450;

/** Give the list a viewport and a content height, and a scroll position the browser clamps to them. */
function layOut(list: HTMLElement) {
  let height = CONTENT;
  let viewport = VIEWPORT;
  let top = 0;
  Object.defineProperties(list, {
    clientHeight: { configurable: true, get: () => viewport },
    scrollHeight: { configurable: true, get: () => height },
    scrollTop: {
      configurable: true,
      get: () => top,
      set: (value: number) => { top = Math.max(0, Math.min(value, height - viewport)); },
    },
  });
  return {
    grow: (by: number) => { height += by; },
    /** Something below the list (the keyboard, a taller composer, the question dock) takes this much of its height. */
    shrinkView: (by: number) => { viewport -= by; },
  };
}

/** Open a room whose reply has just rendered, and let the panel scroll to its end. */
function openRoom() {
  render(
    <ChatPanel messages={[question, reply]} onSend={vi.fn()} onAbort={vi.fn()} isGenerating={false}
      stream={{ html: '', text: '' } as never} historyLoaded />,
  );
  const list = screen.getByRole('log', { name: 'Chat messages' });
  const layout = layOut(list);
  nextFrame();
  expect(list.scrollTop).toBe(CONTENT - VIEWPORT);
  return { list, layout };
}

const scrollToBottomButton = () => screen.queryByRole('button', { name: /^Scroll to bottom/ });

describe('following the conversation as a reply grows after it rendered', () => {
  it.each([
    ['before the observers run', ['scroll event', 'observers'] as const],
    ['after the observers ran', ['observers', 'scroll event'] as const],
  ])('keeps the end in view when the scroll event of its own scroll arrives after the growth, %s', (_when, order) => {
    const { list, layout } = openRoom();

    // The chart takes its full height before the scroll event of the panel's last scroll is delivered
    layout.grow(CHART_GROWTH);
    for (const step of order) {
      if (step === 'scroll event') fireEvent.scroll(list);
      else act(runResizeObservers);
    }

    expect(scrollToBottomButton()).toBeNull();
    expect(list.scrollTop).toBe(CONTENT + CHART_GROWTH - VIEWPORT);
  });

  it('keeps the end in view when the growth comes after the scroll settled, as in a room reopened from history', () => {
    const { list, layout } = openRoom();
    fireEvent.scroll(list);

    layout.grow(CHART_GROWTH);
    act(runResizeObservers);

    expect(scrollToBottomButton()).toBeNull();
    expect(list.scrollTop).toBe(CONTENT + CHART_GROWTH - VIEWPORT);
  });
});

describe('leaving the operator where they are once they have scrolled up', () => {
  it('does not pull the view down when content grows', () => {
    const { list, layout } = openRoom();
    fireEvent.scroll(list);
    list.scrollTop = 200;
    fireEvent.scroll(list);
    expect(scrollToBottomButton()).not.toBeNull();

    layout.grow(CHART_GROWTH);
    act(runResizeObservers);

    expect(list.scrollTop).toBe(200);
    expect(scrollToBottomButton()).not.toBeNull();
  });

  it('does not pull the view down when content grows in the same frame as the scroll up', () => {
    const { list, layout } = openRoom();
    fireEvent.scroll(list);

    // A streaming reply grows every frame: the scroll up and the growth land before the panel renders again
    act(() => {
      list.scrollTop = 200;
      list.dispatchEvent(new Event('scroll'));
      layout.grow(CHART_GROWTH);
      runResizeObservers();
    });

    expect(list.scrollTop).toBe(200);
    expect(scrollToBottomButton()).not.toBeNull();
  });

  it('does not pull the view down after a short scroll up from where the panel last pinned it', () => {
    const { list, layout } = openRoom();
    fireEvent.scroll(list);
    // The panel follows a large growth; the scroll event of that pin is not delivered yet
    layout.grow(CHART_GROWTH);
    act(runResizeObservers);
    const pinned = list.scrollTop;

    // One scroll event carries the pin and a short scroll up; the reply grows again in that frame
    act(() => {
      list.scrollTop = pinned - 100;
      list.dispatchEvent(new Event('scroll'));
      layout.grow(CHART_GROWTH);
      runResizeObservers();
    });

    expect(list.scrollTop).toBe(pinned - 100);
    expect(scrollToBottomButton()).not.toBeNull();
  });
});

describe('the list getting shorter under the conversation', () => {
  /** The phone keyboard, a composer grown to several lines or the question dock opening below the list. */
  const TAKEN = 200;

  it('keeps the end in view while following', () => {
    const { list, layout } = openRoom();
    fireEvent.scroll(list);

    // Only the list changes size: no message changes and the content keeps its height
    layout.shrinkView(TAKEN);
    act(() => resized(list));

    expect(list.scrollTop).toBe(CONTENT - (VIEWPORT - TAKEN));
    expect(scrollToBottomButton()).toBeNull();
  });

  it('leaves the operator where they are once they have scrolled up', () => {
    const { list, layout } = openRoom();
    fireEvent.scroll(list);
    list.scrollTop = 200;
    fireEvent.scroll(list);

    layout.shrinkView(TAKEN);
    act(() => resized(list));

    expect(list.scrollTop).toBe(200);
    expect(scrollToBottomButton()).not.toBeNull();
  });
});

describe('opening a room', () => {
  const panel = (messages: ChatMsg[], roomKey: string) => (
    <ChatPanel messages={messages} onSend={vi.fn()} onAbort={vi.fn()} isGenerating={false}
      stream={{ html: '', text: '' } as never} historyLoaded roomKey={roomKey} />
  );
  const otherQuestion: ChatMsg = { ...question, msgId: 'u-2', rawText: 'And silver?' };
  const otherReply: ChatMsg = { ...reply, msgId: 'a-2', rawText: 'Up a third.' };

  it('shows the latest message of the room opened, wherever the last room was scrolled to', () => {
    const { rerender } = render(panel([question, reply], 'room-a'));
    const list = screen.getByRole('log', { name: 'Chat messages' });
    layOut(list);
    nextFrame();
    fireEvent.scroll(list);
    list.scrollTop = 200;
    fireEvent.scroll(list);
    expect(scrollToBottomButton()).not.toBeNull();

    // The room opens with rows kept from an earlier visit, so the list is never emptied first
    rerender(panel([otherQuestion, otherReply], 'room-b'));

    // Before the next frame: the rows never show from where the last room was
    expect(list.scrollTop).toBe(CONTENT - VIEWPORT);
    expect(scrollToBottomButton()).toBeNull();
  });

  it('keeps the room opened at its latest message when an older room was loading earlier rows', () => {
    let reachTop: IntersectionObserverCallback = () => {};
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback) { reachTop = callback; }
      observe() {}
      disconnect() {}
    });
    const withMore = (messages: ChatMsg[], roomKey: string) => (
      <ChatPanel messages={messages} onSend={vi.fn()} onAbort={vi.fn()} isGenerating={false}
        stream={{ html: '', text: '' } as never} historyLoaded roomKey={roomKey} loadMore={() => true} hasMore />
    );
    const { rerender } = render(withMore([question, reply], 'room-a'));
    const list = screen.getByRole('log', { name: 'Chat messages' });
    layOut(list);
    nextFrame();
    fireEvent.scroll(list);
    // The reader scrolls to the top of room A, which starts loading its earlier rows
    list.scrollTop = 0;
    fireEvent.scroll(list);
    act(() => { reachTop([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver); });

    // Room B opens before room A's scroll position is put back
    rerender(withMore([otherQuestion, otherReply], 'room-b'));
    nextFrame();
    nextFrame();

    expect(list.scrollTop).toBe(CONTENT - VIEWPORT);
  });

  it('shows rows that arrive while following at the end before the frame paints', () => {
    const { rerender } = render(panel([], 'room-a'));
    const list = screen.getByRole('log', { name: 'Chat messages' });
    layOut(list);

    rerender(panel([question, reply], 'room-a'));

    expect(list.scrollTop).toBe(CONTENT - VIEWPORT);
  });
});

describe('sending while reading above the end', () => {
  const panel = (messages: ChatMsg[], isGenerating = false) => (
    <ChatPanel messages={messages} onSend={vi.fn()} onAbort={vi.fn()} isGenerating={isGenerating}
      stream={{ html: '', text: '' } as never} historyLoaded />
  );
  /** What handleSend puts in the transcript at once: the operator's own prompt, still sending. */
  const answer: ChatMsg = {
    msgId: 'u-2', role: 'user', html: '', rawText: 'And silver?', timestamp: at(2), pending: true, tempId: 'send-key-1',
  };
  /** The reader is rereading the start of a long reply, well above the end. */
  function readAbove() {
    const view = render(panel([question, reply]));
    const list = screen.getByRole('log', { name: 'Chat messages' });
    const layout = layOut(list);
    nextFrame();
    fireEvent.scroll(list);
    list.scrollTop = 200;
    fireEvent.scroll(list);
    expect(scrollToBottomButton()).not.toBeNull();
    return { ...view, list, layout };
  }

  it('shows their own message at the end', () => {
    const { list, layout, rerender } = readAbove();

    layout.grow(CHART_GROWTH);
    rerender(panel([question, reply, answer], true));

    expect(list.scrollTop).toBe(CONTENT + CHART_GROWTH - VIEWPORT);
    expect(scrollToBottomButton()).toBeNull();
  });

  it('keeps following the reply as it comes in after the send', () => {
    const { list, layout, rerender } = readAbove();
    rerender(panel([question, reply, answer], true));
    const next: ChatMsg = { msgId: 'a-2', role: 'assistant', html: '', rawText: 'Up a third.', timestamp: at(3) };

    layout.grow(CHART_GROWTH);
    rerender(panel([question, reply, { ...answer, pending: false }, next], true));

    expect(list.scrollTop).toBe(CONTENT + CHART_GROWTH - VIEWPORT);
    expect(scrollToBottomButton()).toBeNull();
  });

  it('never counts their own message as unread, and leaves them where they scrolled to once it is acknowledged', () => {
    const { list, rerender } = readAbove();
    rerender(panel([question, reply, answer], true));
    list.scrollTop = 200;
    fireEvent.scroll(list);
    // Their own message never counted: the button has no unread count on it
    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();

    rerender(panel([question, reply, { ...answer, pending: false }], true));

    expect(list.scrollTop).toBe(200);
    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();
  });

  it('still counts a message that is not the operator\'s own send as unread', () => {
    const { list, layout, rerender } = readAbove();
    const elsewhere: ChatMsg = { ...answer, tempId: undefined, pending: false };

    layout.grow(CHART_GROWTH);
    rerender(panel([question, reply, elsewhere]));

    expect(list.scrollTop).toBe(200);
    expect(screen.getByRole('button', { name: 'Scroll to bottom, 1 unread messages' })).toBeTruthy();
  });
});
