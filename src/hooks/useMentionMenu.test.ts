import { act, renderHook } from '@testing-library/react';
import type { KeyboardEvent } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { useMentionMenu } from './useMentionMenu';

const agents = [{ id: 'ada', name: 'Ada' }];

function field(text: string, caret: number, caretEnd = caret) {
  return { text, caret, caretEnd };
}

function press(key: string) {
  const event = { key, preventDefault: vi.fn(), metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };
  return event as unknown as KeyboardEvent<HTMLTextAreaElement> & { preventDefault: ReturnType<typeof vi.fn> };
}

function menu(selection = field('ask @ada now', 7)) {
  return renderHook(() => useMentionMenu({ agents, read: () => selection, apply: () => {} }));
}

describe('mention menu keys', () => {
  it('dismisses on Escape even while the field holds a selection', () => {
    const { result } = menu(field('ask @ada now', 7, 11));
    const event = press('Escape');
    act(() => {
      expect(result.current.handleKeyDown(event)).toBe(true);
    });
    expect(event.preventDefault).toHaveBeenCalled();
  });

  it('leaves Tab and Enter to the field while the field holds a selection', () => {
    const { result } = menu(field('ask @ada now', 7, 11));
    for (const key of ['Tab', 'Enter']) {
      const event = press(key);
      act(() => {
        expect(result.current.handleKeyDown(event)).toBe(false);
      });
      expect(event.preventDefault).not.toHaveBeenCalled();
    }
  });

  it('completes at a lone caret', () => {
    const { result } = menu(field('ask @ada now', 7));
    const event = press('Tab');
    act(() => {
      expect(result.current.handleKeyDown(event)).toBe(true);
    });
    expect(event.preventDefault).toHaveBeenCalled();
  });
});
