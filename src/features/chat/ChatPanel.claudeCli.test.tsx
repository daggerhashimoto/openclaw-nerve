/**
 * A Claude CLI agent's tool-heavy turn in the panel: its calls are tool rows
 * that name the tool and open to the result, a failed call says so, a finished
 * subagent is a notification strip, and a reply with nothing in it is no bubble.
 * (The transcript shapes are described in loadHistory.claudeCli.test.ts.)
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { forwardRef } from 'react';
import type { ChatMessage } from '@/types';
import { processChatMessages } from './operations/loadHistory';
import { ChatPanel } from './ChatPanel';
import type { ChatMsg } from './types';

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

beforeAll(async () => {
  // jsdom has no layout; the panel scrolls its list into view.
  Element.prototype.scrollIntoView = vi.fn();
  await import('@/features/markdown/MarkdownRenderer');
});

const T0 = Date.parse('2026-11-29T21:49:00Z');

function entry(id: string, second: number, message: Record<string, unknown>): ChatMessage {
  return { ...message, timestamp: T0 + second * 1000, __openclaw: { id, importedFrom: 'claude-cli' } } as unknown as ChatMessage;
}

const assistant = (id: string, second: number, ...content: unknown[]) =>
  entry(id, second, { role: 'assistant', provider: 'claude-cli', content });
const call = (id: string, name: string, args: Record<string, unknown>) =>
  ({ type: 'toolcall', id, name, caller: { type: 'direct' }, arguments: args });
const prompt = entry('u-1', 0, { role: 'user', content: 'check the preview' });

function panel(messages: ChatMsg[]) {
  return (
    <ChatPanel
      messages={messages}
      onSend={vi.fn()}
      onAbort={vi.fn()}
      isGenerating={false}
      stream={{ html: '', text: '' } as never}
      historyLoaded
      agentName="Linus"
    />
  );
}

/** Who speaks in each message header, in order: a reply with a body has the agent's name there. */
const speakers = (container: HTMLElement) => [...container.querySelectorAll('.msg-speaker')].map((el) => el.textContent);

const turn = [
  prompt,
  assistant('t-1', 1, { type: 'thinking', thinking: '', signature: 'c2ln' }),
  assistant('c-1', 2, call('toolu_a', 'mcp__openclaw__sessions_search', { query: 'preview port' })),
  assistant('c-2', 3, call('toolu_b', 'ToolSearch', { query: 'select:mcp__openclaw__gateway' })),
  entry('r-1', 4, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_a', name: 'mcp__openclaw__sessions_search', content: [{ type: 'text', text: '{"results":[]}' }] }] }),
  entry('r-2', 5, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_b', name: 'ToolSearch', content: [{ type: 'tool_reference', tool_name: 'mcp__openclaw__gateway' }] }] }),
];

describe('a claude-cli turn in the panel', () => {
  it('shows the calls as one named group, no empty reply bubble and no unnamed result row', () => {
    const { container } = render(panel(processChatMessages(turn)));

    expect(screen.getByRole('button', { name: /Used 2 tools/ })).toBeInTheDocument();
    expect(container.querySelector('.msg-assistant')).toBeNull();
    expect(speakers(container)).toEqual(['You']);
    expect(container.textContent).not.toMatch(/tool result/);
  });

  it('opens a call to its result, a ToolSearch result reading as the tools it loaded', () => {
    const { container } = render(panel(processChatMessages(turn)));

    fireEvent.click(screen.getByRole('button', { name: /Used 2 tools/ }));
    fireEvent.click(screen.getByRole('button', { name: /searching sessions\s*preview port/ }));
    expect(container.querySelector('.tool-result')?.textContent).toBe('{"results":[]}');

    fireEvent.click(screen.getByRole('button', { name: /using ToolSearch/ }));
    expect([...container.querySelectorAll('.tool-result')].map((el) => el.textContent)).toContain('Loaded tools: gateway');
  });

  it('shows a call with no result yet as a tool row', () => {
    const { container } = render(panel(processChatMessages(turn.slice(0, 3))));

    expect(screen.getByRole('button', { name: /searching sessions\s*preview port/ })).toBeInTheDocument();
    expect(container.querySelector('.msg-assistant')).toBeNull();
  });

  it('marks a failed call', () => {
    const failed = [
      prompt,
      assistant('c-1', 1, call('toolu_a', 'mcp__openclaw__gateway', { action: 'config.get' })),
      entry('r-1', 2, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_a', name: 'mcp__openclaw__gateway', is_error: true, content: 'config path not found' }] }),
    ];
    render(panel(processChatMessages(failed)));

    expect(screen.getByRole('img', { name: 'Failed' })).toBeInTheDocument();
  });

  it('shows a finished subagent as a notification strip', () => {
    const rows = processChatMessages([
      prompt,
      entry('s-1', 1, {
        role: 'assistant',
        phase: 'commentary',
        content: [{ type: 'subagent_completion' }],
        subagentCompletions: [{ runId: 'run-9', sessionKey: 'agent:main:subagent:abc', label: 'search smoke test' }],
      }),
    ]);
    const { container } = render(panel(rows));

    expect(screen.getByRole('button', { name: /Subagent completed: search smoke test/ })).toBeInTheDocument();
    expect(container.querySelector('.msg-assistant')).toBeNull();
  });
});

describe('a reply with nothing in it', () => {
  const blank = (patch: Partial<ChatMsg> = {}): ChatMsg => ({
    msgId: 'blank-1',
    role: 'assistant',
    html: '',
    rawText: '',
    timestamp: new Date(T0 + 1000),
    ...patch,
  });

  it('is not drawn, whatever put it in the list', () => {
    const { container } = render(panel([
      { msgId: 'user-1', role: 'user', html: 'hi', rawText: 'hi', timestamp: new Date(T0) },
      blank(),
    ]));

    expect(container.querySelector('.msg-assistant')).toBeNull();
    expect(speakers(container)).toEqual(['You']);
    expect(screen.getByText('hi')).toBeInTheDocument();
  });

  it('is drawn once it has an image', () => {
    const { container } = render(panel([blank({ extractedImages: [{ url: '/a.png', alt: 'a.png' }] })]));

    expect(container.querySelector('.msg-assistant')).not.toBeNull();
  });

  describe('among the day dividers', () => {
    const said = (id: string, role: 'user' | 'assistant', at: Date): ChatMsg => ({
      msgId: id,
      role,
      html: id,
      rawText: id,
      timestamp: at,
    });
    const nov29 = new Date(2026, 10, 29, 12, 0);
    const nov30 = new Date(2026, 10, 30, 12, 0);

    it('opens no day on its own: a hidden reply of a later day leaves no divider with nothing under it', () => {
      render(panel([said('user-1', 'user', nov29), blank({ timestamp: nov30 })]));

      expect(screen.queryAllByRole('separator')).toHaveLength(0);
    });

    it('does not make a single visible day span two', () => {
      render(panel([
        said('user-1', 'user', nov29),
        blank({ timestamp: nov30 }),
        said('user-2', 'user', new Date(2026, 10, 29, 13, 0)),
      ]));

      expect(screen.queryAllByRole('separator')).toHaveLength(0);
    });

    it('does not split a day in two: the day is labelled once, where its first visible row is', () => {
      const { container } = render(panel([
        said('user-1', 'user', nov29),
        blank({ msgId: 'blank-a', timestamp: nov30 }),
        said('assistant-1', 'assistant', nov30),
        blank({ msgId: 'blank-b', timestamp: nov30 }),
        said('user-2', 'user', new Date(2026, 10, 30, 13, 0)),
      ]));

      const rows = [...container.querySelectorAll('[role="separator"], .msg-speaker')];
      expect(rows.map((el) => el.getAttribute('role') ?? 'row')).toEqual(['separator', 'row', 'separator', 'row', 'row']);
    });

    it('leaves each visible row its place in the list, so a tool group after it still opens', () => {
      const rows = processChatMessages(turn);
      rows.splice(1, 0, blank({ msgId: 'blank-1', timestamp: new Date(T0 + 500) }));
      const { container } = render(panel(rows));

      fireEvent.click(screen.getByRole('button', { name: /Used 2 tools/ }));
      fireEvent.click(screen.getByRole('button', { name: /searching sessions\s*preview port/ }));
      expect(container.querySelector('.tool-result')?.textContent).toBe('{"results":[]}');
    });
  });
});
