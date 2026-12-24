/**
 * What a search asks of the rows it does not touch.
 *
 * The query used to go to every row on every keystroke, so each open message
 * (markdown, math, code highlighting) was parsed again per character typed. Only
 * a row that holds the query is handed it now, and only once typing pauses.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { forwardRef } from 'react';
import { ChatPanel } from './ChatPanel';
import type { ChatMsg } from './types';

/** Every render of a message body: its text and the query it was handed. */
const bodyRenders = vi.hoisted(() => [] as Array<{ content: string; query: string | undefined }>);

vi.mock('@/features/markdown/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content, searchQuery }: { content: string; searchQuery?: string }) => {
    bodyRenders.push({ content, query: searchQuery });
    return <div>{content}</div>;
  },
}));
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

beforeEach(() => {
  bodyRenders.length = 0;
  Element.prototype.scrollIntoView = vi.fn();
});

const at = (minute: number) => new Date(Date.UTC(2026, 10, 17, 10, minute));
const reply = (id: string, rawText: string, minute: number): ChatMsg => ({
  msgId: id, role: 'assistant', html: '', rawText, timestamp: at(minute),
});

const transcript = [
  reply('a-1', 'The deploy finished cleanly.', 0),
  reply('a-2', 'Checked the notes for you.', 1),
  reply('a-3', 'A second deploy ran after lunch.', 2),
  reply('a-4', 'Nothing else to report.', 3),
];

function renderPanel() {
  return render(
    <ChatPanel
      messages={transcript}
      onSend={vi.fn()}
      onAbort={vi.fn()}
      isGenerating={false}
      stream={{ html: '', text: '' } as never}
      historyLoaded
      searchOpen
    />,
  );
}

const searchFor = (query: string) =>
  fireEvent.change(screen.getByRole('textbox', { name: 'Search messages' }), { target: { value: query } });

/** The queries a body was handed, in order. */
const queriesOf = (content: string) => bodyRenders.filter((render) => render.content === content).map((render) => render.query);

async function rendered(container: HTMLElement) {
  await waitFor(() => {
    expect(container.textContent).toContain('Nothing else to report.');
    expect(container.querySelector('[data-loading-reply]')).toBeNull();
  });
}

describe('search and the rows it does not touch', () => {
  it('hands the query only to the rows that hold it, and leaves the rest as they were', async () => {
    const { container } = renderPanel();
    await rendered(container);
    const before = bodyRenders.length;

    searchFor('deploy');
    await waitFor(() => expect(queriesOf('The deploy finished cleanly.').at(-1)).toBe('deploy'));

    expect(queriesOf('A second deploy ran after lunch.').at(-1)).toBe('deploy');
    // The rows without a hit were not drawn again, so none was handed the query
    for (const content of ['Checked the notes for you.', 'Nothing else to report.']) {
      expect(queriesOf(content).every((query) => query === undefined)).toBe(true);
    }
    expect(bodyRenders.slice(before).filter((render) => render.content === 'Checked the notes for you.')).toEqual([]);
    expect(bodyRenders.slice(before).filter((render) => render.content === 'Nothing else to report.')).toEqual([]);
  });

  it('draws the highlights once typing pauses, not on every key', async () => {
    const { container } = renderPanel();
    await rendered(container);
    bodyRenders.length = 0;

    for (const typed of ['d', 'de', 'dep', 'depl', 'deplo', 'deploy']) searchFor(typed);
    // The counter follows each key at once
    expect(screen.getByText('1 / 2')).toBeInTheDocument();
    await waitFor(() => expect(queriesOf('The deploy finished cleanly.')).toContain('deploy'));

    const handed = new Set(bodyRenders.map((render) => render.query).filter(Boolean));
    expect([...handed]).toEqual(['deploy']);
  });

  it('takes the highlights off at once when the search is cleared', async () => {
    const { container } = renderPanel();
    await rendered(container);
    searchFor('deploy');
    await waitFor(() => expect(queriesOf('The deploy finished cleanly.').at(-1)).toBe('deploy'));

    searchFor('');
    await waitFor(() => expect(queriesOf('The deploy finished cleanly.').at(-1)).toBeFalsy());
  });
});
