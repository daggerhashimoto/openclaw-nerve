import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it } from 'vitest';
import type { ChatMsg } from '../types';
import { buildTurns } from './turns';
import { isPinned, useMessagePins } from './useMessagePins';

const ROOM = 'agent:ada:main';
const KEY = `nerve:message-pins:${ROOM}`;
const row = (id: string, more: Partial<ChatMsg> = {}): ChatMsg => ({ msgId: id, role: 'user', rawText: id, html: id, timestamp: new Date(1000), ...more });
const rows = [row('h-1'), row('h-2')];
const turns = buildTurns(rows);
const stored = () => JSON.parse(localStorage.getItem(KEY) ?? '[]') as string[];
/** One window on the chat. The other one hears of a change from the browser. */
const open = (list: ChatMsg[] = rows) => renderHook(({ messages }) => useMessagePins(ROOM, messages), { initialProps: { messages: list } }).result;
const tell = (key: string | null = KEY) => act(() => { window.dispatchEvent(new StorageEvent('storage', { key })); });

beforeEach(() => localStorage.clear());

it('keeps the pins of two windows on the same chat, also when neither has heard of the other', () => {
  const one = open();
  const two = open();
  act(() => one.current.toggle(turns[0]));
  act(() => two.current.toggle(turns[1]));
  expect(stored()).toHaveLength(2);
  act(() => one.current.toggle(turns[0]));
  expect(stored()).toHaveLength(1);
  expect(isPinned(turns[1], one.current.keys)).toBe(true);
});

it('shows what another window pinned as soon as it did', () => {
  const one = open();
  const two = open();
  act(() => one.current.toggle(turns[0]));
  expect(isPinned(turns[0], two.current.keys)).toBe(false);
  tell('something-else');
  expect(isPinned(turns[0], two.current.keys)).toBe(false);
  tell();
  expect(isPinned(turns[0], two.current.keys)).toBe(true);
  localStorage.clear();
  tell(null);
  expect(isPinned(turns[0], two.current.keys)).toBe(false);
});

it('pins and lets go again, and leaves nothing behind', () => {
  const pins = open();
  act(() => pins.current.toggle(turns[0]));
  act(() => pins.current.toggle(turns[0]));
  expect(localStorage.getItem(KEY)).toBeNull();
});
