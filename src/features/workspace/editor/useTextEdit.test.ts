import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetTextDrafts, setTextDraft, textDraftOf } from './textDrafts';
import { SAVED_MS, useTextEdit, type WriteResult } from './useTextEdit';

const KIND = 'config-editor:soul';
const SOUL = 'One.\nTwo.\nThree.\n';

/** A file that others can write to, and an edit of it. */
function open(text: string | null = SOUL, { json = false } = {}) {
  const writes: string[] = [];
  let answer: (text: string) => WriteResult & { stored?: string } = () => ({ result: 'saved' });
  let hold: Promise<void> | null = null;
  const seen: (string | null)[] = [];
  let closed = false;
  const view = renderHook(({ now }: { now: string | null }) => {
    const edit = useTextEdit({
      kind: KIND, agentId: 'alpha', now, json,
      write: async (sent, _madeFrom, onWritten) => {
        writes.push(sent);
        await hold;
        const { stored, ...result } = answer(sent);
        if (result.result === 'saved') {
          onWritten(stored ?? sent);
          if (!closed) view.rerender({ now: stored ?? sent });
        }
        return result as WriteResult;
      },
    });
    seen.push(edit.text);
    return edit;
  }, { initialProps: { now: text } });
  return {
    ...view, writes, seen,
    unmount: () => { closed = true; view.unmount(); },
    edit: () => view.result.current,
    type: (typed: string) => act(() => view.result.current.type(typed)),
    onDisk: (now: string | null) => view.rerender({ now }),
    answers: (next: typeof answer) => { answer = next; },
    holdSaves: () => { let go!: () => void; hold = new Promise((resolve) => { go = resolve; }); return go; },
    save: () => act(async () => { await view.result.current.save(); }),
  };
}

describe('useTextEdit', () => {
  beforeEach(() => {
    localStorage.clear();
    resetTextDrafts();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('shows what is there, also when that changes, as long as nothing was typed', () => {
    const { edit, onDisk } = open('');
    expect(edit()).toMatchObject({ text: '', dirty: false, notice: null });
    onDisk('Agent wrote this.');
    expect(edit()).toMatchObject({ text: 'Agent wrote this.', dirty: false, notice: null });
  });

  it('counts the lines a save would change, and lets typing that was undone go', () => {
    const { edit, type } = open();
    type('One.\n2.\nThree.\nFour.\n');
    expect(edit()).toMatchObject({ dirty: true, changes: { lines: [2, 4], count: 2 } });
    expect(textDraftOf(KIND, 'alpha')).toEqual({ text: 'One.\n2.\nThree.\nFour.\n', base: SOUL });
    type(SOUL);
    expect(edit()).toMatchObject({ dirty: false, changes: { count: 0 } });
    expect(textDraftOf(KIND, 'alpha')).toBeNull();
  });

  it('keeps the line ends of the file', async () => {
    const { type, save, writes } = open('One.\r\nTwo.\r\n');
    type('One.\n2.\n');
    await save();
    expect(writes).toEqual(['One.\r\n2.\r\n']);
  });

  describe('when it changed underneath', () => {
    const disk = 'One, and a word.\nTwo.\nThree.\n';

    it('says so and saves nothing', async () => {
      const { edit, type, onDisk, save, writes } = open();
      type('One.\nTwo.\n3.\n');
      onDisk(disk);
      expect(edit().notice).toMatchObject({ clash: false, lines: [{ number: 1 }] });
      expect(edit().text).toBe('One.\nTwo.\n3.\n');
      await save();
      expect(writes).toEqual([]);
    });

    it('puts both changes in the editor with Keep both, still unsaved', async () => {
      const { edit, type, onDisk, save, writes } = open();
      type('One.\nTwo.\n3.\n');
      onDisk(disk);
      act(() => edit().keepBoth());
      expect(edit()).toMatchObject({ text: 'One, and a word.\nTwo.\n3.\n', dirty: true, notice: null, changes: { lines: [3], count: 1 } });
      await save();
      expect(writes).toEqual(['One, and a word.\nTwo.\n3.\n']);
    });

    it('cannot keep both when the same line changed, and loses nothing until somebody chose', () => {
      const { edit, type, onDisk } = open();
      type('Mine.\nTwo.\nThree.\n');
      onDisk(disk);
      expect(edit().notice?.clash).toBe(true);
      act(() => edit().keepBoth());
      expect(edit().text).toBe('Mine.\nTwo.\nThree.\n');
      expect(edit().notice).not.toBeNull();
    });

    it('goes on with mine, over that version and no later one', async () => {
      const { edit, type, onDisk, save, writes } = open();
      type('Mine.\nTwo.\nThree.\n');
      onDisk(disk);
      act(() => edit().keepMine());
      expect(edit()).toMatchObject({ text: 'Mine.\nTwo.\nThree.\n', notice: null, dirty: true });
      onDisk('One again.\nTwo.\nThree.\n');
      expect(edit().notice).not.toBeNull();
      await save();
      expect(writes).toEqual([]);
      act(() => edit().keepMine());
      await save();
      expect(writes).toEqual(['Mine.\nTwo.\nThree.\n']);
    });

    it('takes the new version, and gives the text back', () => {
      const { edit, type, onDisk } = open();
      type('Mine.\nTwo.\nThree.\n');
      onDisk(disk);
      let undo!: () => void;
      act(() => { undo = edit().takeNew(); });
      expect(edit()).toMatchObject({ text: disk, dirty: false, notice: null });
      act(() => undo());
      expect(edit()).toMatchObject({ text: 'Mine.\nTwo.\nThree.\n', dirty: true });
      expect(edit().notice).not.toBeNull();
    });

    it('has nothing to ask when it reads there what was typed here', () => {
      const { edit, type, onDisk } = open();
      type(disk);
      onDisk(disk);
      expect(edit()).toMatchObject({ dirty: false, notice: null });
      expect(textDraftOf(KIND, 'alpha')).toBeNull();
    });

    it('asks about a draft that does not say what it was made from, and never offers to keep both', () => {
      setTextDraft(KIND, 'alpha', { text: 'Typed long ago.' });
      const { edit } = open();
      expect(edit()).toMatchObject({ baseUnknown: true, notice: { clash: true } });
      expect(edit().notice!.lines.length).toBeGreaterThan(0);
      act(() => edit().keepMine());
      expect(edit()).toMatchObject({ baseUnknown: false, notice: null, text: 'Typed long ago.' });
    });
  });

  describe('a save', () => {
    it('says Saved for a moment', async () => {
      vi.useFakeTimers();
      const { edit, type, save } = open();
      type('Mine.\n');
      await save();
      expect(edit()).toMatchObject({ dirty: false, justSaved: true });
      act(() => { vi.advanceTimersByTime(SAVED_MS); });
      expect(edit().justSaved).toBe(false);
    });

    it('never shows the old text in between', async () => {
      const { seen, type, save } = open();
      type('Mine.\n');
      seen.length = 0;
      await save();
      expect(new Set(seen)).toEqual(new Set(['Mine.\n']));
    });

    it('keeps what is typed while it runs, as an edit of what was saved', async () => {
      const { edit, type, holdSaves } = open();
      const go = holdSaves();
      type('Mine.\n');
      let done!: Promise<void>;
      act(() => { done = edit().save(); });
      expect(edit().saving).toBe(true);
      type('Mine.\nAnd more.\n');
      await act(async () => { go(); await done; });
      expect(edit()).toMatchObject({ text: 'Mine.\nAnd more.\n', dirty: true, notice: null, saving: false, justSaved: false });
      expect(textDraftOf(KIND, 'alpha')).toEqual({ text: 'Mine.\nAnd more.\n', base: 'Mine.\n' });
    });

    it('goes on from the form the other side stored', async () => {
      const { edit, type, holdSaves, answers } = open();
      answers((sent) => ({ result: 'saved', stored: `Kept by the gateway.\n${sent}` }));
      const go = holdSaves();
      type('Mine.\n');
      let done!: Promise<void>;
      act(() => { done = edit().save(); });
      type('Mine.\nAnd more.\n');
      await act(async () => { go(); await done; });
      expect(edit()).toMatchObject({ text: 'Kept by the gateway.\nMine.\nAnd more.\n', notice: null, changes: { count: 1 } });
    });

    it('does not bring a saved edit back when nobody was there for the answer', async () => {
      const { edit, type, holdSaves, unmount } = open();
      const go = holdSaves();
      type('Mine.\n');
      let done!: Promise<void>;
      act(() => { done = edit().save(); });
      unmount();
      go();
      await done;
      expect(textDraftOf(KIND, 'alpha')).toBeNull();
    });

    it('keeps the text and says why when it failed, until something is typed', async () => {
      const { edit, type, save, answers } = open();
      answers(() => ({ result: 'failed', reason: 'The disk is full.' }));
      type('Mine.\n');
      await save();
      expect(edit()).toMatchObject({ text: 'Mine.\n', dirty: true, failure: 'The disk is full.' });
      type('Mine!\n');
      expect(edit().failure).toBeNull();
    });

    it('waits for text that is JSON', async () => {
      const { edit, type, save, writes } = open('{}', { json: true });
      expect(edit().problem).toBeNull();
      type('{\n  "a": 1,\n}');
      expect(edit().problem).toMatchObject({ line: 3 });
      await save();
      type('{\n  "a": 1\n}');
      await save();
      expect(writes).toEqual(['{\n  "a": 1\n}']);
    });
  });
});
