import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { buildTurns, type Turn } from '../transcript/turns';
import type { ChatMsg } from '../types';
import { Prompts, type PromptsProps } from './Prompts';

const said = (role: 'user' | 'assistant', text: string, minute: number): ChatMsg => ({
  msgId: `m${minute}`, role, html: text, rawText: text, timestamp: new Date(2030, 0, 1, 9, minute),
});
const TURNS = buildTurns([
  said('user', 'Water the plants', 1), said('assistant', 'Done.', 2),
  said('user', 'Now the garden', 10), said('assistant', 'Also done.', 11),
]);

function open(more: Partial<PromptsProps> = {}) {
  const onGo = vi.fn<(turn: Turn) => void>();
  render(<Prompts turns={TURNS} pinned={new Set()} onGo={onGo} {...more} />);
  fireEvent.keyDown(screen.getByRole('button', { name: 'Prompts and pins' }), { key: 'Enter' });
  return onGo;
}
const items = () => screen.getAllByRole('menuitem').map((item) => item.textContent);

describe('the list behind Prompts', () => {
  it('lists what was asked, the latest first, and goes there', () => {
    const onGo = open();
    expect(items()).toEqual(['Now the garden09:10', 'Water the plants09:01']);
    fireEvent.click(screen.getByRole('menuitem', { name: /Water the plants/ }));
    expect(onGo).toHaveBeenCalledWith(TURNS[0]);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('puts the pinned ones first', () => {
    open({ pinned: new Set([TURNS[0].key]) });
    expect(screen.getByText('Pinned')).toBeInTheDocument();
    expect(items()).toEqual(['Water the plants09:01', 'Now the garden09:10', 'Water the plants09:01']);
  });

  it('loads earlier messages and stays open, and says when nothing was asked', () => {
    const onOlder = vi.fn();
    open({ turns: [], onOlder });
    expect(screen.getByText('Nothing was asked here yet')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Load earlier messages' }));
    expect(onOlder).toHaveBeenCalledOnce();
    expect(screen.getByRole('menu')).toBeInTheDocument();
  });
});
