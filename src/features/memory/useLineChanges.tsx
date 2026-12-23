/**
 * What happens to the open line and to a new memory: saving, forgetting with a way back, and what is said
 * when the line changed underneath. The words themselves are in `memoryDrafts.ts`, the file in
 * `agentNotes.ts`.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { loadReason, usePanel } from '@/features/workspace/panel';
import { notesOf } from './agentNotes';
import { newMemories, openLines, useOpenPlace, type OpenPlace } from './memoryDrafts';
import type { Memories } from './useMemories';
import type { NotesFileName, NotesWrite } from './notesApi';
import { lineLeftBy, oneLine, planChange, planUndo, type LineAddress, type NotesUndo } from './notesEdit';
import { parseNotes } from './notesFile';
import { boxPlaceIn, lineKey, placeOfLine } from './notesView';

const CHANGED = 'This line changed while you were editing.';
/** How long a line that was just written stays lit. */
export const FRESH_MS = 1800;

/** By the keyboard, the focus goes along. A press on a button by Enter or Space is a click without a pointer. */
const byKeyboard = (event?: { detail: number }) => event?.detail === 0;

function textOf(agentId: string, file: NotesFileName): string | null {
  const { notes } = notesOf(agentId);
  return file === null ? notes?.memory ?? null : notes?.days.find((day) => day.file === file)?.content ?? null;
}

/** A line to go to, or the part of the page it is or was in, or a day. */
export interface Goal {
  key: string | null;
  part?: string | null;
  day?: string;
  focus?: boolean;
  scroll?: ScrollLogicalPosition;
}

interface LineChangesOptions {
  agentId: string;
  memories: Memories;
  /** Goes to a line as soon as it is on the page. */
  goTo: (goal: Goal) => void;
  /** Where to go when the open line goes away: the one below it, else the one above. */
  besideBox: () => Goal | null;
  /** The form at the top opens now, with words that lost their place. */
  onForm: () => void;
}

export function useLineChanges({ agentId, memories, goTo, besideBox, onForm }: LineChangesOptions) {
  const { tell } = usePanel();
  const { save, add } = memories;
  const place = useOpenPlace(agentId);
  const [trouble, setTrouble] = useState<{ place: OpenPlace; words: ReactNode } | null>(null);
  const [newTrouble, setNewTrouble] = useState<{ agentId: string; words: ReactNode } | null>(null);
  const [saving, setSaving] = useState<{ agentId: string; what: 'line' | 'new' } | null>(null);
  const busy = useRef(false);
  /** The box that somebody just opened. One that comes back with a draft leaves the focus where it is. */
  const opened = useRef<OpenPlace | null>(null);
  const takesFocus = useCallback(() => {
    const own = opened.current !== null && opened.current === openLines.of(agentId)?.place;
    opened.current = null;
    return own;
  }, [agentId]);
  const shown = useRef(agentId);
  useEffect(() => { shown.current = agentId; }, [agentId]);

  const [fresh, setFresh] = useState<string | null>(null);
  const dims = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(dims.current), []);
  const light = useCallback((key: string) => {
    clearTimeout(dims.current);
    setFresh(key);
    dims.current = setTimeout(() => setFresh(null), FRESH_MS);
  }, []);
  /** Lights the line that a change left, if its agent is still the one on screen. */
  const lightLine = useCallback((file: NotesFileName, line: LineAddress | null, more: { focus?: boolean; scroll?: ScrollLogicalPosition } = {}) => {
    if (!line || shown.current !== agentId) return;
    const key = lineKey(file, line);
    light(key);
    goTo({ key, ...more });
  }, [agentId, goTo, light]);

  const run = useCallback(async (what: 'line' | 'new', write: () => Promise<NotesWrite>): Promise<NotesWrite> => {
    busy.current = true;
    setSaving({ agentId, what });
    try {
      return await write();
    } finally {
      busy.current = false;
      setSaving(null);
    }
  }, [agentId]);

  /** Something typed whose place is gone goes to the form at the top, so it is not lost. */
  const toForm = useCallback((text: string, name: string, words: ReactNode) => {
    if (shown.current === agentId) onForm();
    newMemories.set(agentId, { text, under: null, name, shown: true });
    setNewTrouble({ agentId, words });
  }, [agentId, onForm]);

  /** The line no longer reads as it did. The box stays, says so, and stands for what is there now. */
  const meetNewer = useCallback((open: OpenPlace, typed: string) => {
    const text = textOf(agentId, open.file);
    const notes = text === null ? null : parseNotes(text);
    const now = notes && boxPlaceIn(notes, open);
    if (!notes || !now) {
      openLines.set(agentId, null);
      const { title } = open.kind === 'line' ? open.line.section : open.section;
      toForm(typed, title ?? '', `${open.kind === 'line' ? CHANGED : ''} Its section is not there any more. Your text is still here.`.trim());
      return;
    }
    const next: OpenPlace = now.line
      ? placeOfLine(open.file, notes, now.section, now.line)
      : { file: open.file, kind: 'new', section: { title: now.section.title, occurrence: now.section.occurrence } };
    opened.current = next;
    openLines.set(agentId, { place: next, text: typed });
    let words: ReactNode = `${CHANGED} It is not there any more. Save adds yours as a new line.`;
    if (open.kind === 'new') words = 'Not saved. This section takes no new line here. Edit it as text instead.';
    else if (now.line && next.kind === 'line') {
      words = next.line.text === open.line.text
        ? `${CHANGED} What stands under it is different now.`
        : <>{CHANGED} It now reads “{next.line.text}”. Save puts yours in its place.</>;
    }
    setTrouble({ place: next, words });
  }, [agentId, toForm]);

  const failed = useCallback((open: OpenPlace, reason: string) => {
    setTrouble({ place: open, words: `Not saved. ${loadReason(reason)} Your text is still here.` });
  }, []);

  const putBack = useCallback(async (file: NotesFileName, undo: NotesUndo, text: string) => {
    const write = await save(file, (now) => planUndo(now, undo));
    if (write.result === 'saved' || write.result === 'same') {
      if (write.result === 'saved') lightLine(file, lineLeftBy(write.undo), { focus: true });
      return;
    }
    const why = write.result === 'failed' ? loadReason(write.reason) : 'Its section is not there any more.';
    toForm(text, undo.back.kind === 'restore' ? undo.back.line.section.title ?? '' : '', `It was not put back. ${why} Here is its text.`);
  }, [lightLine, save, toForm]);

  const forget = useCallback(async (event?: { detail: number }): Promise<boolean> => {
    const open = openLines.of(agentId);
    if (!open || open.place.kind !== 'line' || busy.current) return false;
    const { file, line } = open.place;
    const at = open.place;
    const beside = besideBox();
    const write = await run('line', () => save(file, (now) => planChange(now, { kind: 'forget', line })));
    if (write.result === 'failed') {
      failed(at, write.reason);
      return false;
    }
    if (write.result === 'changed') {
      meetNewer(at, open.text);
      return false;
    }
    if (write.result === 'saved') {
      const { undo } = write;
      tell({ text: 'Forgotten.', undo: () => void putBack(file, undo, line.text) });
      if (byKeyboard(event) && beside) goTo({ ...beside, focus: true });
    }
    openLines.set(agentId, null);
    return true;
  }, [agentId, besideBox, failed, goTo, meetNewer, putBack, run, save, tell]);

  /** Saves the open line. True when it is closed after that, and something else may open. */
  const saveLine = useCallback(async (event?: { detail: number }): Promise<boolean> => {
    const open = openLines.of(agentId);
    if (!open) return true;
    if (busy.current) return false;
    const { place: at, text } = open;
    const typed = oneLine(text);
    if (at.kind === 'line' ? typed === oneLine(at.line.text) : typed === '') {
      openLines.set(agentId, null);
      if (at.kind === 'line' && byKeyboard(event)) goTo({ key: lineKey(at.file, at.line), focus: true });
      return true;
    }
    if (at.kind === 'line' && typed === '') return forget(event);
    const write = await run('line', () => {
      if (at.kind === 'line') return save(at.file, (now) => planChange(now, { kind: 'change', line: at.line, text: typed }));
      if (at.file === null) return add({ under: at.section }, typed);
      return save(at.file, (now) => planChange(now, { kind: 'add', section: at.section, text: typed }));
    });
    if (write.result === 'failed') {
      failed(at, write.reason);
      return false;
    }
    if (write.result === 'changed') {
      meetNewer(at, openLines.of(agentId)?.text ?? text);
      return false;
    }
    const left = write.result === 'saved' ? lineLeftBy(write.undo) : null;
    const now = openLines.of(agentId);
    if (now?.place === at && now.text !== text && left) {
      // Somebody typed on while it was saved. That is an edit of what is there now.
      openLines.set(agentId, { place: { file: at.file, kind: 'line', line: left }, text: now.text });
      return false;
    }
    openLines.set(agentId, null);
    lightLine(at.file, left, { focus: byKeyboard(event) });
    return true;
  }, [add, agentId, failed, forget, goTo, lightLine, meetNewer, run, save]);

  const cancelLine = useCallback(() => {
    const open = openLines.of(agentId);
    const part = besideBox()?.part;
    openLines.set(agentId, null);
    if (open?.place.kind === 'line') goTo({ key: lineKey(open.place.file, open.place.line), focus: true });
    // A line that was not added after all leaves the focus on what opened it
    else if (part) goTo({ key: null, part, focus: true });
  }, [agentId, besideBox, goTo]);

  /** Opens a box. An open one is saved first, and while that does not work it stays. */
  const openBox = useCallback(async (next: OpenPlace, text = '') => {
    if (openLines.of(agentId) && !(await saveLine())) return;
    const form = newMemories.of(agentId);
    if (form?.shown) newMemories.set(agentId, form.text.trim() === '' ? null : { ...form, shown: false });
    opened.current = next;
    openLines.set(agentId, { place: next, text });
  }, [agentId, saveLine]);

  /** Adds what the form holds. */
  const remember = useCallback(async (event?: { detail: number }) => {
    const draft = newMemories.of(agentId);
    if (!draft || busy.current) return;
    const place = draft.under ? { under: draft.under } : { name: draft.name };
    const write = await run('new', () => add(place, draft.text));
    if (write.result === 'saved') {
      newMemories.set(agentId, null);
      setNewTrouble(null);
      lightLine(null, lineLeftBy(write.undo), { focus: byKeyboard(event), scroll: 'center' });
      return true;
    }
    const why = write.result === 'failed' ? loadReason(write.reason) : 'That section is not there any more.';
    setNewTrouble({ agentId, words: `Not saved. ${why} Your text is still here.` });
    return false;
  }, [add, agentId, lightLine, run]);

  return useMemo(() => ({
    place,
    trouble: trouble !== null && trouble.place === place ? trouble.words : null,
    savingLine: saving?.agentId === agentId && saving.what === 'line',
    newTrouble: newTrouble?.agentId === agentId ? newTrouble.words : null,
    savingNew: saving?.agentId === agentId && saving.what === 'new',
    fresh, light, takesFocus, openBox, saveLine, cancelLine, forget, remember,
    clearNewTrouble: () => setNewTrouble(null),
  }), [agentId, cancelLine, forget, fresh, light, newTrouble, openBox, place, remember, saveLine, saving, takesFocus, trouble]);
}
