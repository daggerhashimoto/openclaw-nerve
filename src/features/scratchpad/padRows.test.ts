import { describe, expect, it } from 'vitest';
import { makeNote } from '@/test/scratchpad-server';
import type { PadState } from './notesStore';
import { noteTime, padRows } from './padRows';

const state = (next: Partial<PadState>): PadState => ({
  status: 'ready', notes: [], outbox: [], edits: {}, busy: {}, problems: {}, savedId: null, ...next,
});
const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id);

describe('padRows', () => {
  it('puts pinned notes first, then the newest, unsent ones included', () => {
    const notes = [
      makeNote({ id: 'old', createdAt: 1 }),
      makeNote({ id: 'new', createdAt: 5 }),
      makeNote({ id: 'pinned', createdAt: 2, pinned: true }),
      makeNote({ id: 'archived', createdAt: 9, archivedAt: 10 }),
    ];
    const outbox = [{ id: 'unsent', text: 'x', createdAt: 4, delivery: 'pending' as const, waiting: true }];
    expect(ids(padRows(state({ notes, outbox }), false, ''))).toEqual(['pinned', 'new', 'unsent', 'old']);
    expect(ids(padRows(state({ notes, outbox }), true, ''))).toEqual(['archived']);
  });

  it('shows a note once while its confirmation is still settling', () => {
    const notes = [makeNote({ id: 'a' })];
    const outbox = [{ id: 'a', text: 'x', createdAt: 4, delivery: 'pending' as const, waiting: false }];
    expect(ids(padRows(state({ notes, outbox }), false, ''))).toEqual(['a']);
  });

  it('finds words whatever their case and accents, Turkish i included', () => {
    const notes = [makeNote({ id: 'a', text: 'İstanbul ılık, café' })];
    for (const query of ['istanbul', 'ILIK', 'ilik', ' Cafe ']) {
      expect(ids(padRows(state({ notes }), false, query))).toEqual(['a']);
    }
    expect(padRows(state({ notes }), false, 'ankara')).toEqual([]);
  });

  it('never hides text that is being edited', () => {
    const notes = [makeNote({ id: 'a', archivedAt: 3 })];
    const edits = { a: { text: 'x', baseText: 'y', version: 1 }, gone: { text: 'x', baseText: 'y', version: 1 } };
    expect(ids(padRows(state({ notes, edits }), false, 'no match'))).toEqual(['gone', 'a']);
  });
});

describe('noteTime', () => {
  const now = new Date(2026, 11, 17, 9, 30).getTime();
  it.each([
    [new Date(2026, 11, 17, 8, 5), '08:05'],
    [new Date(2026, 11, 16, 23, 59), 'Yesterday 23:59'],
    [new Date(2026, 10, 3, 14, 2), '3 Nov 14:02'],
    [new Date(2025, 10, 3, 14, 2), '3 Nov 2025'],
  ])('%s reads %s', (at, text) => {
    expect(noteTime(at.getTime(), now)).toBe(text);
  });
});
