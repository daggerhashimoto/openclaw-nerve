/**
 * An edit of a text that lives somewhere else and can change there at any time.
 *
 * Three texts matter: the one that was opened (`base`), the one being typed, and the one that is there
 * now (`now`). The first two are the draft, which `textDrafts.ts` keeps. The third comes from whoever
 * reads the file or the section. All that the editor says follows from the three:
 *
 * - Nothing typed: the editor shows what is there now, also when that changes.
 * - Typed, and there it still reads as when it was opened: it can be saved.
 * - Typed, and there it reads differently: `overtaken`. Nothing is saved until somebody chose.
 *
 * It does not read or write anything itself. `write` does, and it must refuse to save over a version
 * that nobody has seen.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { changeNotice, changedLines, type ChangeNotice, type LineChanges } from '@/lib/text/lineChanges';
import { keepLineEnds } from '@/lib/text/lineDiff';
import { mergeTexts } from '@/lib/text/mergeText';
import { jsonProblem, type JsonProblem } from './jsonProblem';
import { openTextDraft, setTextDraft, textDraftOf, type TextDraft } from './textDrafts';
import { useTextDraft } from './useTextDraft';

/** How long "Saved" stands. */
export const SAVED_MS = 2400;

/**
 * What came of a save.
 * `saved`: it is written. Call `onWritten` with the text that is there now, at the moment it is known.
 * `changed`: somebody else wrote first, nothing was saved, and the newer text comes in as `now`.
 * `failed`: nothing was written, for this reason.
 * `stale`: something else is open by now, and nobody waits for the answer.
 */
export type WriteResult = { result: 'saved' | 'changed' | 'stale' } | { result: 'failed'; reason: string };

export interface TextEditSource {
  /** What is edited, as one kind of draft of one agent: `config-editor:soul`. */
  kind: string;
  agentId: string;
  /** The text as it is there now, with its own line ends. Null while that is not known; '' when there is none. */
  now: string | null;
  /** It has to be JSON before it can be saved. */
  json?: boolean;
  /** `madeFrom` is the text there that this one goes over. Another version that reads the same may be saved over too. */
  write: (text: string, madeFrom: string, onWritten: (saved: string) => void) => Promise<WriteResult>;
}

export interface TextEdit {
  /** The text in the editor. Null while there is nothing to show yet. */
  text: string | null;
  dirty: boolean;
  /** What is there now was read, so there is something to save over. */
  known: boolean;
  /** Which lines a save would change. */
  changes: LineChanges;
  /** What the notice shows while the text changed underneath, else null. */
  notice: ChangeNotice | null;
  /** The draft does not say what it was made from, so nobody can tell who changed what. */
  baseUnknown: boolean;
  json: boolean;
  problem: JsonProblem | null;
  /** Why the last save failed. */
  failure: string | null;
  saving: boolean;
  /** For a moment after a save. */
  justSaved: boolean;
  type: (text: string) => void;
  save: () => Promise<void>;
  keepBoth: () => void;
  keepMine: () => void;
  /** Both let go of what was typed, and hand back the way to have it again. */
  takeNew: () => () => void;
  discard: () => () => void;
}

const NO_CHANGES: LineChanges = { lines: [], gaps: [], count: 0 };

/** The draft after `sent` was written and `saved` is there. What was typed since is an edit of that. */
function draftAfterSave(draft: TextDraft | null, sent: string, saved: string): TextDraft | null {
  if (!draft || draft.text === sent || draft.text === saved) return null;
  // The other side may have stored a form of its own, which what was typed since goes on from
  const merged = saved === sent ? null : mergeTexts(sent, draft.text, saved);
  return { text: merged && !merged.clash ? merged.text : draft.text, base: saved };
}

export function useTextEdit({ kind, agentId, now, json = false, write }: TextEditSource): TextEdit {
  const stored = useTextDraft(kind, agentId);
  // The same text there and here: nothing is unsaved any more
  const settled = stored !== null && now !== null && stored.text === now;
  const draft = settled ? null : stored;
  const text = draft?.text ?? now;
  const base = draft ? draft.base : now ?? undefined;
  const overtaken = draft !== null && now !== null && draft.base !== now;

  useEffect(() => {
    if (settled && textDraftOf(kind, agentId)?.text === now) setTextDraft(kind, agentId, null);
  }, [settled, now, kind, agentId]);
  useEffect(() => {
    openTextDraft(kind, agentId);
  }, [kind, agentId]);

  const changes = useMemo(() => {
    if (!draft) return NO_CHANGES;
    return changedLines(draft.base ?? now ?? '', draft.text);
  }, [draft, now]);
  const notice = useMemo(() => {
    if (!draft || !overtaken || now === null) return null;
    // Without a base every difference is one that both may have made
    return draft.base === undefined ? { ...changeNotice(draft.text, draft.text, now), clash: true } : changeNotice(draft.base, draft.text, now);
  }, [draft, overtaken, now]);
  const problem = useMemo(() => (json && text !== null ? jsonProblem(text) : null), [json, text]);

  const about = JSON.stringify([kind, agentId]);
  const [failed, setFailed] = useState<{ about: string; reason: string; text: string } | null>(null);
  const [savingOf, setSavingOf] = useState<string | null>(null);
  const [savedOf, setSavedOf] = useState<string | null>(null);
  const quietly = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(quietly.current), []);

  const latest = useRef({ draft, now, base, overtaken, problem, write });
  useLayoutEffect(() => {
    latest.current = { draft, now, base, overtaken, problem, write };
  });

  const type = useCallback((typed: string) => {
    const opened = latest.current.base ?? latest.current.now ?? '';
    const full = keepLineEnds(opened, typed);
    const madeFrom = latest.current.draft ? latest.current.draft.base : opened;
    setTextDraft(kind, agentId, full === madeFrom ? null : { text: full, ...(madeFrom === undefined ? {} : { base: madeFrom }) });
  }, [kind, agentId]);

  const letGo = useCallback(() => {
    const before = textDraftOf(kind, agentId);
    setTextDraft(kind, agentId, null);
    return () => setTextDraft(kind, agentId, before);
  }, [kind, agentId]);

  const keepBoth = useCallback(() => {
    const { draft: mine, now: there } = latest.current;
    if (!mine || mine.base === undefined || there === null) return;
    const merged = mergeTexts(mine.base, mine.text, there);
    if (!merged.clash) setTextDraft(kind, agentId, merged.text === there ? null : { text: merged.text, base: there });
  }, [kind, agentId]);

  const keepMine = useCallback(() => {
    const { draft: mine, now: there } = latest.current;
    // From here on it is an edit of the version that was turned down, and a save goes over that one and no later one
    if (mine && there !== null) setTextDraft(kind, agentId, { text: mine.text, base: there });
  }, [kind, agentId]);

  const save = useCallback(async () => {
    const { draft: mine, overtaken: waits, problem: broken, write: send } = latest.current;
    if (!mine || mine.base === undefined || latest.current.now === null || waits || broken) return;
    const sent = mine.text;
    setFailed(null);
    setSavingOf(about);
    const answer = await send(sent, mine.base, (saved) => {
      setTextDraft(kind, agentId, draftAfterSave(textDraftOf(kind, agentId), sent, saved));
    });
    setSavingOf((current) => (current === about ? null : current));
    if (answer.result === 'failed') setFailed({ about, reason: answer.reason, text: sent });
    if (answer.result !== 'saved') return;
    setSavedOf(about);
    clearTimeout(quietly.current);
    quietly.current = setTimeout(() => setSavedOf(null), SAVED_MS);
  }, [about, kind, agentId]);

  return {
    text, dirty: draft !== null, known: now !== null, changes, notice, json, problem, type, save, keepBoth, keepMine,
    baseUnknown: draft !== null && draft.base === undefined,
    failure: failed !== null && failed.about === about && failed.text === text ? failed.reason : null,
    saving: savingOf === about,
    justSaved: savedOf === about && draft === null,
    takeNew: letGo,
    discard: letGo,
  };
}
