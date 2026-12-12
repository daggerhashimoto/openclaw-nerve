import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InputBar, resetInputBarComposerSnapshotForTests } from './InputBar';
import type { SendResult } from './types';

// Use the real history and Tab hooks. A fresh sessions array on every render
// would cancel Tab completion on its own, hiding stale Escape restores.
vi.mock('@/contexts/SessionContext', () => {
  const sessions = [{ label: 'Delta' }];
  return { useSessionContext: () => ({ sessions, currentSession: 'chat' }) };
});
vi.mock('@/contexts/SettingsContext', () => ({ useSettings: () => ({}) }));
vi.mock('@/features/voice/useVoiceInput', () => ({
  useVoiceInput: () => ({ voiceState: 'idle', clearError: vi.fn() }),
}));

function renderComposer() {
  let resolve!: (result: SendResult) => void;
  const pending = new Promise<SendResult>((done) => { resolve = done; });
  const onSend = vi.fn(() => pending);
  render(<InputBar onSend={onSend} isGenerating={false} />);
  const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
  return {
    input,
    onSend,
    type: (value: string) => fireEvent.input(input, { target: { value } }),
    press: (key: string) => fireEvent.keyDown(input, { key }),
    finish: (result: SendResult) => act(async () => { resolve(result); }),
  };
}

const refused = { ok: false, error: 'Not connected' } as const;

describe('composer drafts across sends', () => {
  beforeEach(() => {
    resetInputBarComposerSnapshotForTests();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
  });

  afterEach(() => {
    localStorage.removeItem('nerve-input-history');
    vi.unstubAllGlobals();
  });

  it.each(['ArrowDown', 'Escape'])('keeps the recovered draft on %s after browsing history', async (key) => {
    const { input, type, press, finish } = renderComposer();
    type('retry');
    press('Enter');
    type('Draft');
    press('ArrowUp');
    press('ArrowUp');
    expect(input.value).toBe('retry');
    type('/mo');
    await finish(refused);
    expect(input.value).toBe('retry\n\n/mo');
    press(key);
    expect(input.value).toBe('retry\n\n/mo');
  });

  it.each([
    { status: 'success', result: { ok: true } as const, expected: '' },
    { status: 'refusal', result: refused, expected: 'Delta' },
  ])('does not undo a sent Tab completion on Escape after $status', async ({ result, expected }) => {
    const { input, onSend, type, press, finish } = renderComposer();
    type('De');
    press('Tab');
    expect(input.value).toBe('Delta');
    press('Enter');
    expect(onSend).toHaveBeenCalledOnce();
    await finish(result);
    expect(input.value).toBe(expected);
    press('Escape');
    expect(input.value).toBe(expected);
  });

  it('keeps both drafts on Escape after a Tab completion while a send was pending', async () => {
    const { input, type, press, finish } = renderComposer();
    type('retry');
    press('Enter');
    type('De');
    press('Tab');
    expect(input.value).toBe('Delta');
    await finish(refused);
    press('Escape');
    expect(input.value).toBe('retry\n\nDelta');
  });
});
