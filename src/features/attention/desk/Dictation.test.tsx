import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Dictation } from './Dictation';

const voice = vi.fn();
const calling = vi.fn(() => false);
vi.mock('@/contexts/SettingsContext', () => ({ useSettings: () => ({ sttProvider: 'openai', sttInputMode: 'browser' }) }));
vi.mock('@/features/voice/useVoiceLanguage', () => ({ useVoiceLanguage: () => ({ language: 'en', phrasesVersion: 1 }) }));
vi.mock('@/features/voice/useVoiceInput', () => ({ useVoiceInput: (...args: unknown[]) => voice(...args) }));
vi.mock('@/features/voice-call/voiceCallActive', () => ({ isVoiceCallActive: () => calling(), subscribeVoiceCallActive: () => () => {} }));

const start = vi.fn();
const stop = vi.fn();
const discard = vi.fn();
const state = (over = {}) => voice.mockReturnValue({ voiceState: 'idle', isStarting: false, startRecording: start, stopAndTranscribe: stop, discardRecording: discard, error: null, ...over });
const onText = vi.fn();
const onError = vi.fn();
const show = (disabled = false) => render(<Dictation onText={onText} onError={onError} agentName="Forge" room="agent:forge:main" disabled={disabled} />);

beforeEach(() => {
  vi.clearAllMocks();
  calling.mockReturnValue(false);
  state();
});

describe('the microphone of the box', () => {
  it('starts, and what is said lands in the box of its chat', () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Dictate' }));
    expect(start).toHaveBeenCalled();
    const [hear, name, , , , room] = voice.mock.calls[0];
    expect([hear, name, room]).toEqual([onText, 'Forge', 'agent:forge:main']);
  });

  it('stops to be written down, or is thrown away', () => {
    state({ voiceState: 'recording' });
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Stop dictating' }));
    expect(stop).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Discard what was said' }));
    expect(discard).toHaveBeenCalled();
  });

  it('rests while words are written down, while a call has it, and where nobody can be asked', () => {
    state({ voiceState: 'transcribing' });
    const { unmount } = show();
    expect(screen.getByRole('button', { name: 'Transcribing' })).toBeDisabled();
    unmount();
    state();
    calling.mockReturnValue(true);
    const second = show();
    expect(screen.getByRole('button', { name: 'The microphone is in use by a call' })).toBeDisabled();
    second.unmount();
    calling.mockReturnValue(false);
    show(true);
    expect(screen.getByRole('button', { name: 'Dictate' })).toBeDisabled();
  });

  it('hands on why it could not hear', () => {
    state({ error: 'The microphone is not allowed' });
    show();
    expect(onError).toHaveBeenLastCalledWith('The microphone is not allowed');
  });
});
