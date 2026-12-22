/**
 * Elapsed thinking/processing clock in ChatPanel:
 * counts from runStartedAt immediately on entry or remount without resetting to 00:00,
 * ticks smoothly while generating, and never leaks a fallback timer across rooms.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, act, screen, within } from '@testing-library/react';
import { forwardRef } from 'react';
import { ChatPanel } from './ChatPanel';

const { composerRender } = vi.hoisted(() => ({ composerRender: vi.fn() }));
vi.mock('./InputBar', () => ({
  InputBar: forwardRef(function InputBarStub() {
    composerRender();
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

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

const NOW = 1_700_000_090_000;

describe('ChatPanel thinking elapsed timer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const baseProps = {
    messages: [],
    onSend: vi.fn(),
    onAbort: vi.fn(),
    stream: { html: '' },
    processingStage: 'thinking' as const,
    agentName: 'Jen',
    historyLoaded: true,
  };

  it('shows progress only for an empty room whose history has not arrived', () => {
    const { rerender } = render(<ChatPanel {...baseProps} historyLoaded={false} isGenerating={false} />);
    expect(screen.getByRole('log')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByText('Loading messages').closest('[role="status"]')).toBeTruthy();
    expect(screen.queryByText(/Nothing said/)).toBeNull();
    rerender(<ChatPanel {...baseProps} historyLoaded={false} isGenerating />);
    expect(screen.queryByText('Loading messages')).toBeNull();
    rerender(<ChatPanel {...baseProps} isGenerating={false} />);
    expect(screen.getByRole('log')).toHaveAttribute('aria-busy', 'false');
    expect(screen.getByText(/Nothing said/)).toBeInTheDocument();
  });

  const clocks = () => {
    const header = screen.getByTestId('chat-run-state');
    const indicator = screen.getByRole('group', { name: 'Jen is working' });
    return {
      header: within(header).getByText(/^\d{2}:\d{2}$/).textContent,
      indicator: within(indicator).getByText(/^\d{2}:\d{2}$/).textContent,
    };
  };

  it('ticks without rendering the panel and suspends the clock behind another view', () => {
    const view = (visible: boolean) => (
      <ChatPanel {...baseProps} isGenerating runStartedAt={NOW - 1000} backEnabled={visible} />
    );
    const { rerender } = render(view(true));
    composerRender.mockClear();
    act(() => { vi.advanceTimersByTime(3000); });
    expect(composerRender).not.toHaveBeenCalled();
    expect(clocks().header).toBe('00:04');
    rerender(view(false));
    act(() => { vi.advanceTimersByTime(3000); });
    expect(clocks().header).toBe('00:04');
    rerender(view(true));
    expect(clocks().header).toBe('00:07');
  });

  it.each(['', '<p>Answer</p>'])('pauses tool time offscreen and catches up on return (stream %j)', (html) => {
    const activityLog = [
      { id: 'read', toolName: 'read', description: 'Read', explanation: 'Reading a file', startedAt: NOW - 2000, phase: 'running' as const },
    ];
    const view = (visible: boolean) => (
      <ChatPanel
        {...baseProps}
        stream={{ html }}
        isGenerating
        runStartedAt={NOW - 9000}
        activityLog={activityLog}
        backEnabled={visible}
      />
    );
    const toolTime = () => within(screen.getByRole('group', { name: 'Current tool call' }))
      .getByText(/^\d{2}:\d{2}$/).textContent;
    const { rerender } = render(view(true));
    expect(toolTime()).toBe('00:02');
    act(() => { vi.advanceTimersByTime(1000); });
    expect(toolTime()).toBe('00:03');
    rerender(view(false));
    act(() => { vi.advanceTimersByTime(4000); });
    expect(toolTime()).toBe('00:03');
    rerender(view(true));
    expect(toolTime()).toBe('00:07');

    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    try {
      visibility.mockReturnValue('hidden');
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      act(() => { vi.advanceTimersByTime(5000); });
      expect(toolTime()).toBe('00:07');
      visibility.mockReturnValue('visible');
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      expect(toolTime()).toBe('00:12');
    } finally {
      visibility.mockRestore();
    }
  });

  it('holds the tool line in place when the first words arrive', () => {
    const activityLog = [
      { id: 'read', toolName: 'read', description: 'reading a.ts', explanation: 'Reading a.ts', startedAt: NOW, phase: 'running' as const },
    ];
    const view = (html: string) => (
      <ChatPanel {...baseProps} stream={{ html }} isGenerating runStartedAt={NOW} activityLog={activityLog} />
    );
    const { rerender } = render(view(''));
    const line = screen.getByRole('group', { name: 'Current tool call' });
    rerender(view('<p>Answer</p>'));
    expect(screen.getByRole('group', { name: 'Current tool call' })).toBe(line);
  });

  it('shows the elapsed duration immediately from runStartedAt without a 00:00 flash', () => {
    const startedAt = NOW - 45_000;
    render(
      <ChatPanel
        {...baseProps}
        isGenerating
        runStartedAt={startedAt}
        roomKey="agent:main:main"
      />,
    );

    expect(clocks()).toEqual({ header: '00:45', indicator: '00:45' });

    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(clocks()).toEqual({ header: '00:48', indicator: '00:48' });
  });

  it('does not reset when switching to an idle room and returning to a thinking room', () => {
    const startedAt = NOW - 30_000;
    const { rerender } = render(
      <ChatPanel
        {...baseProps}
        isGenerating
        runStartedAt={startedAt}
        roomKey="agent:main:subagent:research"
      />,
    );
    expect(clocks()).toEqual({ header: '00:30', indicator: '00:30' });

    // Switch away to an idle room for 12 seconds.
    rerender(
      <ChatPanel
        {...baseProps}
        isGenerating={false}
        runStartedAt={null}
        roomKey="agent:main:main"
      />,
    );
    act(() => {
      vi.advanceTimersByTime(12_000);
    });

    // Return to the subagent session still in thinking state.
    rerender(
      <ChatPanel
        {...baseProps}
        isGenerating
        runStartedAt={startedAt}
        roomKey="agent:main:subagent:research"
      />,
    );
    expect(clocks()).toEqual({ header: '00:42', indicator: '00:42' });
  });

  it('preserves elapsed time across unmount and remount while runStartedAt stays set', () => {
    const startedAt = NOW - 20_000;
    const first = render(
      <ChatPanel
        {...baseProps}
        isGenerating
        runStartedAt={startedAt}
        roomKey="agent:main:main"
      />,
    );
    expect(clocks()).toEqual({ header: '00:20', indicator: '00:20' });

    first.unmount();
    act(() => {
      vi.advanceTimersByTime(15_000);
    });

    render(
      <ChatPanel
        {...baseProps}
        isGenerating
        runStartedAt={startedAt}
        roomKey="agent:main:main"
      />,
    );
    expect(clocks()).toEqual({ header: '00:35', indicator: '00:35' });
  });

  it('does not bleed a fallback start from one room into another when runStartedAt is omitted', () => {
    const { rerender } = render(
      <ChatPanel
        {...baseProps}
        isGenerating
        runStartedAt={null}
        roomKey="agent:alpha:main"
      />,
    );
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(clocks()).toEqual({ header: '00:10', indicator: '00:10' });

    rerender(
      <ChatPanel
        {...baseProps}
        isGenerating
        runStartedAt={null}
        roomKey="agent:bravo:main"
      />,
    );
    expect(clocks()).toEqual({ header: '00:00', indicator: '00:00' });
  });

  it('ticks when both runStartedAt and roomKey are omitted', () => {
    render(
      <ChatPanel
        {...baseProps}
        isGenerating
      />,
    );
    expect(clocks()).toEqual({ header: '00:00', indicator: '00:00' });

    act(() => {
      vi.advanceTimersByTime(4_000);
    });
    expect(clocks()).toEqual({ header: '00:04', indicator: '00:04' });
  });

  it('keeps elapsed time continuous when hidden behind another Nerve view and shown again', () => {
    const startedAt = NOW - 15_000;
    const { rerender } = render(
      <ChatPanel
        {...baseProps}
        isGenerating
        runStartedAt={startedAt}
        roomKey="agent:main:main"
        backEnabled
      />,
    );
    expect(clocks()).toEqual({ header: '00:15', indicator: '00:15' });

    // Switch to another page in Nerve (Desk / Tasks hides the Chat pane: backEnabled = false).
    rerender(
      <ChatPanel
        {...baseProps}
        isGenerating
        runStartedAt={startedAt}
        roomKey="agent:main:main"
        backEnabled={false}
      />,
    );
    // Advance system clock directly (as if timers were throttled while away).
    vi.setSystemTime(NOW + 25_000);

    // Return to Chat: timer immediately snaps to the true elapsed time without resetting to 00:00.
    rerender(
      <ChatPanel
        {...baseProps}
        isGenerating
        runStartedAt={startedAt}
        roomKey="agent:main:main"
        backEnabled
      />,
    );
    expect(clocks()).toEqual({ header: '00:40', indicator: '00:40' });
  });
});
