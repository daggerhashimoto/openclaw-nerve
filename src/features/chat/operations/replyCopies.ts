/**
 * replyCopies: which reply of the transcript a reply on screen is.
 *
 * A live final carries no transcript id, so once history records it something else has to say that
 * the two are one reply. Every path that puts a read on screen asks here, so that a reply is never
 * dropped as a copy by one of them and given to another row by the next. What counts, strongest first:
 *
 * 1. The run. A record and a live final that name the same run are one reply, and the record is
 *    taken: no other reply on screen can be it.
 * 2. The turn. A record in the turn after the live final's own prompt, with its words.
 * 3. The time, when neither names the other's run: the same words within a minute.
 *
 * Two runs are two replies however alike their words are ("Done.", the caption of two screenshots).
 * Only the turn can say otherwise, because a gateway can name a run differently in its frames than
 * in its transcript.
 *
 * Pure: no React, no state of its own.
 */
import type { ChatMsg } from '@/features/chat/types';
import { transcriptRowId } from './loadHistory';

/** How far apart a live reply and history's copy of it may be in time (the live final comes stamped when it arrived). */
export const SAME_REPLY_WINDOW_MS = 60_000;

/** How far apart a prompt sent from here and a record of it without a send key may be in time. */
const SAME_PROMPT_WINDOW_MS = 2 * 60_000;

// ─── What a row says ───────────────────────────────────────────────────────────

/** What a row says, whitespace aside. */
export function comparableText(row: ChatMsg): string {
  return (row.rawText || '').trim().replace(/\s+/g, ' ');
}

const hostedPictures = (row: ChatMsg) => (row.extractedImages ?? []).map((image) => image.url);
const inlinePictures = (row: ChatMsg) => (row.images ?? []).map((image) => image.preview || `${image.mimeType}:${image.content}`);

/** The pictures a row shows, each by what tells it from another: the address of a hosted one, the bytes of an inline one. */
export function pictureKeys(row: ChatMsg): string[] {
  return [...hostedPictures(row), ...inlinePictures(row)];
}

export const hasImages = (row: ChatMsg) => Boolean(row.images?.length || row.extractedImages?.length);

/** Whether a record says what a live reply says: the same words, or for a reply of pictures alone, all of its pictures. */
export function saysTheSame(live: ChatMsg, recorded: ChatMsg): boolean {
  const words = comparableText(live);
  if (words !== '') return words === comparableText(recorded);
  const pictures = pictureKeys(live);
  if (pictures.length === 0 || comparableText(recorded) !== '') return false;
  const held = new Set(pictureKeys(recorded));
  return pictures.every((picture) => held.has(picture));
}

/** Whether two rows show other pictures: both have some of one kind, and none of those is in both. */
function showOtherPictures(a: ChatMsg, b: ChatMsg): boolean {
  const apart = (left: string[], right: string[]) => left.length > 0 && right.length > 0 && !left.some((picture) => right.includes(picture));
  return apart(hostedPictures(a), hostedPictures(b)) || apart(inlinePictures(a), inlinePictures(b));
}

/**
 * A row with the pictures its copy on screen showed. A read can answer an entry without some or all of
 * them. When every picture it does give was on screen, the screen has the whole set. A picture only the
 * read has can be the hosted copy of one that came inline, so then the read's set stands.
 */
export function withShownImages(row: ChatMsg, shown: ChatMsg): ChatMsg {
  const held = new Set(pictureKeys(row));
  const onScreen = new Set(pictureKeys(shown));
  if (onScreen.size <= held.size || [...held].some((picture) => !onScreen.has(picture))) return row;
  return {
    ...row,
    ...(shown.images?.length ? { images: shown.images } : {}),
    ...(shown.extractedImages?.length ? { extractedImages: shown.extractedImages } : {}),
  };
}

// ─── The run ───────────────────────────────────────────────────────────────────

/** The run a reply belongs to, as its frame or its record names it. */
const runOf = (row: ChatMsg) => row.liveFinal?.runId ?? row.terminalRunId;

/** Whether two replies name runs, and not the same one. A record matched with a run before goes by that name too. */
export function fromDifferentRuns(a: ChatMsg, b: ChatMsg): boolean {
  const left = runOf(a);
  const right = runOf(b);
  return Boolean(left && right) && left !== right && a.reconciledRunId !== right && b.reconciledRunId !== left;
}

/**
 * Whether a record that carries a live final's run can be that final. The reply the gateway names as the
 * run's last is, however it is worded. One only inferred to be the last can be words the agent wrote on
 * the way, before the read missed the rest: then one has to hold the words of the other.
 */
export function canBeFinalOfRun(recorded: ChatMsg, live: ChatMsg): boolean {
  if (!recorded.terminalInferred) return true;
  const words = comparableText(live);
  const held = comparableText(recorded);
  return held.includes(words) || words.includes(held);
}

/** Index of the reply `rows` hold for the run a live reply names, or -1: the one with its words, else the run's last answer. */
export function recordOfRun(live: ChatMsg, rows: readonly ChatMsg[]): number {
  const run = runOf(live);
  if (!run || live.isThinking) return -1;
  let primary = -1;
  let fallback = -1;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.role !== 'assistant' || row.isThinking || row.terminalRunId !== run || !canBeFinalOfRun(row, live)) continue;
    if (saysTheSame(live, row)) return i;
    if (row.terminalPart === undefined) primary = i;
    if (fallback < 0) fallback = i;
  }
  return primary >= 0 ? primary : fallback;
}

/** Whether a prompt among `rows` was sent under the key that names this run: the transcript then names runs as the frames do. */
export function namesRunBySend(rows: readonly ChatMsg[], runId: string): boolean {
  return rows.some((row) => row.role === 'user'
    && (row.tempId === runId || row.idempotencyKey === runId || row.idempotencyKey === `${runId}:user`));
}

// ─── The turn ──────────────────────────────────────────────────────────────────

/**
 * Whether a history row is the gateway's record of a prompt sent from here. A
 * 2026.9 gateway records a chat.send prompt under `<idempotency key>:user`
 * (its buildRunUserTurnIdempotencyKey); the bare key is accepted as well.
 */
export function recordsPrompt(row: ChatMsg, prompt: ChatMsg): boolean {
  if (row.role !== 'user' || !row.idempotencyKey || !prompt.tempId) return false;
  return row.idempotencyKey === `${prompt.tempId}:user` || row.idempotencyKey === prompt.tempId;
}

/** A row histories the same prompt even when it carries no idempotency key. */
export function samePromptRow(row: ChatMsg, prompt: ChatMsg): boolean {
  if (row.role !== 'user' || row.idempotencyKey) return false;
  const rowText = (row.rawText || '').trim();
  const promptText = (prompt.rawText || '').trim();
  if (!rowText || rowText !== promptText) return false;
  return Math.abs(row.timestamp.getTime() - prompt.timestamp.getTime()) < SAME_PROMPT_WINDOW_MS;
}

/** A range of rows, its end left out. */
export type RowRange = [start: number, end: number];

const apartInTime = (a: ChatMsg, b: ChatMsg) => Math.abs(a.timestamp.getTime() - b.timestamp.getTime());

/** The prompt in front of a reply on screen. */
export function promptBefore(live: ChatMsg, onScreen: readonly ChatMsg[]): ChatMsg | undefined {
  for (let i = onScreen.indexOf(live) - 1; i >= 0; i--) if (onScreen[i].role === 'user') return onScreen[i];
  return undefined;
}

/** From `start` to the next prompt. */
function turnFrom(start: number, rows: readonly ChatMsg[]): RowRange {
  let end = start;
  while (end < rows.length && rows[end].role !== 'user') end += 1;
  return [start, end];
}

/** The rows after the last prompt. */
export function latestTurn(rows: readonly ChatMsg[]): RowRange {
  let start = rows.length;
  while (start > 0 && rows[start - 1].role !== 'user') start -= 1;
  return [start, rows.length];
}

/**
 * The rows that answer a prompt on screen: from where the transcript recorded it to the next prompt. Null
 * when the transcript has not recorded it, and then no row answers it either. For a prompt from before a
 * partial read, the rows the read begins with, up to its first prompt.
 */
export function turnAfter(prompt: ChatMsg, rows: readonly ChatMsg[]): RowRange | null {
  let at = rows.findIndex((row) => row.role === 'user'
    && (row === prompt || (row.msgId !== undefined && row.msgId === prompt.msgId) || recordsPrompt(row, prompt)));
  if (at < 0) {
    rows.forEach((row, i) => {
      if (samePromptRow(row, prompt) && (at < 0 || apartInTime(row, prompt) < apartInTime(rows[at], prompt))) at = i;
    });
  }
  if (at >= 0) return turnFrom(at + 1, rows);
  return rows.length > 0 && prompt.timestamp.getTime() < rows[0].timestamp.getTime() ? turnFrom(0, rows) : null;
}

// ─── Matching ──────────────────────────────────────────────────────────────────

/**
 * The live finals on screen that the transcript holds the reply of, and the row each is the copy of: the
 * ending reply of the run its frame names, or else one of its own turn with the same words (or pictures),
 * however late it came. A record belongs to one run on screen. A final that names no run can be a second
 * copy of a record matched by its words, but not of one whose own run is on screen.
 */
export function recordedLiveFinals(onScreen: readonly ChatMsg[], rows: readonly ChatMsg[]): Map<ChatMsg, number> {
  const recorded = new Map<ChatMsg, number>();
  // The run on screen that has each recorded run: the same one, or one that goes by another name
  const owners = new Map<string, string>();
  for (const row of onScreen) {
    if (row.terminalRunId && row.reconciledRunId) owners.set(row.terminalRunId, row.reconciledRunId);
  }
  const waiting: ChatMsg[] = [];
  for (const live of onScreen) {
    if (!live.liveFinal) continue;
    const at = recordOfRun(live, rows);
    if (at < 0) {
      waiting.push(live);
      continue;
    }
    recorded.set(live, at);
    owners.set(rows[at].terminalRunId!, rows[at].terminalRunId!);
  }

  const pairs = waiting.flatMap((live) => recordsInTurn(live, onScreen, rows).map((at) => ({ live, at, apart: apartInTime(live, rows[at]) })));
  pairs.sort((a, b) => a.apart - b.apart);
  // The recorded runs a final that names no run was matched with
  const unnamed = new Set<string>();
  for (const { live, at } of pairs) {
    if (recorded.has(live)) continue;
    const run = rows[at].terminalRunId!;
    const { runId: own, background } = live.liveFinal!;
    const owner = owners.get(run);
    // One that came while the room was away shares a record with no other final at all
    const taken = own || background ? owner !== undefined && owner !== own : owner === run;
    if (taken || (unnamed.has(run) && (background || !own))) continue;
    recorded.set(live, at);
    if (own) owners.set(run, own);
    else unnamed.add(run);
  }
  return recorded;
}

/** The rows that ended a run in a live final's own turn and say what it says. */
function recordsInTurn(live: ChatMsg, onScreen: readonly ChatMsg[], rows: readonly ChatMsg[]): number[] {
  const background = live.liveFinal?.background;
  const prompt = promptBefore(live, onScreen);
  // A final with no prompt before it answers the latest turn. So does one that came while the room was
  // away, whose own prompt may be missing here, unless even the prompt before it is not recorded.
  const own = prompt ? turnAfter(prompt, rows) : latestTurn(rows);
  if (!own) return [];
  const [start, end] = background ? latestTurn(rows) : own;
  const found: number[] = [];
  for (let i = start; i < end; i++) {
    const row = rows[i];
    if (row.role !== 'assistant' || row.isThinking || !row.terminalRunId || !saysTheSame(live, row)) continue;
    if (live.liveFinal?.runId && isKnownOther(live, row, rows)) continue;
    // Never an answer the reader has seen
    if (background && onScreen.some((shown) => shown.terminalRunId === row.terminalRunId)) continue;
    found.push(i);
  }
  return found;
}

/**
 * Whether a record of another run is not the live final under another name: the transcript names that run
 * by its send, so the frames do too, or the two show other pictures.
 */
function isKnownOther(live: ChatMsg, recorded: ChatMsg, rows: readonly ChatMsg[]): boolean {
  return namesRunBySend(rows, recorded.terminalRunId!) || showOtherPictures(live, recorded);
}

/**
 * Whether a row on screen is the reply of another run than `runId`, for a live final about to be merged
 * into `rows`: the row names another run and nothing leaves room for that being the same one.
 */
export function isReplyOfOtherRun(row: ChatMsg, live: ChatMsg, runId: string | undefined, rows: readonly ChatMsg[]): boolean {
  if (!runId || row.terminalRunId === runId) return false;
  const shown = row.liveFinal?.runId ?? row.reconciledRunId;
  if (shown) return shown !== runId;
  return Boolean(row.terminalRunId) && isKnownOther(live, row, rows);
}

interface MatchOptions {
  /** Matches already made: they stand, and their records are taken. */
  known?: ReadonlyMap<ChatMsg, number>;
  /** Without a prompt on screen before a reply, look for its record in every turn, not only the latest. */
  anyTurn?: boolean;
}

/**
 * The replies on screen without a transcript id that `rows` hold a record of, and the row each is the copy
 * of: by its run, or else by the same words close in time, in its own turn. Each record is one reply's, and
 * one the screen does not show yet is matched first.
 */
export function recordedReplies(onScreen: readonly ChatMsg[], rows: readonly ChatMsg[], { known, anyTurn }: MatchOptions = {}): Map<ChatMsg, number> {
  const recorded = new Map(known);
  const live = onScreen.filter((row) => row.role === 'assistant' && transcriptRowId(row) === null);
  if (live.length === 0) return recorded;
  for (const row of live) {
    const at = recorded.has(row) ? -1 : recordOfRun(row, rows);
    if (at >= 0) recorded.set(row, at);
  }
  const taken = new Set(recorded.values());
  const takenRuns = new Set([...taken].map((at) => rows[at].terminalRunId).filter(Boolean));

  const turns = new Map(live.map((row): [ChatMsg, RowRange | null] => {
    const prompt = promptBefore(row, onScreen);
    if (prompt) return [row, turnAfter(prompt, rows)];
    return [row, anyTurn ? [0, rows.length] : latestTurn(rows)];
  }));
  const shown = new Set(onScreen.map(transcriptRowId));
  const open = rows.flatMap((row, i) => {
    const free = row.role === 'assistant' && transcriptRowId(row) !== null && !taken.has(i) && !takenRuns.has(row.terminalRunId);
    return free ? [i] : [];
  });
  for (const i of [...open.filter((at) => !shown.has(transcriptRowId(rows[at]))), ...open.filter((at) => shown.has(transcriptRowId(rows[at])))]) {
    let nearest: ChatMsg | undefined;
    for (const row of live) {
      const turn = turns.get(row);
      if (recorded.has(row) || !turn || i < turn[0] || i >= turn[1]) continue;
      // Words cannot tell whose turn a reply is that came while the room was away: only its run can
      if (row.liveFinal?.background || Boolean(row.isThinking) !== Boolean(rows[i].isThinking)) continue;
      if (fromDifferentRuns(row, rows[i]) || !saysTheSame(row, rows[i])) continue;
      const apart = apartInTime(row, rows[i]);
      if (apart < SAME_REPLY_WINDOW_MS && (!nearest || apart < apartInTime(nearest, rows[i]))) nearest = row;
    }
    if (nearest) recorded.set(nearest, i);
  }
  return recorded;
}
