/** Tests for ChatHeader component and collapsed explorer reopen control. */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ChatHeader } from './ChatHeader';
import { useModelEffort } from './useModelEffort';

// Mock the useModelEffort hook
vi.mock('./useModelEffort', () => ({
  useModelEffort: vi.fn(),
}));

const mockOnReset = vi.fn();
const mockOnAbort = vi.fn();
const mockOnToggleFileBrowser = vi.fn();
const mockOnToggleMobileTopBar = vi.fn();

const defaultMockHook = {
  modelOptions: [
    { value: 'gpt-4', label: 'GPT-4' },
    { value: 'gpt-3.5', label: 'GPT-3.5' },
  ],
  effortOptions: [
    { value: 'fast', label: 'Fast' },
    { value: 'balanced', label: 'Balanced' },
  ],
  selectedModel: 'gpt-4',
  selectedModelLabel: 'GPT-4',
  selectedEffort: 'balanced',
  selectedEffortLabel: 'Balanced',
  handleModelChange: vi.fn(),
  handleEffortChange: vi.fn(),
  controlsDisabled: false,
  uiError: null,
};

describe('ChatHeader', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('says what the gateway says while it waits to ask a failing model again', () => {
    vi.mocked(useModelEffort).mockReturnValue(defaultMockHook);
    const retry = { message: 'Provider temporarily unavailable. Retrying in 90s (6/8).', retryAt: Date.now() + 30_000 };
    render(<ChatHeader onAbort={mockOnAbort} isGenerating processingStage="thinking" retry={retry} agentName="Jen (main)" />);
    const state = screen.getByTestId('chat-run-state');
    expect(state).toHaveTextContent('Provider temporarily unavailable. Retrying in 30s (6/8).');
    expect(state).not.toHaveTextContent('Thinking');
  });

  it('renders the session header with the agent name and model selectors', () => {
    const mockUseModelEffort = vi.mocked(useModelEffort);
    mockUseModelEffort.mockReturnValue(defaultMockHook);

    render(
      <ChatHeader
        onReset={mockOnReset}
        onAbort={mockOnAbort}
        isGenerating={false}
        agentName="Jen (main)"
      />
    );

    expect(screen.getByText('Jen (main)')).toBeInTheDocument();
    expect(screen.getByText('GPT-4')).toBeInTheDocument();
    expect(screen.getByText('Balanced')).toBeInTheDocument();
    // A main room is named by its agent alone.
    expect(screen.queryByTestId('chat-session-name')).not.toBeInTheDocument();
  });

  it('sets the agent as the nameplate and names a channel session beside it as secondary text', () => {
    vi.mocked(useModelEffort).mockReturnValue(defaultMockHook);

    render(
      <ChatHeader
        onReset={mockOnReset}
        onAbort={mockOnAbort}
        isGenerating={false}
        agentName="Jen (main)"
        sessionName="Shaun (@shaunfi) id:469914749"
        agentHue="#FFA567"
      />
    );

    const nameplate = screen.getByText('Jen (main)');
    expect(nameplate).toHaveClass('nerve-nameplate', 'name-hued');

    const sessionName = screen.getByTestId('chat-session-name');
    expect(sessionName).toHaveTextContent('Shaun (@shaunfi) id:469914749');
    expect(sessionName).toHaveAttribute('title', 'Shaun (@shaunfi) id:469914749');
    // The session's name is not a speaker: no display face, no family hue.
    expect(sessionName).not.toHaveClass('nerve-nameplate');
    expect(sessionName).not.toHaveClass('name-hued');
    expect(sessionName).toHaveClass('text-muted-foreground');
  });

  it('reads idle with a dark pane when the agent is not generating', () => {
    const mockUseModelEffort = vi.mocked(useModelEffort);
    mockUseModelEffort.mockReturnValue(defaultMockHook);

    render(
      <ChatHeader
        onReset={mockOnReset}
        onAbort={mockOnAbort}
        isGenerating={false}
      />
    );

    const runState = screen.getByTestId('chat-run-state');
    expect(runState).toHaveTextContent('Idle');
    expect(runState.querySelector('.pane')).toHaveAttribute('data-state', 'off');
  });

  it('offers a call action only when the session can start one', () => {
    vi.mocked(useModelEffort).mockReturnValue(defaultMockHook);
    const onCall = vi.fn();

    const { rerender } = render(
      <ChatHeader onAbort={mockOnAbort} isGenerating={false} agentName="Jen" onCall={onCall} />
    );

    fireEvent.click(screen.getByTestId('chat-call-button'));
    expect(onCall).toHaveBeenCalledTimes(1);

    rerender(<ChatHeader onAbort={mockOnAbort} isGenerating={false} agentName="Jen" />);
    expect(screen.queryByTestId('chat-call-button')).not.toBeInTheDocument();
  });

  it('reads the running tool and elapsed clock with a live pane while generating', () => {
    const mockUseModelEffort = vi.mocked(useModelEffort);
    mockUseModelEffort.mockReturnValue(defaultMockHook);

    render(
      <ChatHeader
        onReset={mockOnReset}
        onAbort={mockOnAbort}
        isGenerating={true}
        processingStage="tool_use"
        currentToolDescription="Running the nightly backup"
        elapsedMs={14_000}
      />
    );

    const runState = screen.getByTestId('chat-run-state');
    expect(runState).toHaveTextContent(/^Running the nightly backup00:14/);
    expect(runState).toHaveTextContent('00:14');
    expect(runState.querySelector('.pane')).toHaveAttribute('data-state', 'live');
  });

  it('reads thinking while the agent reasons', () => {
    const mockUseModelEffort = vi.mocked(useModelEffort);
    mockUseModelEffort.mockReturnValue(defaultMockHook);

    render(
      <ChatHeader
        onReset={mockOnReset}
        onAbort={mockOnAbort}
        isGenerating={true}
        processingStage="thinking"
        elapsedMs={3_000}
      />
    );

    const runState = screen.getByTestId('chat-run-state');
    expect(runState).toHaveTextContent('Thinking');
    expect(runState).not.toHaveTextContent('Running');
  });

  it('shows the file browser expand button when provided', () => {
    const mockUseModelEffort = vi.mocked(useModelEffort);
    mockUseModelEffort.mockReturnValue(defaultMockHook);

    render(
      <ChatHeader
        onReset={mockOnReset}
        onAbort={mockOnAbort}
        isGenerating={false}
        onToggleFileBrowser={mockOnToggleFileBrowser}
      />
    );

    const expandButton = screen.getByRole('button', { name: /open file explorer/i });
    expect(expandButton).toBeInTheDocument();
    expect(expandButton).toHaveAttribute('aria-label', 'Open file explorer');
    expect(expandButton).toHaveAttribute('title', 'Open file explorer (Ctrl+B)');
  });

  it('shows the stacked mobile chrome control when top bar toggle is provided', () => {
    const mockUseModelEffort = vi.mocked(useModelEffort);
    mockUseModelEffort.mockReturnValue(defaultMockHook);

    render(
      <ChatHeader
        onReset={mockOnReset}
        onAbort={mockOnAbort}
        isGenerating={false}
        onToggleFileBrowser={mockOnToggleFileBrowser}
        isFileBrowserCollapsed={true}
        onToggleMobileTopBar={mockOnToggleMobileTopBar}
        isMobileTopBarHidden={false}
      />
    );

    expect(screen.getByRole('button', { name: /hide header controls/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /open file explorer/i })).toBeInTheDocument();
  });

  it('does not show the expand button when not provided', () => {
    const mockUseModelEffort = vi.mocked(useModelEffort);
    mockUseModelEffort.mockReturnValue(defaultMockHook);

    render(
      <ChatHeader
        onReset={mockOnReset}
        onAbort={mockOnAbort}
        isGenerating={false}
      />
    );

    expect(screen.queryByRole('button', { name: /open file explorer/i })).not.toBeInTheDocument();
  });

  it('calls onToggleFileBrowser when expand button is clicked', () => {
    const mockUseModelEffort = vi.mocked(useModelEffort);
    mockUseModelEffort.mockReturnValue(defaultMockHook);

    render(
      <ChatHeader
        onReset={mockOnReset}
        onAbort={mockOnAbort}
        isGenerating={false}
        onToggleFileBrowser={mockOnToggleFileBrowser}
      />
    );

    const expandButton = screen.getByRole('button', { name: /open file explorer/i });
    fireEvent.click(expandButton);

    expect(mockOnToggleFileBrowser).toHaveBeenCalledTimes(1);
  });

  it('calls both mobile chrome actions when the stacked control is used', () => {
    const mockUseModelEffort = vi.mocked(useModelEffort);
    mockUseModelEffort.mockReturnValue(defaultMockHook);

    render(
      <ChatHeader
        onReset={mockOnReset}
        onAbort={mockOnAbort}
        isGenerating={false}
        onToggleFileBrowser={mockOnToggleFileBrowser}
        isFileBrowserCollapsed={true}
        onToggleMobileTopBar={mockOnToggleMobileTopBar}
        isMobileTopBarHidden={true}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /show header controls/i }));
    fireEvent.click(screen.getByRole('button', { name: /open file explorer/i }));

    expect(mockOnToggleMobileTopBar).toHaveBeenCalledTimes(1);
    expect(mockOnToggleFileBrowser).toHaveBeenCalledTimes(1);
  });

  it('shows a truthful error and disables the model selector when no configured models are available', () => {
    const mockUseModelEffort = vi.mocked(useModelEffort);
    mockUseModelEffort.mockReturnValue({
      ...defaultMockHook,
      modelOptions: [],
      selectedModel: '',
      uiError: 'Could not load configured models',
    });

    render(
      <ChatHeader
        onReset={mockOnReset}
        onAbort={mockOnAbort}
        isGenerating={false}
      />
    );

    // Announced, and not hidden at any width: on a narrow header it takes its own row.
    const error = screen.getByRole('alert');
    expect(error).toHaveTextContent('Could not load configured models');
    expect(error.className).not.toMatch(/(^|\s)hidden(\s|$)/);
    expect(error).toHaveClass('@max-[40rem]:basis-full');
    expect(screen.getByRole('button', { name: 'Model' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('No configured models');
  });

  it('uses the effort display label when provided by the hook', () => {
    const mockUseModelEffort = vi.mocked(useModelEffort);
    mockUseModelEffort.mockReturnValue({
      ...defaultMockHook,
      selectedEffort: 'thinkingDefault',
      selectedEffortLabel: 'medium',
      effortOptions: [
        { value: 'thinkingDefault', label: 'medium (default)' },
        { value: 'medium', label: 'medium' },
      ],
    });

    render(
      <ChatHeader
        onReset={mockOnReset}
        onAbort={mockOnAbort}
        isGenerating={false}
      />
    );

    expect(screen.getByRole('button', { name: 'Effort' })).toHaveTextContent('medium');
    expect(screen.getByRole('button', { name: 'Effort' })).not.toHaveTextContent('medium (default)');
  });

  it('reads the inherited effort as "Default", never as its raw selector value', () => {
    const mockUseModelEffort = vi.mocked(useModelEffort);
    mockUseModelEffort.mockReturnValue({
      ...defaultMockHook,
      selectedEffort: 'thinkingDefault',
      selectedEffortLabel: 'Default',
      effortOptions: [
        { value: 'thinkingDefault', label: 'Default' },
        { value: 'medium', label: 'medium' },
      ],
    });

    render(
      <ChatHeader
        onReset={mockOnReset}
        onAbort={mockOnAbort}
        isGenerating={false}
      />
    );

    const trigger = screen.getByRole('button', { name: 'Effort' });
    expect(trigger).toHaveTextContent('Default');
    expect(trigger).not.toHaveTextContent('thinkingDefault');
  });

  it('shows the effort as unavailable, with the reason as its tooltip, when the native agent chooses it', () => {
    const reason = 'Antigravity chooses its own effort. OpenClaw offers no effort levels for Gemini 4 Neon.';
    vi.mocked(useModelEffort).mockReturnValue({
      ...defaultMockHook,
      selectedEffort: 'native',
      selectedEffortLabel: 'Auto',
      effortOptions: [{ value: 'native', label: 'Auto' }],
      effortUnavailableReason: reason,
    });

    render(
      <ChatHeader
        onReset={mockOnReset}
        onAbort={mockOnAbort}
        isGenerating={false}
      />
    );

    const trigger = screen.getByRole('button', { name: 'Effort' });
    expect(trigger).toHaveTextContent('Auto');
    expect(trigger).not.toHaveTextContent('off');
    expect(trigger).toBeDisabled();
    expect(trigger).toHaveAttribute('title', reason);
    // The model can still be changed.
    expect(screen.getByRole('button', { name: 'Model' })).not.toBeDisabled();
  });

  it('keeps the effort control usable when the hook gives no reason', () => {
    vi.mocked(useModelEffort).mockReturnValue({ ...defaultMockHook, effortUnavailableReason: null });

    render(
      <ChatHeader
        onReset={mockOnReset}
        onAbort={mockOnAbort}
        isGenerating={false}
      />
    );

    const trigger = screen.getByRole('button', { name: 'Effort' });
    expect(trigger).not.toBeDisabled();
    expect(trigger).not.toHaveAttribute('title');
  });

  it('names the primary model on the model button and in the list, never the bare word primary', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    vi.mocked(useModelEffort).mockReturnValue({
      ...defaultMockHook,
      selectedModel: 'primary',
      selectedModelLabel: 'gpt-6-luna',
      modelOptions: [
        { value: 'primary', label: 'gpt-6-luna (primary)' },
        { value: 'openai-codex/gpt-6-luna', label: 'gpt-6-luna' },
      ],
    });

    render(
      <ChatHeader
        onReset={mockOnReset}
        onAbort={mockOnAbort}
        isGenerating={false}
      />
    );

    const trigger = screen.getByRole('button', { name: 'Model' });
    expect(trigger).toHaveTextContent('gpt-6-luna');
    expect(trigger).not.toHaveTextContent('primary');

    fireEvent.click(trigger);
    expect(await screen.findByRole('option', { name: 'gpt-6-luna (primary)' })).toBeInTheDocument();
  });

  it('reads "Primary" on the model button when the primary model is not known', () => {
    vi.mocked(useModelEffort).mockReturnValue({
      ...defaultMockHook,
      selectedModel: 'primary',
      selectedModelLabel: 'Primary',
      modelOptions: [{ value: 'primary', label: 'Primary' }],
    });

    render(
      <ChatHeader
        onReset={mockOnReset}
        onAbort={mockOnAbort}
        isGenerating={false}
      />
    );

    expect(screen.getByRole('button', { name: 'Model' })).toHaveTextContent('Primary');
  });

  describe('model labelled by harness', () => {
    const labelled = {
      ...defaultMockHook,
      selectedModel: 'opencode-go/gpt-6-luna',
      selectedModelLabel: 'OpenCode Go - GPT-6 Luna',
      selectedModelParts: { harness: 'OpenCode Go', name: 'GPT-6 Luna' },
      selectedModelTitle: 'OpenCode Go - GPT-6 Luna (go-gpt-6-luna)',
      modelOptions: [
        { value: 'primary', label: 'Claude Code - Claude Opus 5.5 (primary)' },
        { value: 'openai/gpt-6-luna', label: 'Codex - GPT-6 Luna' },
        { value: 'opencode-go/gpt-6-luna', label: 'OpenCode Go - GPT-6 Luna (go-gpt-6-luna)' },
        { value: 'acp-antigravity/gemini-4-neon', label: 'Antigravity - Gemini 4 Neon' },
      ],
    };

    it('lists every model as <Harness> - <Model> and keeps both twins as options', async () => {
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
      vi.mocked(useModelEffort).mockReturnValue(labelled);

      render(<ChatHeader onReset={mockOnReset} onAbort={mockOnAbort} isGenerating={false} />);

      fireEvent.click(screen.getByRole('button', { name: 'Model' }));
      const options = await screen.findAllByRole('option', { name: /GPT-6 Luna|Gemini 4 Neon/ });
      expect(options.map((option) => option.textContent)).toEqual([
        'Codex - GPT-6 Luna',
        'OpenCode Go - GPT-6 Luna (go-gpt-6-luna)',
        'Antigravity - Gemini 4 Neon',
      ]);
    });

    it('shows the harness before the model on the button where there is room, and the whole text as its tooltip', () => {
      vi.mocked(useModelEffort).mockReturnValue(labelled);

      render(<ChatHeader onReset={mockOnReset} onAbort={mockOnAbort} isGenerating={false} />);

      const trigger = screen.getByRole('button', { name: 'Model' });
      expect(trigger).toHaveTextContent('OpenCode Go - GPT-6 Luna');
      expect(trigger).toHaveAttribute('title', 'OpenCode Go - GPT-6 Luna (go-gpt-6-luna)');
      // A phone has no room for the harness: only that part is hidden, the model name stays.
      const harness = screen.getByText('OpenCode Go -', { exact: false });
      expect(harness).toHaveClass('max-sm:hidden');
      expect(trigger.querySelector('.truncate')?.textContent).toContain('GPT-6 Luna');
    });

    it('lets a failed change take the tooltip, and a disabled header say why', () => {
      vi.mocked(useModelEffort).mockReturnValue({ ...labelled, uiError: 'Model: gateway down' });
      const { rerender } = render(<ChatHeader onReset={mockOnReset} onAbort={mockOnAbort} isGenerating={false} />);
      expect(screen.getByRole('button', { name: 'Model' })).toHaveAttribute('title', 'Model: gateway down');

      vi.mocked(useModelEffort).mockReturnValue({ ...labelled, controlsDisabled: true });
      rerender(<ChatHeader onReset={mockOnReset} onAbort={mockOnAbort} isGenerating={false} />);
      expect(screen.getByRole('button', { name: 'Model' })).toHaveAttribute('title', 'Connect to gateway to change model');
    });
  });

  it('shows abort button when generating', () => {
    const mockUseModelEffort = vi.mocked(useModelEffort);
    mockUseModelEffort.mockReturnValue(defaultMockHook);

    render(
      <ChatHeader
        onReset={mockOnReset}
        onAbort={mockOnAbort}
        isGenerating={true}
      />
    );

    expect(screen.getByRole('button', { name: /stop generating/i })).toBeInTheDocument();
  });

  it('keeps Stop with the run state so a narrow header can move them to their own row together', () => {
    vi.mocked(useModelEffort).mockReturnValue(defaultMockHook);

    render(
      <ChatHeader
        onReset={mockOnReset}
        onAbort={mockOnAbort}
        isGenerating={true}
        processingStage="tool_use"
        currentToolDescription="Running the tests"
      />
    );

    const runState = screen.getByTestId('chat-run-state');
    const stop = screen.getByRole('button', { name: /stop generating/i });
    expect(runState).toContainElement(stop);
    expect(stop).toHaveTextContent('Stop');
    // Reset stays with the session controls, outside the run.
    expect(runState).not.toContainElement(screen.getByRole('button', { name: /reset session/i }));

    fireEvent.click(stop);
    expect(mockOnAbort).toHaveBeenCalledTimes(1);
  });

  it('shows reset button when not generating', () => {
    const mockUseModelEffort = vi.mocked(useModelEffort);
    mockUseModelEffort.mockReturnValue(defaultMockHook);

    render(
      <ChatHeader
        onReset={mockOnReset}
        onAbort={mockOnAbort}
        isGenerating={false}
      />
    );

    expect(screen.getByRole('button', { name: /reset session/i })).toBeInTheDocument();
  });

  describe('native-agent models', () => {
    it('offers a new chat on a model this chat cannot switch to', () => {
      const startNewChatOnModel = vi.fn();
      vi.mocked(useModelEffort).mockReturnValue({
        ...defaultMockHook,
        uiError: 'Model: Runtime selection is owned by this ACP session.',
        newChatOffer: { model: 'acp-antigravity/gemini-4-neon', name: 'Gemini 4 Neon' },
        startNewChatOnModel,
      } as unknown as ReturnType<typeof useModelEffort>);

      render(<ChatHeader onReset={mockOnReset} onAbort={mockOnAbort} isGenerating={false} />);

      expect(screen.getByRole('alert')).toHaveTextContent('Model: Runtime selection is owned by this ACP session.');
      fireEvent.click(screen.getByRole('button', { name: 'New chat on Gemini 4 Neon' }));
      expect(startNewChatOnModel).toHaveBeenCalledTimes(1);
    });

    it('shows no offer when there is none', () => {
      vi.mocked(useModelEffort).mockReturnValue(defaultMockHook as unknown as ReturnType<typeof useModelEffort>);
      render(<ChatHeader onReset={mockOnReset} onAbort={mockOnAbort} isGenerating={false} />);
      expect(screen.queryByTestId('chat-new-chat-on-model')).not.toBeInTheDocument();
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    });

    it('asks before moving the chat to the native agent\'s own permissions', () => {
      const confirmNativePermissions = vi.fn();
      const declineNativePermissions = vi.fn();
      vi.mocked(useModelEffort).mockReturnValue({
        ...defaultMockHook,
        nativePermissionsPrompt: {
          title: 'Use Antigravity’s native permissions?',
          message: 'Antigravity can’t enforce this session’s current execution permissions.',
          confirmLabel: 'Continue for this chat',
        },
        confirmNativePermissions,
        declineNativePermissions,
      } as unknown as ReturnType<typeof useModelEffort>);

      render(<ChatHeader onReset={mockOnReset} onAbort={mockOnAbort} isGenerating={false} />);

      expect(screen.getByRole('alertdialog')).toHaveTextContent('Use Antigravity’s native permissions?');
      fireEvent.click(screen.getByRole('button', { name: 'Continue for this chat' }));
      expect(confirmNativePermissions).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(declineNativePermissions).toHaveBeenCalledTimes(1);
    });
  });

  describe('mobile layout and touch targets', () => {
    it('renders mobile header controls as separate 44px touch targets and wraps model/effort cleanly', () => {
      vi.mocked(useModelEffort).mockReturnValue(defaultMockHook as unknown as ReturnType<typeof useModelEffort>);

      render(
        <ChatHeader
          onReset={mockOnReset}
          onAbort={mockOnAbort}
          onCall={vi.fn()}
          isGenerating={false}
          agentName="Agent"
          onToggleFileBrowser={mockOnToggleFileBrowser}
          isFileBrowserCollapsed={true}
          onToggleMobileTopBar={mockOnToggleMobileTopBar}
          isMobileTopBarHidden={false}
        />,
      );

      const hideBtn = screen.getByRole('button', { name: /hide header controls/i });
      const explorerBtn = screen.getByRole('button', { name: /open file explorer/i });
      expect(hideBtn).toHaveClass('min-h-[44px]', 'min-w-[44px]');
      expect(explorerBtn).toHaveClass('min-h-[44px]', 'min-w-[44px]');
      expect(hideBtn.parentElement).not.toHaveClass('flex-col');

      const modelBtn = screen.getByRole('button', { name: 'Model' });
      const effortBtn = screen.getByRole('button', { name: 'Effort' });
      expect(modelBtn).toHaveClass('min-h-[44px]');
      expect(effortBtn).toHaveClass('min-h-[44px]');
      expect(modelBtn.closest('[class*="@max-[40rem]:basis-full"]')).not.toBeNull();

      expect(screen.getByTestId('chat-call-button')).toHaveClass('min-h-[44px]', 'min-w-[44px]');
      expect(screen.getByRole('button', { name: /reset session/i })).toHaveClass('min-h-[44px]', 'min-w-[44px]');
    });
  });
});
