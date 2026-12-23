/** Tests for ChatHeader component and collapsed explorer reopen control. */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ModelEffortMenus } from './ModelEffortMenus';
import { useModelEffort } from './useModelEffort';

// Mock the useModelEffort hook
vi.mock('./useModelEffort', () => ({
  useModelEffort: vi.fn(),
}));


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

describe('ModelEffortMenus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('offers the model and the effort', () => {
    const mockUseModelEffort = vi.mocked(useModelEffort);
    mockUseModelEffort.mockReturnValue(defaultMockHook);

    render(
      <ModelEffortMenus />
    );

    expect(screen.getByText('GPT-4')).toBeInTheDocument();
    expect(screen.getByText('Balanced')).toBeInTheDocument();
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
      <ModelEffortMenus />
    );

    // Announced, and not hidden at any width
    const error = screen.getByRole('alert');
    expect(error).toHaveTextContent('Could not load configured models');
    expect(error.className).not.toMatch(/(^|\s)hidden(\s|$)/);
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
      <ModelEffortMenus />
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
      <ModelEffortMenus />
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
      <ModelEffortMenus />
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
      <ModelEffortMenus />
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
      <ModelEffortMenus />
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
      <ModelEffortMenus />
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

      render(<ModelEffortMenus />);

      fireEvent.click(screen.getByRole('button', { name: 'Model' }));
      const options = await screen.findAllByRole('option', { name: /GPT-6 Luna|Gemini 4 Neon/ });
      expect(options.map((option) => option.textContent)).toEqual([
        'Codex - GPT-6 Luna',
        'OpenCode Go - GPT-6 Luna (go-gpt-6-luna)',
        'Antigravity - Gemini 4 Neon',
      ]);
    });

    it('shows only the model when closed, with the harness in the tooltip', () => {
      vi.mocked(useModelEffort).mockReturnValue(labelled);

      render(<ModelEffortMenus />);

      const trigger = screen.getByRole('button', { name: 'Model' });
      expect(trigger).toHaveTextContent(/^GPT-6 Luna$/);
      expect(trigger).toHaveAttribute('title', 'OpenCode Go - GPT-6 Luna (go-gpt-6-luna)');
    });

    it('lets a failed change take the tooltip, and a disabled header say why', () => {
      vi.mocked(useModelEffort).mockReturnValue({ ...labelled, uiError: 'Model: gateway down' });
      const { rerender } = render(<ModelEffortMenus />);
      expect(screen.getByRole('button', { name: 'Model' })).toHaveAttribute('title', 'Model: gateway down');

      vi.mocked(useModelEffort).mockReturnValue({ ...labelled, controlsDisabled: true });
      rerender(<ModelEffortMenus />);
      expect(screen.getByRole('button', { name: 'Model' })).toHaveAttribute('title', 'Connect to gateway to change model');
    });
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

      render(<ModelEffortMenus />);

      expect(screen.getByRole('alert')).toHaveTextContent('Model: Runtime selection is owned by this ACP session.');
      fireEvent.click(screen.getByRole('button', { name: 'New chat on Gemini 4 Neon' }));
      expect(startNewChatOnModel).toHaveBeenCalledTimes(1);
    });

    it('shows no offer when there is none', () => {
      vi.mocked(useModelEffort).mockReturnValue(defaultMockHook as unknown as ReturnType<typeof useModelEffort>);
      render(<ModelEffortMenus />);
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

      render(<ModelEffortMenus />);

      expect(screen.getByRole('alertdialog')).toHaveTextContent('Use Antigravity’s native permissions?');
      fireEvent.click(screen.getByRole('button', { name: 'Continue for this chat' }));
      expect(confirmNativePermissions).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(declineNativePermissions).toHaveBeenCalledTimes(1);
    });
  });
});
