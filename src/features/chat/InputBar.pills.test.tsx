import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { InputBar, resetInputBarComposerSnapshotForTests } from './InputBar';
import { composerDraftFor } from './composerDrafts';

const sessionMock = {
  sessions: [
    { sessionKey: 'agent:ada:main', label: 'Ada' },
    { sessionKey: 'agent:main:main', label: 'Atlas (main)' },
  ],
  identityNames: { ada: 'Ada', bo: 'Bo' },
  agentName: 'Atlas',
  currentSession: 'agent:main:main',
};

vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => sessionMock,
}));

vi.mock('@/features/workspace/hooks/useSkills', () => ({
  useSkills: () => ({ skills: [{ name: 'cached', eligible: true, disabled: false }] }),
}));

vi.mock('@/hooks/useTabCompletion', () => ({
  useTabCompletion: () => ({ handleKeyDown: vi.fn(() => false), reset: vi.fn() }),
}));

vi.mock('@/hooks/useInputHistory', () => ({
  useInputHistory: () => ({
    addToHistory: vi.fn(),
    isNavigating: vi.fn(() => false),
    reset: vi.fn(() => ''),
    navigateUp: vi.fn(() => null),
    navigateDown: vi.fn(() => null),
  }),
}));

vi.mock('@/features/voice/useVoiceInput', () => ({
  useVoiceInput: () => ({
    voiceState: 'idle', isStarting: false, interimTranscript: '', startRecording: vi.fn(),
    stopAndTranscribe: vi.fn(), discardRecording: vi.fn(), wakeWordEnabled: false, toggleWakeWord: vi.fn(), error: null, clearError: vi.fn(),
  }),
}));

vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({ liveTranscriptionPreview: false, sttInputMode: 'browser', sttProvider: 'browser' }),
}));

function type(text: string, caret = text.length) {
  const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
  fireEvent.input(input, { target: { value: text, selectionStart: caret, selectionEnd: caret } });
  return input;
}

describe('InputBar mention pills', () => {
  beforeEach(() => {
    resetInputBarComposerSnapshotForTests();
  });

  it('hides cached main skills until a chat agent resolves', () => {
    const previous = sessionMock.currentSession;
    try {
      sessionMock.currentSession = '';
      render(<InputBar onSend={vi.fn()} />);
      type('$ca');
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    } finally {
      sessionMock.currentSession = previous;
    }
  });

  it('opens the mention menu on @, filters by id and name, and picking one keeps the text around it', async () => {
    render(<InputBar onSend={vi.fn()} />);
    const input = type('hello @ad, how are you?', 'hello @ad'.length);

    const menu = await screen.findByRole('listbox', { name: 'Agent mentions' });
    expect(menu).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('option', { name: '@ada' }));

    expect(input.value).toBe('hello @ada, how are you?');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('replaces the whole token under the caret and keeps the suffix', async () => {
    render(<InputBar onSend={vi.fn()} />);
    const input = type('ping @ada now', 'ping @a'.length);

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.value).toBe('ping @ada now');
    expect(input.selectionStart).toBe('ping @ada '.length);
  });

  it('Enter in the menu picks a mention instead of sending; another Enter sends the raw text', async () => {
    const onSend = vi.fn().mockResolvedValue({ ok: true });
    render(<InputBar onSend={onSend} />);
    const input = type('ask @bo');

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    expect(input.value).toBe('ask @bo ');

    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(onSend.mock.calls[0][0]).toBe('ask @bo');
  });

  it('Escape puts the menu away without touching the draft, and typing brings it back', async () => {
    render(<InputBar onSend={vi.fn()} />);
    const input = type('ask @b');

    expect(await screen.findByRole('listbox', { name: 'Agent mentions' })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(input.value).toBe('ask @b');

    fireEvent.input(input, { target: { value: 'ask @bo', selectionStart: 7, selectionEnd: 7 } });
    expect(await screen.findByRole('listbox', { name: 'Agent mentions' })).toBeInTheDocument();
  });

  it('never reads an email address as a mention', () => {
    render(<InputBar onSend={vi.fn()} />);
    type('write to bo@example.com');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('shows pills for a known mention and a known leading command, and nothing for unknown words', () => {
    const { container } = render(<InputBar onSend={vi.fn()} />);
    type('/status for @ada and @nobody and bo@example.com');

    const pills = [...container.querySelectorAll('.pill')];
    expect(pills.map((pill) => pill.textContent)).toEqual(['/status', '@ada']);
    expect(pills[0]).toHaveClass('pill-command');
    expect(pills[1]).toHaveClass('pill-mention');
  });

  it('follows editing: removing a mention takes its pill away', () => {
    const { container } = render(<InputBar onSend={vi.fn()} />);
    const input = type('hey @ada');

    expect(container.querySelector('.pill-mention')).toBeInTheDocument();
    fireEvent.input(input, { target: { value: 'hey ', selectionStart: 4, selectionEnd: 4 } });
    expect(container.querySelector('.pill-mention')).not.toBeInTheDocument();
  });

  it('keeps pills over a restored draft and sends the raw text', async () => {
    const onSend = vi.fn().mockResolvedValue({ ok: true });
    const room = 'agent:main:main';
    act(() => {
      composerDraftFor(room).update({ text: 'plan with @ada /status' });
    });
    const { container } = render(<InputBar onSend={onSend} />);
    const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;

    expect(input.value).toBe('plan with @ada /status');
    expect([...container.querySelectorAll('.pill')].map((pill) => pill.textContent)).toEqual(['@ada']);

    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(onSend.mock.calls[0][0]).toBe('plan with @ada /status');
  });

  it('leaves the keys of a composition to the input method', () => {
    render(<InputBar onSend={vi.fn()} />);
    const input = type('ask @a');

    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(input.value).toBe('ask @a');
    expect(screen.getByRole('listbox', { name: 'Agent mentions' })).toBeInTheDocument();
  });

  it('keeps Shift+Tab as focus navigation rather than selecting a mention', () => {
    const onSend = vi.fn();
    render(<InputBar onSend={onSend} />);
    const input = type('ask @a');
    fireEvent.keyDown(input, { key: 'Tab', shiftKey: true });
    expect(input.value).toBe('ask @a');
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(input.value).toBe('ask @ada ');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('exposes the keyboard-selected agent to assistive technology', () => {
    render(<InputBar onSend={vi.fn()} />);
    const input = type('@');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    const active = document.getElementById(input.getAttribute('aria-activedescendant')!);
    expect(active).toHaveAttribute('aria-selected', 'true');
    expect(active).toHaveAccessibleName('@ada');
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(input.value).toBe('@ada ');
  });

  it('leaves code references literal and keeps a newly mounted pill background in sync with scrolling', () => {
    const { container } = render(<InputBar onSend={vi.fn()} />);
    type('`@ada`');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(container.querySelector('.pill')).not.toBeInTheDocument();
    const input = type('ask @ada');
    input.scrollTop = 48;
    fireEvent.scroll(input);
    expect(container.querySelector('.pill-mirror')?.scrollTop).toBe(48);
  });

  it('does not name an agent the roster does not have', async () => {
    render(<InputBar onSend={vi.fn()} />);
    type('ask @zz');
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());
  });
});
