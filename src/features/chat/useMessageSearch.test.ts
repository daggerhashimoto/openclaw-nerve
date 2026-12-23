/** useMessageSearch: which messages a chat search finds. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useMessageSearch, holdsQuery } from './useMessageSearch';
import type { ChatMsg } from './types';

const CALL = '**tool:** `read`\n```json\n{\n  "path": "memory/2026-11-15.md"\n}\n```';

function msg(overrides: Partial<ChatMsg>): ChatMsg {
  return { role: 'user', html: '', rawText: '', timestamp: new Date(0), ...overrides };
}

function search(messages: ChatMsg[], query: string) {
  const { result } = renderHook(() => useMessageSearch(messages));
  act(() => result.current.setQuery(query));
  return result.current.matches.map((match) => match.messageIndex);
}

describe('useMessageSearch', () => {
  it('finds a message by its text, ignoring case', () => {
    expect(search([msg({ rawText: 'Hello there' }), msg({ rawText: 'other' })], 'HELLO')).toEqual([0]);
  });

  it('does not look in what the gateway put around a prompt', () => {
    const cron = msg({ rawText: '[cron:abc-1 Morning check] Look at the inbox.\nCurrent time: Monday, May 20, 2026\nReference UTC: x\n\nUse the message tool.' });
    expect(search([cron], 'inbox')).toEqual([0]);
    expect(search([cron], 'message tool')).toEqual([]);
  });

  it('finds a tool row by the text of its result', () => {
    const messages = [
      msg({ rawText: 'hi' }),
      msg({ role: 'tool', rawText: CALL, toolResult: 'Optional file not found: needle.md.' }),
    ];

    expect(search(messages, 'needle')).toEqual([1]);
  });

  it('finds a tool group by the result of one of its entries', () => {
    const group = msg({
      role: 'tool',
      rawText: 'running command\nreading 2026-11-15.md',
      toolGroup: [
        { html: 'running command', rawText: '**tool:** `exec`', preview: 'running command' },
        { html: 'reading 2026-11-15.md', rawText: CALL, preview: 'reading 2026-11-15.md', result: 'line with the needle in it' },
      ],
    });

    expect(search([msg({ rawText: 'hi' }), group], 'needle')).toEqual([1]);
  });

  it('finds what a call was given and what it wrote, and none of the names its arguments have', () => {
    const edit = '**tool:** `edit`\n```json\n{\n  "path": "a.ts",\n  "oldText": "before it",\n  "newText": "after it"\n}\n```';
    const run = '**tool:** `exec`\n```json\n{\n  "command": "git status && rm -rf ./cache"\n}\n```';
    const rows = [msg({ role: 'tool', rawText: edit }), msg({ role: 'tool', rawText: run })];
    expect(search(rows, 'before it')).toHaveLength(1);
    expect(search(rows, 'after it')).toHaveLength(1);
    expect(search(rows, 'rm -rf ./cache')).toHaveLength(1);
    expect(search(rows, 'newText')).toEqual([]);
  });

  it('does not find a tool row on text that is in neither its call nor its result', () => {
    expect(search([msg({ role: 'tool', rawText: CALL, toolResult: 'nothing here' })], 'needle')).toEqual([]);
  });
});

describe('useMessageSearch over rows held above the screen', () => {
  const rows = [msg({ rawText: 'needle one' }), msg({ rawText: 'hi' }), msg({ rawText: 'needle two' }), msg({ rawText: 'needle three' })];

  function current(firstShown: number, query: string) {
    const { result } = renderHook(() => useMessageSearch(rows, firstShown));
    act(() => result.current.setQuery(query));
    return result.current.currentMatch?.messageIndex;
  }

  it('starts on the first match on screen', () => {
    expect(current(2, 'needle')).toBe(2);
    expect(current(0, 'needle')).toBe(0);
  });

  it('starts on the newest match above the screen when none is on it', () => {
    expect(current(1, 'one')).toBe(0);
    expect(current(4, 'needle')).toBe(3);
  });
});

describe('useMessageSearch as rows change under a query', () => {
  it('stays on the same message when an older page brings a match above it', () => {
    const hidden = msg({ msgId: 'h', rawText: 'needle above' });
    const visible = msg({ msgId: 'v', rawText: 'needle on screen' });
    const { result, rerender } = renderHook(({ rows, firstShown }) => useMessageSearch(rows, firstShown), {
      initialProps: { rows: [hidden, visible], firstShown: 1 },
    });
    act(() => result.current.setQuery('needle'));
    expect(result.current.currentMatch?.message).toBe(visible);

    const paged = msg({ msgId: 'p', rawText: 'needle from a page' });
    rerender({ rows: [paged, hidden, visible], firstShown: 2 });

    expect(result.current.currentMatch?.message).toBe(visible);
    expect(result.current.currentMatchIndex).toBe(2);
    // Navigation goes on from there
    act(() => result.current.prevMatch());
    expect(result.current.currentMatch?.message).toBe(hidden);
  });

  it('stays on the match it lands on when matches arrive for a query that had none', () => {
    const other = msg({ msgId: 'o', rawText: 'nothing here' });
    const { result, rerender } = renderHook(({ rows, firstShown }) => useMessageSearch(rows, firstShown), {
      initialProps: { rows: [other], firstShown: 0 },
    });
    act(() => result.current.setQuery('needle'));
    expect(result.current.currentMatch).toBeNull();

    const hidden = msg({ msgId: 'h', rawText: 'needle one' });
    const visible = msg({ msgId: 'v', rawText: 'needle two' });
    rerender({ rows: [hidden, visible, other], firstShown: 2 });
    const landed = result.current.currentMatch?.message;
    expect(landed).toBe(hidden);

    const paged = msg({ msgId: 'p', rawText: 'needle from a page' });
    rerender({ rows: [paged, hidden, visible, other], firstShown: 3 });

    expect(result.current.currentMatch?.message).toBe(landed);
  });
});

describe('holdsQuery', () => {
  it('holds a query in the message text or in a result, ignoring case, and never an empty one', () => {
    expect(holdsQuery(msg({ rawText: 'Hello there' }), 'HELLO')).toBe(true);
    expect(holdsQuery(msg({ role: 'tool', rawText: CALL, toolResult: 'a needle here' }), 'needle')).toBe(true);
    expect(holdsQuery(msg({ rawText: 'Hello there' }), 'needle')).toBe(false);
    expect(holdsQuery(msg({ rawText: 'Hello there' }), '  ')).toBe(false);
  });
});

describe('useMessageSearch settled query', () => {
  const rows = [msg({ rawText: 'needle one' })];

  afterEach(() => {
    vi.useRealTimers();
  });

  it('follows the query once typing pauses, while the matches follow every key', () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useMessageSearch(rows));

    act(() => result.current.setQuery('ne'));
    act(() => { vi.advanceTimersByTime(100); });
    act(() => result.current.setQuery('need'));
    expect(result.current.query).toBe('need');
    expect(result.current.matchCount).toBe(1);
    expect(result.current.settledQuery).toBe('');

    // A key restarts the wait
    act(() => { vi.advanceTimersByTime(100); });
    expect(result.current.settledQuery).toBe('');
    act(() => { vi.advanceTimersByTime(100); });
    expect(result.current.settledQuery).toBe('need');
  });

  it('drops at once when the query is emptied, cleared or the search closed', () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useMessageSearch(rows));
    const settle = (query: string) => {
      act(() => result.current.setQuery(query));
      act(() => { vi.advanceTimersByTime(200); });
    };

    settle('needle');
    act(() => result.current.setQuery(''));
    expect(result.current.settledQuery).toBe('');

    settle('needle');
    act(() => result.current.clear());
    expect(result.current.settledQuery).toBe('');

    settle('needle');
    act(() => result.current.close());
    expect(result.current.settledQuery).toBe('');

    // A key typed after that does not meet the old query while it waits
    act(() => result.current.setQuery('n'));
    expect(result.current.settledQuery).toBe('');
  });
});
