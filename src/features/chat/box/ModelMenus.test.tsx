import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UseModelEffortReturn } from '../components/useModelEffort';
import { ModelMenus, ModelNotes } from './ModelMenus';
import type { Column } from './useColumn';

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

function show(model: object = {}, more: { column?: Column; onCommands?: () => void } = {}) {
  const value = { ...defaultMockHook, ...model } as unknown as UseModelEffortReturn;
  const view = (of: UseModelEffortReturn) => <><ModelNotes model={of} /><ModelMenus model={of} column={more.column ?? 'wide'} onCommands={more.onCommands} /></>;
  const { rerender } = render(view(value));
  return { again: (next: object) => rerender(view({ ...value, ...next } as unknown as UseModelEffortReturn)) };
}

const button = (name: RegExp) => screen.getByRole('button', { name });
const open = (name: RegExp) => fireEvent.keyDown(button(name), { key: 'Enter' });

describe('the model and effort menus', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    Element.prototype.scrollIntoView = vi.fn();
    Element.prototype.hasPointerCapture = vi.fn(() => false);
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('says the model and the effort', () => {
    show();
    expect(button(/^Model/)).toHaveTextContent('GPT-4');
    expect(button(/^Effort/)).toHaveTextContent('Balanced');
  });

  it('changes the model from its menu', async () => {
    const handleModelChange = vi.fn();
    show({ handleModelChange });
    open(/^Model/);
    fireEvent.click(await screen.findByRole('option', { name: 'GPT-3.5' }));
    expect(handleModelChange).toHaveBeenCalledWith('gpt-3.5');
  });

  it('changes the effort from its menu', async () => {
    const handleEffortChange = vi.fn();
    show({ handleEffortChange });
    open(/^Effort/);
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Fast' }));
    expect(handleEffortChange).toHaveBeenCalledWith('fast');
  });

  it('says so when the gateway cannot change them', () => {
    show({ modelChangeUnavailable: true, effortChangeUnavailable: true });
    for (const name of [/^Model/, /^Effort/]) {
      expect(button(name)).toBeDisabled();
      expect(button(name)).toHaveAttribute('title', 'Not available on this gateway');
    }
  });

  it('says why nothing can be picked when no models are configured', () => {
    show({ modelOptions: [], selectedModel: '', uiError: 'Could not load configured models' });
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load configured models');
    expect(button(/^Model/)).toBeDisabled();
    expect(button(/^Model/)).toHaveTextContent('No configured models');
  });

  it('shows the effort by its own words, with a capital', () => {
    show({
      selectedEffort: 'thinkingDefault',
      selectedEffortLabel: 'medium',
      effortOptions: [{ value: 'thinkingDefault', label: 'medium (default)' }, { value: 'medium', label: 'medium' }],
    });
    expect(button(/^Effort/)).toHaveTextContent(/^Medium$/);
  });

  it('never shows the raw value of the inherited effort', () => {
    show({ selectedEffort: 'thinkingDefault', selectedEffortLabel: 'Default', effortOptions: [{ value: 'thinkingDefault', label: 'Default' }] });
    expect(button(/^Effort/)).toHaveTextContent(/^Default$/);
  });

  it('says why the effort cannot be picked when the native agent chooses it', () => {
    const reason = 'Antigravity chooses its own effort. OpenClaw offers no effort levels for Gemini 4 Neon.';
    show({ selectedEffort: 'native', selectedEffortLabel: 'Auto', effortOptions: [{ value: 'native', label: 'Auto' }], effortUnavailableReason: reason });
    expect(button(/^Effort/)).toHaveTextContent('Auto');
    expect(button(/^Effort/)).toBeDisabled();
    expect(button(/^Effort/)).toHaveAttribute('title', reason);
    expect(button(/^Model/)).toBeEnabled();
  });

  it('names the primary model, never the bare word primary', async () => {
    show({
      selectedModel: 'primary',
      selectedModelLabel: 'gpt-6-luna',
      modelOptions: [{ value: 'primary', label: 'gpt-6-luna (primary)' }, { value: 'openai-codex/gpt-6-luna', label: 'gpt-6-luna' }],
    });
    expect(button(/^Model/)).toHaveTextContent(/^gpt-6-luna$/);
    open(/^Model/);
    expect(await screen.findByRole('option', { name: 'gpt-6-luna (primary)', selected: true })).toBeVisible();
  });

  it('reads "Primary" when the primary model is not known', () => {
    show({ selectedModel: 'primary', selectedModelLabel: 'Primary', modelOptions: [{ value: 'primary', label: 'Primary' }] });
    expect(button(/^Model/)).toHaveTextContent('Primary');
  });

  describe('models by harness', () => {
    const labelled = {
      selectedModel: 'opencode-go/gpt-6-luna',
      selectedModelLabel: 'OpenCode Go - GPT-6 Luna',
      selectedModelProvider: 'opencode-go',
      selectedModelParts: { harness: 'OpenCode Go', name: 'GPT-6 Luna' },
      selectedModelTitle: 'OpenCode Go - GPT-6 Luna (go-gpt-6-luna)',
      modelOptions: [
        { value: 'primary', label: 'Claude Code - Claude Opus 5.5 (primary)', source: { id: 'anthropic/opus', provider: 'anthropic', providerName: 'Claude Code', label: 'Claude Opus 5.5' } },
        { value: 'openai/gpt-6-luna', label: 'Codex - GPT-6 Luna', source: { id: 'openai/gpt-6-luna', provider: 'openai', providerName: 'Codex', label: 'GPT-6 Luna' } },
        { value: 'opencode-go/gpt-6-luna', label: 'OpenCode Go - GPT-6 Luna (go-gpt-6-luna)', source: { id: 'opencode-go/gpt-6-luna', provider: 'opencode-go', providerName: 'OpenCode Go', label: 'GPT-6 Luna', alias: 'go-gpt-6-luna' } },
        { value: 'acp-antigravity/gemini-4-neon', label: 'Antigravity - Gemini 4 Neon', source: { id: 'acp-antigravity/gemini-4-neon', provider: 'acp-antigravity', providerName: 'Antigravity', label: 'Gemini 4 Neon' } },
      ],
    };

    it('lists every model with its harness and keeps both twins', async () => {
      show(labelled);
      open(/^Model/);
      const options = await screen.findAllByRole('option', { name: /GPT-6 Luna|Gemini 4 Neon/ });
      expect(options[0]).toHaveAccessibleName('Codex - GPT-6 Luna');
      expect(options[1]).toHaveAccessibleName('OpenCode Go - GPT-6 Luna (go-gpt-6-luna)');
      expect(options[1]).toHaveAttribute('aria-selected', 'true');
      expect(options[2]).toHaveAccessibleName('Antigravity - Gemini 4 Neon');
      expect(options[1]).toHaveTextContent(/GPT-6 Luna \(go-gpt-6-luna\).*OpenCode Go/);
      expect(screen.getByRole('option', { name: /Claude Code/ })).toHaveTextContent(/Claude Opus 5.5 \(primary\).*Claude Code/);
    });

    it('filters names, providers and raw ids, including the primary, and clears without picking', async () => {
      const handleModelChange = vi.fn();
      show({ ...labelled, handleModelChange });
      open(/^Model/);
      const search = await screen.findByRole('combobox', { name: 'Search models' });
      expect(search).toHaveFocus();
      fireEvent.change(search, { target: { value: '  LuNA ' } });
      expect(screen.getAllByRole('option')).toHaveLength(2);
      expect(screen.getByRole('option', { selected: true })).toHaveAccessibleName(/OpenCode Go/);
      fireEvent.change(search, { target: { value: 'AcP-ANti' } });
      expect(screen.getByRole('option')).toHaveAccessibleName(/Gemini 4 Neon/);
      fireEvent.change(search, { target: { value: 'anthropic/OPUS' } });
      expect(screen.getByRole('option')).toHaveAccessibleName(/primary/);
      fireEvent.change(search, { target: { value: 'nothing matches' } });
      expect(screen.getByRole('status')).toHaveTextContent('No matching models');
      expect(search).not.toHaveAttribute('aria-activedescendant');
      fireEvent.keyDown(search, { key: 'Enter' });
      fireEvent.click(button(/Clear model search/));
      expect(search).toHaveFocus();
      expect(screen.getAllByRole('option')).toHaveLength(4);
      expect(handleModelChange).not.toHaveBeenCalled();
    });

    it('moves among filtered twins without changing the selection until Enter', async () => {
      const handleModelChange = vi.fn();
      show({ ...labelled, handleModelChange });
      open(/^Model/);
      const search = await screen.findByRole('combobox');
      fireEvent.change(search, { target: { value: 'Luna' } });
      const [first, second] = screen.getAllByRole('option');
      expect(search).toHaveAttribute('aria-activedescendant', first.id);
      fireEvent.keyDown(search, { key: 'ArrowDown' });
      expect(search).toHaveAttribute('aria-activedescendant', second.id);
      fireEvent.keyDown(search, { key: 'ArrowUp' });
      expect(search).toHaveAttribute('aria-activedescendant', first.id);
      fireEvent.keyDown(search, { key: 'Enter', isComposing: true });
      fireEvent.keyDown(search, { key: 'Enter', repeat: true });
      expect(handleModelChange).not.toHaveBeenCalled();
      fireEvent.keyDown(search, { key: 'Enter' });
      expect(handleModelChange).toHaveBeenCalledExactlyOnceWith('openai/gpt-6-luna');
      expect(screen.queryByRole('combobox')).toBeNull();
    });

    it('closes on Escape, returns focus to the opener, and forgets the filter', async () => {
      const handleModelChange = vi.fn();
      show({ ...labelled, handleModelChange }, { column: 'narrow' });
      const trigger = button(/^Model/);
      fireEvent.keyDown(trigger, { key: 'c' });
      const search = await screen.findByRole('combobox');
      expect(search).toHaveValue('c');
      fireEvent.keyDown(search, { key: 'Escape' });
      await waitFor(() => expect(trigger).toHaveFocus());
      expect(handleModelChange).not.toHaveBeenCalled();
      open(/^Model/);
      expect(await screen.findByRole('combobox')).toHaveValue('');
    });

    it('keeps the distinguishing ids visible and selects the right twin on a phone', async () => {
      const handleModelChange = vi.fn();
      const modelOptions = ['first', 'second'].map((provider) => {
        const id = `${provider}/same`;
        return { value: id, label: `Runtime - Twin [${id}]`, source: { id, provider, providerName: 'Runtime', label: 'Twin' } };
      });
      show({ ...labelled, handleModelChange, modelOptions }, { column: 'slim' });
      open(/^More/);
      fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'second/' } });
      const twin = screen.getByRole('option', { name: 'Runtime - Twin [second/same]' });
      expect(twin).toHaveTextContent('Twin [second/same]');
      fireEvent.click(twin);
      expect(handleModelChange).toHaveBeenCalledWith('second/same');
    });

    it('shows only the model when closed, with the harness in the tooltip', () => {
      show(labelled);
      expect(button(/^Model/)).toHaveAccessibleName('Model, GPT-6 Luna');
      expect(button(/^Model/)).toHaveTextContent('GPT-6 Luna');
      expect(button(/^Model/)).toHaveAttribute('title', 'OpenCode Go - GPT-6 Luna (go-gpt-6-luna)');
    });

    it('lets a failed change take the tooltip, and says why nothing works without a gateway', () => {
      const { again } = show({ ...labelled, uiError: 'Model: gateway down' });
      expect(button(/^Model/)).toHaveAttribute('title', 'Model: gateway down');
      again({ uiError: null, controlsDisabled: true });
      expect(button(/^Model/)).toHaveAttribute('title', 'Connect to gateway to change model');
    });
  });

  describe('in a narrow column', () => {
    it('puts Commands behind three dots', async () => {
      const onCommands = vi.fn();
      show({}, { column: 'narrow', onCommands });
      open(/^More/);
      fireEvent.click(await screen.findByRole('menuitem', { name: /Commands/ }));
      expect(onCommands).toHaveBeenCalledOnce();
    });

    it('puts the effort there too', async () => {
      const handleEffortChange = vi.fn();
      show({ handleEffortChange }, { column: 'narrow' });
      expect(button(/^Model/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Effort/ })).toBeNull();
      open(/^More/);
      fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Fast' }));
      expect(handleEffortChange).toHaveBeenCalledWith('fast');
    });

    it('keeps focus in the phone effort group when moving with arrow keys', async () => {
      const handleEffortChange = vi.fn();
      show({ handleEffortChange }, { column: 'slim' });
      open(/^More/);
      const balanced = await screen.findByRole('radio', { name: 'Balanced' });
      balanced.focus();
      fireEvent.keyDown(balanced, { key: 'ArrowLeft' });
      expect(handleEffortChange).toHaveBeenCalledWith('fast');
      expect(screen.getByRole('radio', { name: 'Fast' })).toHaveFocus();
    });

    it('keeps commands and effort available alongside model search on a phone', async () => {
      const handleEffortChange = vi.fn();
      const onCommands = vi.fn();
      show({ handleEffortChange }, { column: 'slim', onCommands });
      open(/^More/);
      expect(await screen.findByRole('combobox')).toHaveFocus();
      expect(screen.getByRole('radio', { name: 'Balanced' })).toBeChecked();
      fireEvent.click(screen.getByRole('radio', { name: 'Fast' }));
      expect(handleEffortChange).toHaveBeenCalledWith('fast');
      fireEvent.click(screen.getByRole('button', { name: 'Commands' }));
      expect(onCommands).toHaveBeenCalledOnce();
    });

    it('takes the model along on a phone', async () => {
      const handleModelChange = vi.fn();
      show({ handleModelChange }, { column: 'slim' });
      expect(screen.queryByRole('button', { name: /^Model/ })).toBeNull();
      open(/^More/);
      fireEvent.click(await screen.findByRole('option', { name: 'GPT-3.5' }));
      expect(handleModelChange).toHaveBeenCalledWith('gpt-3.5');
    });
  });

  describe('native-agent models', () => {
    it('offers a new chat on a model this chat cannot switch to', () => {
      const startNewChatOnModel = vi.fn();
      show({
        uiError: 'Model: Runtime selection is owned by this ACP session.',
        newChatOffer: { model: 'acp-antigravity/gemini-4-neon', name: 'Gemini 4 Neon' },
        startNewChatOnModel,
      });
      expect(screen.getByRole('alert')).toHaveTextContent('Model: Runtime selection is owned by this ACP session.');
      fireEvent.click(button(/^New chat on Gemini 4 Neon$/));
      expect(startNewChatOnModel).toHaveBeenCalledOnce();
    });

    it('shows no offer when there is none', () => {
      show();
      expect(screen.queryByTestId('chat-new-chat-on-model')).toBeNull();
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });

    it('asks before moving the chat to the native agent’s own permissions', () => {
      const confirmNativePermissions = vi.fn();
      const declineNativePermissions = vi.fn();
      show({
        nativePermissionsPrompt: {
          title: 'Use Antigravity’s native permissions?',
          message: 'Antigravity can’t enforce this session’s current execution permissions.',
          confirmLabel: 'Continue for this chat',
        },
        confirmNativePermissions,
        declineNativePermissions,
      });
      expect(screen.getByRole('alertdialog')).toHaveTextContent('Use Antigravity’s native permissions?');
      fireEvent.click(button(/^Continue for this chat$/));
      expect(confirmNativePermissions).toHaveBeenCalledOnce();
      fireEvent.click(button(/^Cancel$/));
      expect(declineNativePermissions).toHaveBeenCalledOnce();
    });
  });
});
