import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { createComposer, createExpandedStore, createLaterMenuStore, focusNavItem } from './triage';

describe('the one open field', () => {
  it('closes the other as it opens, and keeps the words of both', () => {
    const composer = createComposer();
    composer.open('a', 'reply');
    composer.setDraft('a', 'reply', 'Half a sentence');
    composer.open('b', 'note');
    expect([composer.isOpen('a', 'reply'), composer.isOpen('b', 'note')]).toEqual([false, true]);
    expect(composer.draft('a', 'reply')).toBe('Half a sentence');
  });

  it('gives the focus back to what opened it, or to its item when that is hidden by then', () => {
    const fallback = vi.fn();
    const composer = createComposer(fallback);
    const view = render(<div><button>Reply</button></div>);
    const button = screen.getByRole('button', { name: 'Reply' });
    composer.open('decision', 'reply', button);
    composer.close('decision', 'reply');
    expect(button).toHaveFocus();
    expect(fallback).not.toHaveBeenCalled();

    composer.open('decision', 'reply', button);
    view.rerender(<div hidden><button>Reply</button></div>);
    composer.close('decision', 'reply');
    expect(fallback).toHaveBeenCalledWith('decision');
  });
});

describe('what is open on the board', () => {
  it('tells only the rows it concerns', () => {
    const expanded = createExpandedStore();
    const a = vi.fn();
    const b = vi.fn();
    expanded.subscribeKey('a', a);
    expanded.subscribeKey('b', b);
    expect(expanded.toggle('a')).toBe(true);
    expect(expanded.addAll(['a', 'b'])).toBe(true);
    expect([a.mock.calls.length, b.mock.calls.length]).toEqual([1, 1]);
    expect(expanded.addAll(['a', 'b'])).toBe(false);
  });

  it('has one Later menu at a time', () => {
    const later = createLaterMenuStore();
    later.setOpen('a', true);
    later.setOpen('b', true);
    expect([later.isOpen('a'), later.isOpen('b')]).toEqual([false, true]);
    // A menu that closes after another has opened leaves that one alone
    later.setOpen('a', false);
    expect(later.isOpen('b')).toBe(true);
  });
});

describe('the focus on an item', () => {
  it('goes to its head, whatever its key holds', () => {
    render(<div data-nav-key={'tasks:"x":review'}><button data-nav-head="">Open</button></div>);
    expect(focusNavItem(document, 'tasks:"x":review')).toBe(true);
    expect(screen.getByRole('button')).toHaveFocus();
    expect(focusNavItem(document, 'gone')).toBe(false);
  });
});
