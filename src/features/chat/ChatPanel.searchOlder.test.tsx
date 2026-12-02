/**
 * Search looks in every row held, not only the window on screen (chat-panel#3).
 *
 * The transcript shows the newest rows of what it holds; scrolling back shows more,
 * and older pages are read from the gateway as it goes. A search used to look only
 * in the window and say "0 results" in red for a reply just above it. It now looks
 * in the rows held above the window too and widens the window down to a match there;
 * with nothing found while older pages remain on the gateway it says so and offers
 * Search older, which reads pages until the query is found or the start is reached.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { forwardRef, useEffect, useState } from 'react';
import { ChatPanel } from './ChatPanel';
import type { ChatMsg } from './types';
import type { OlderHistoryStatus } from '@/hooks/useChatMessages';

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

const scrollIntoView = vi.fn();

beforeAll(async () => {
  await import('@/features/markdown/MarkdownRenderer');
});

beforeEach(() => {
  scrollIntoView.mockClear();
  Element.prototype.scrollIntoView = scrollIntoView;
});

const at = (minute: number) => new Date(Date.UTC(2026, 10, 17, 10, minute));
const row = (n: number, text = `Reply number ${n}`): ChatMsg => ({
  msgId: `m-${n}`, role: n % 2 ? 'assistant' : 'user', html: '', rawText: text, timestamp: at(n),
});

const OLDER: OlderHistoryStatus = { state: 'idle', error: null, start: false, reloaded: false, hidden: true };

/** The panel over a held transcript of which the newest `shown` rows are on screen, as the chat hook keeps it. */
function Transcript({ held, shown, older = OLDER, hasMore = true, onReadOlder, roomKey = 'agent:main:main' }: {
  held: ChatMsg[]; shown: number; older?: OlderHistoryStatus; hasMore?: boolean; onReadOlder?: () => boolean; roomKey?: string;
}) {
  const [count, setCount] = useState(shown);
  const visible = Math.min(count, held.length);
  return (
    <ChatPanel
      messages={held.slice(-visible)} rowsAbove={held.slice(0, held.length - visible)}
      onShowRowsFrom={(index) => setCount(held.length - index)} onReadOlder={onReadOlder}
      hasMore={hasMore} olderHistory={older} roomKey={roomKey}
      onSend={vi.fn()} onAbort={vi.fn()} isGenerating={false}
      stream={{ html: '', text: '' } as never} historyLoaded searchOpen
    />
  );
}

const searchFor = (query: string) =>
  fireEvent.change(screen.getByRole('textbox', { name: 'Search messages' }), { target: { value: query } });

const rows = Array.from({ length: 80 }, (_, n) => row(n));

describe('searching rows held above the window', () => {
  it('finds a reply above the window, shows it and scrolls to it', async () => {
    const held = rows.map((r) => (r.msgId === 'm-10' ? row(10, 'The deploy finished at noon') : r));
    const { container } = render(<Transcript held={held} shown={50} />);
    expect(container.textContent).not.toContain('The deploy finished');

    searchFor('deploy finished');

    expect(screen.getByText(/^1 \/ 1/)).toBeTruthy();
    await waitFor(() => expect(container.querySelector('mark.search-highlight')?.textContent).toBe('deploy finished'));
    const shownRow = container.querySelector('[data-row-key="m-10"]');
    expect(shownRow).not.toBeNull();
    expect(scrollIntoView.mock.contexts).toContain(shownRow);
  });

  it('starts on the first match on screen, not an older one above it', async () => {
    const held = rows.map((r) => (r.msgId === 'm-5' || r.msgId === 'm-70' ? row(Number(r.msgId!.slice(2)), 'the needle') : r));
    const { container } = render(<Transcript held={held} shown={50} />);

    searchFor('needle');

    expect(screen.getByText(/^2 \/ 2/)).toBeTruthy();
    await waitFor(() => expect(scrollIntoView.mock.contexts).toContain(container.querySelector('[data-row-key="m-70"]')));
    // The window stays as it was
    expect(container.querySelector('[data-row-key="m-5"]')).toBeNull();
  });
});

describe('nothing found in the rows loaded', () => {
  it('says the search looked only in loaded messages while older ones remain, and offers Search older', () => {
    render(<Transcript held={rows} shown={50} onReadOlder={() => true} />);

    searchFor('nowhere');

    expect(screen.queryByText('0 results')).toBeNull();
    expect(screen.getByText(/in loaded messages/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Search older' })).toBeTruthy();
  });

  it('says 0 results once the start of the conversation is loaded', () => {
    render(<Transcript held={rows} shown={50} older={{ ...OLDER, start: true }} onReadOlder={() => true} />);

    searchFor('nowhere');

    expect(screen.getByText('0 results')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Search older' })).toBeNull();
  });

  it('Search older reads pages until the query is found, then shows the match', async () => {
    // Two pages before the one that holds the reply
    const pages = [
      Array.from({ length: 20 }, (_, n) => row(-20 + n)),
      Array.from({ length: 20 }, (_, n) => row(-40 + n)),
      Array.from({ length: 20 }, (_, n) => row(-60 + n, n === 3 ? 'The old deploy plan' : `Reply number ${-60 + n}`)),
    ];
    let reads = 0;
    let land = () => {};
    /** The gateway's side: a read asked for is loading until the test lands its page */
    function Paged() {
      const [held, setHeld] = useState(rows);
      const [older, setOlder] = useState(OLDER);
      useEffect(() => {
        land = () => {
          setHeld((prev) => [...pages[reads - 1], ...prev]);
          setOlder((prev) => ({ ...prev, state: 'idle' }));
        };
      }, []);
      const readOlder = () => {
        reads += 1;
        setOlder((prev) => ({ ...prev, state: 'loading' }));
        return true;
      };
      return <Transcript held={held} shown={50} older={older} onReadOlder={readOlder} />;
    }
    const { container } = render(<Paged />);

    searchFor('old deploy');
    fireEvent.click(screen.getByRole('button', { name: 'Search older' }));
    expect(reads).toBe(1);
    expect(screen.getByText(/Searching/)).toBeTruthy();

    // Each page lands; the panel asks for the next while the query is not found
    act(() => land());
    expect(reads).toBe(2);
    act(() => land());
    expect(reads).toBe(3);
    act(() => land());
    expect(reads).toBe(3);

    expect(screen.getByText(/^1 \/ 1/)).toBeTruthy();
    await waitFor(() => expect(container.querySelector('mark.search-highlight')?.textContent).toBe('old deploy'));
  });

  it('stops reading for the query when another room opens with the search still up', () => {
    let reads = 0;
    let openRoom: (room: string) => void = () => {};
    /** A room whose older pages are read as asked; another room opens with its own unread */
    function Rooms() {
      const [room, setRoom] = useState('agent:main:main');
      const [older, setOlder] = useState(OLDER);
      useEffect(() => {
        openRoom = (next: string) => {
          setRoom(next);
          setOlder(OLDER);
        };
      }, []);
      const readOlder = () => {
        reads += 1;
        setOlder((prev) => ({ ...prev, state: 'loading' }));
        return true;
      };
      return <Transcript held={rows} shown={50} older={older} onReadOlder={readOlder} roomKey={room} />;
    }
    render(<Rooms />);

    searchFor('nowhere');
    fireEvent.click(screen.getByRole('button', { name: 'Search older' }));
    expect(reads).toBe(1);

    // Another room opens, its newest rows on screen and its older pages unread
    act(() => openRoom('agent:other:main'));
    expect(reads).toBe(1);
    expect(screen.getByRole('button', { name: 'Search older' })).toBeTruthy();

    // Back in the first room, the search waits for Search older again
    act(() => openRoom('agent:main:main'));
    expect(reads).toBe(1);
    expect(screen.getByRole('button', { name: 'Search older' })).toBeTruthy();
  });

  it('says the matches found are in the loaded messages while older ones remain', () => {
    const held = rows.map((r) => (r.msgId === 'm-70' ? row(70, 'the needle') : r));
    render(<Transcript held={held} shown={50} />);

    searchFor('needle');

    expect(screen.getByText(/1 \/ 1/).textContent).toBe('1 / 1 in loaded messages');
  });
});
