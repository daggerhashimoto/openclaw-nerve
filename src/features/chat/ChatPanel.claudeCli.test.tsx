/**
 * A Claude CLI agent's tool-heavy turn in the panel: its calls are tool rows
 * that name the tool and open to the result, a failed call says so, a finished
 * subagent is a notification strip, and a reply with nothing in it is no bubble.
 * (The transcript shapes are described in loadHistory.claudeCli.test.ts.)
 */
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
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

const answers = (container: HTMLElement) => container.querySelectorAll('.turn-answer');
const openWork = () => fireEvent.click(document.querySelector('.work-press') as HTMLElement);
/** The control of the nth step. */
const stepAt = (n: number) => screen.getAllByRole('listitem')[n].querySelector('button[aria-expanded]') as HTMLElement;

const turn = [
  prompt,
  assistant('t-1', 1, { type: 'thinking', thinking: '', signature: 'c2ln' }),
  assistant('c-1', 2, call('toolu_a', 'mcp__openclaw__sessions_search', { query: 'preview port' })),
  assistant('c-2', 3, call('toolu_b', 'ToolSearch', { query: 'select:mcp__openclaw__gateway' })),
  entry('r-1', 4, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_a', name: 'mcp__openclaw__sessions_search', content: [{ type: 'text', text: '{"results":[]}' }] }] }),
  entry('r-2', 5, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_b', name: 'ToolSearch', content: [{ type: 'tool_reference', tool_name: 'mcp__openclaw__gateway' }] }] }),
];

describe('a claude-cli turn in the panel', () => {
  it('says the calls in one line, with no empty reply and no unnamed result', () => {
    const { container } = render(panel(processChatMessages(turn)));

    openWork();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(answers(container)).toHaveLength(0);
    expect(container.textContent).not.toMatch(/tool result/);
  });

  it('opens a call to its result, a ToolSearch result reading as the tools it loaded', () => {
    const { container } = render(panel(processChatMessages(turn)));

    openWork();
    fireEvent.click(stepAt(0));
    expect(container.querySelector('.step-result')?.textContent).toBe('{"results":[]}');

    fireEvent.click(stepAt(1));
    expect([...container.querySelectorAll('.step-result')].map((el) => el.textContent)).toContain('Loaded tools: gateway');
  });

  it('shows a call with no result yet as a step', () => {
    const { container } = render(panel(processChatMessages(turn.slice(0, 3))));

    // Nothing runs and nothing came after it, so all that is known is that it began
    expect(screen.getByRole('listitem')).toHaveTextContent('Started to');
    expect(answers(container)).toHaveLength(0);
  });

  it('marks a failed call', () => {
    const failed = [
      prompt,
      assistant('c-1', 1, call('toolu_a', 'mcp__openclaw__gateway', { action: 'config.get' })),
      entry('r-1', 2, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_a', name: 'mcp__openclaw__gateway', is_error: true, content: 'config path not found' }] }),
    ];
    render(panel(processChatMessages(failed)));

    expect(screen.getByRole('listitem')).toHaveAttribute('data-state', 'failed');
    expect(screen.getByRole('listitem')).toHaveTextContent('config path not found');
  });

  it('shows a finished subagent as a notice in one line', () => {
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
    expect(answers(container)).toHaveLength(0);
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

    expect(answers(container)).toHaveLength(0);
    expect(screen.getByText('hi')).toBeInTheDocument();
  });

  it('is drawn once it has an image', () => {
    const { container } = render(panel([blank({ extractedImages: [{ url: '/a.png', alt: 'a.png' }] })]));

    expect(answers(container)).toHaveLength(1);
  });

  describe('among the day lines', () => {
    const said = (id: string, role: 'user' | 'assistant', at: Date): ChatMsg => ({ msgId: id, role, html: id, rawText: id, timestamp: at });
    const nov29 = new Date(2026, 10, 29, 12, 0);
    const nov30 = new Date(2026, 10, 30, 12, 0);
    const days = () => screen.getAllByRole('separator').map((line) => line.textContent);

    afterEach(() => vi.useRealTimers());

    it('opens no day on its own: a hidden reply of a later day leaves no line with nothing under it', () => {
      vi.useFakeTimers({ toFake: ['Date'], now: nov30 });
      render(panel([said('user-1', 'user', nov29), blank({ timestamp: nov30 }), said('user-2', 'user', new Date(2026, 10, 29, 13, 0))]));

      expect(days()).toEqual(['Sunday 29 November']);
    });

    it('does not split a day in two: it is named once, where its first visible row is', () => {
      const { container } = render(panel([
        said('user-1', 'user', nov29),
        blank({ msgId: 'blank-a', timestamp: nov30 }),
        said('user-2', 'user', nov30),
        blank({ msgId: 'blank-b', timestamp: nov30 }),
        said('user-3', 'user', new Date(2026, 10, 30, 13, 0)),
      ]));

      const lines = [...container.querySelectorAll('[role="separator"], [data-turn]')].map((el) => el.getAttribute('role') ?? 'turn');
      expect(lines).toEqual(['separator', 'turn', 'separator', 'turn', 'turn']);
    });

    it('leaves each visible row its place in the list, so work after it still opens', () => {
      const rows = processChatMessages(turn);
      rows.splice(1, 0, blank({ msgId: 'blank-1', timestamp: new Date(T0 + 500) }));
      const { container } = render(panel(rows));

      openWork();
      fireEvent.click(stepAt(0));
      expect(container.querySelector('.step-result')?.textContent).toBe('{"results":[]}');
    });
  });
});
