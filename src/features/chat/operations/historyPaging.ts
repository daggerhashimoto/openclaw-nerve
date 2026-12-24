/**
 * historyPaging: a room's transcript kept as raw entries, read in pages.
 *
 * The rows of a turn depend on all of its entries: a tool result is paired with its
 * call, the narration before a tool call is tagged as intermediate, an imported copy
 * of a prompt is dropped when its twin is in the read. A read that starts or ends in
 * the middle of a turn, and the rows made from it, are therefore not the rows of the
 * whole turn. So rows are never merged with rows. Every read (the first page of a room,
 * the full read, a refresh, a recovery, a reconnect, an older page) is united with the
 * entries already held, by transcript entry id, and the turns are cut again as a read
 * of everything held would cut them. A turn that is the same as before keeps its rows
 * (the same objects, so nothing re-renders); one that changed is processed again.
 *
 * Rows that are not from the transcript (a prompt still sending, a live reply history
 * has not recorded yet, a notice only this screen holds) are put back on top by
 * `keepUnsentMessages`.
 *
 * Pure: no React, no state of its own. The caller holds a `RoomHistory` for the open
 * room.
 */
import type { ChatHistoryResponse, ChatMessage } from '@/types';
import type { ChatMsg } from '@/features/chat/types';
import { messageKey } from '../transcript/rows';
import { latestHeartbeatAt, prepareTurns, processTurns, transcriptRowId } from './loadHistory';
import { readRunReport } from './inFlightRun';
import type { RunReport } from './inFlightRun';
import { keepingShownImages, keepUnsentMessages, withoutStreamedReplies } from './mergeRecoveredTail';
import { withWholeRows } from './oversizedRows';

type RpcFn = (method: string, params: Record<string, unknown>) => Promise<unknown>;

// ─── Reading ───────────────────────────────────────────────────────────────────

/** One `chat.history` answer, as loading in pages needs it. */
export interface ChatHistoryRead {
  /** The entries, oldest first */
  raw: ChatMessage[];
  /** The read holds the whole transcript: what the gateway says, or from a gateway that does not say, fewer entries than asked for */
  complete: boolean;
  /** The cursor to the page before these entries; null when the gateway sent none */
  olderCursor: string | null;
  /** The id of the stored conversation, when the gateway says */
  sessionId: string | null;
  /** The conversation changed under a cursor read: `raw` is a replacement tail */
  windowReset: boolean;
  /** What the read says of a run going on the session */
  run: RunReport;
  /** The newest heartbeat time among the entries */
  heartbeatAt: number | null;
}

/**
 * Read a page of `chat.history`: the newest entries, or with `cursor` the page
 * before the entries that cursor stands for. `maxBytes` lowers the gateway's page
 * budget; send it only to a gateway known to take cursors.
 */
export async function readChatHistory(params: {
  rpc: RpcFn;
  sessionKey: string;
  limit: number;
  cursor?: string;
  maxBytes?: number;
}): Promise<ChatHistoryRead> {
  const { rpc, sessionKey, limit, cursor, maxBytes } = params;
  const res = await rpc('chat.history', {
    sessionKey,
    limit,
    ...(cursor ? { cursor } : {}),
    ...(maxBytes ? { maxBytes } : {}),
  }) as ChatHistoryResponse | null | undefined;
  // A row the gateway cut short is read whole before anything is united with it, so its text and images show
  const raw = await withWholeRows(rpc, sessionKey, res?.sessionId, res?.messages || []);
  const olderCursor = typeof res?.olderCursor === 'string' && res.olderCursor ? res.olderCursor : null;
  return {
    raw,
    // A reply can be cut short by the gateway's size budget, so its own word comes first. A cursor
    // page never says it: more is behind it exactly while it has a cursor.
    complete: cursor ? olderCursor === null : typeof res?.hasMore === 'boolean' ? !res.hasMore : raw.length < limit,
    olderCursor,
    sessionId: typeof res?.sessionId === 'string' && res.sessionId ? res.sessionId : null,
    windowReset: res?.windowReset === true,
    run: readRunReport(res),
    heartbeatAt: latestHeartbeatAt(raw),
  };
}

/**
 * Whether a history read holds the prompt a `chat.send` carried, under the key the
 * Gateway records it by. A 2026.9 gateway names the user row `<idempotency key>:user`;
 * the bare key is accepted as well, as an older gateway records it that way and the
 * key is unique to one send.
 */
export function historyRecordsSend(entries: readonly ChatMessage[], idempotencyKey: string): boolean {
  return entries.some((entry) => {
    if (entry.role !== 'user') return false;
    const key = entry.idempotencyKey ?? entry.__openclaw?.idempotencyKey;
    return key === `${idempotencyKey}:user` || key === idempotencyKey;
  });
}

/**
 * Whether the rows of a read hold the reply that ended the run of the prompt a `chat.send`
 * carried: a reply the gateway marked as ending a run (see terminalRunId) under the send
 * key, or one after the prompt's recorded row and before the next prompt. Narration between
 * tool calls is not marked, so a run still going has none.
 */
export function rowsHoldSendReply(rows: readonly ChatMsg[], idempotencyKey: string): boolean {
  const endsRun = (row: ChatMsg) => row.role === 'assistant' && !row.isThinking && Boolean(row.terminalRunId);
  if (rows.some((row) => endsRun(row) && row.terminalRunId === idempotencyKey)) return true;
  let asked = -1;
  rows.forEach((row, i) => {
    if (row.role === 'user' && (row.idempotencyKey === `${idempotencyKey}:user` || row.idempotencyKey === idempotencyKey)) asked = i;
  });
  if (asked < 0) return false;
  // The copy of the prompt a Claude CLI import adds is part of the same prompt
  const next = rows.findIndex((row, i) => i > asked && row.role === 'user' && !row.importedPromptCopy);
  return rows.slice(asked + 1, next < 0 ? undefined : next).some(endsRun);
}

// ─── The room's transcript ─────────────────────────────────────────────────────

/** The entries held for a room, and what was made of them. */
export interface RoomHistory {
  /** Every entry read, oldest first, each once, the newest copy of it */
  raw: ChatMessage[];
  /** The prepared turns of `raw` */
  turns: ChatMessage[][];
  /** The newest heartbeat across all held pages, including a result linked to a call on another page. */
  heartbeatAt: number | null;
  /** The rows of each turn: the same objects for as long as the turn is the same */
  rows: ChatMsg[][];
  /** The cursor to the page before `raw`; null when there is none */
  cursor: string | null;
  /** The first entry of the conversation is in `raw` */
  start: boolean;
  /** The stored conversation `raw` belongs to */
  sessionId: string | null;
  /** Older pages joined: rows reach above what a tail read holds */
  pages: number;
}

interface BuildOptions {
  sessionKey?: string;
}

function entryId(message: ChatMessage): string | undefined {
  return message.__openclaw?.id;
}

/** Whether every entry has a transcript id: entries are united, and rows told apart, by it. */
export function hasEntryIds(raw: ChatMessage[]): boolean {
  return raw.every((message) => Boolean(entryId(message)));
}

/** Two values read from JSON are the same: equal in every field, however deep. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const other = b as unknown[];
    return a.length === other.length && a.every((item, i) => sameJson(item, other[i]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => key in right && sameJson(left[key], right[key]));
}

/**
 * The same turn: the same entries. A step that looks across entries leaves an entry
 * as it is, or hands back a copy that holds what it holds now, so entries left alone
 * compare by identity and copies by what they hold.
 */
function sameTurn(a: ChatMessage[], b: ChatMessage[]): boolean {
  return a.length === b.length && a.every((message, i) => sameJson(message, b[i]));
}

/** The turns of `raw` and their rows, taking the rows of a turn from `previous` while it is the same turn. */
function build(raw: ChatMessage[], previous: RoomHistory | null, options: BuildOptions): Pick<RoomHistory, 'raw' | 'turns' | 'rows' | 'heartbeatAt'> {
  // Preparing the turns already matches calls to results across the entire
  // transcript. Capture their times there rather than scanning it again.
  let heartbeatAt: number | null = null;
  const turns = prepareTurns(raw, at => {
    if (at !== null && (heartbeatAt === null || at > heartbeatAt)) heartbeatAt = at;
  });
  const before = new Map<string, number>();
  previous?.turns.forEach((turn, i) => before.set(entryId(turn[0]) ?? '', i));
  const rows: Array<ChatMsg[] | null> = turns.map((turn) => {
    const at = before.get(entryId(turn[0]) ?? '');
    return previous && at !== undefined && sameTurn(previous.turns[at], turn) ? previous.rows[at] : null;
  });
  const changed = rows.flatMap((turnRows, i) => (turnRows === null ? [i] : []));
  const made = processTurns(changed.map((i) => turns[i]), options);
  changed.forEach((i, k) => { rows[i] = made[k]; });
  return { raw, turns, rows: rows as ChatMsg[][], heartbeatAt };
}

/** A room's transcript from its first read (a tail read, or one with nothing held before it). */
export function startHistory(read: Pick<ChatHistoryRead, 'raw' | 'olderCursor' | 'complete' | 'sessionId'>, options: BuildOptions = {}): RoomHistory {
  // The entries are copied into an array of their own: a caller that reuses the array it was handed must not change them
  return {
    ...build([...read.raw], null, options),
    // Entries without ids cannot be told apart later, so nothing is paged for them
    cursor: hasEntryIds(read.raw) ? read.olderCursor : null,
    start: read.complete,
    sessionId: read.sessionId,
    pages: 0,
  };
}

/**
 * The entries held with a read united to them. An entry the read holds takes the
 * read's copy; the entries held between the read's first and last are the ones the
 * read says are gone; the entries before the read and after it stay. Null when no
 * entry is in both: nothing says where the read belongs. An entry the read holds the
 * same as the one held stays the one held.
 */
export function uniteEntries(held: ChatMessage[], read: ChatMessage[]): ChatMessage[] | null {
  const at = new Map<string, number>();
  read.forEach((message, i) => at.set(entryId(message)!, i));
  let first = -1;
  let last = -1;
  held.forEach((message, i) => {
    if (!at.has(entryId(message)!)) return;
    if (first < 0) first = i;
    last = i;
  });
  if (first < 0) return null;

  const united: ChatMessage[] = [];
  let next = 0;
  held.forEach((message, i) => {
    const inRead = at.get(entryId(message)!);
    if (inRead === undefined) {
      if (i < first || i > last) united.push(message);
      return;
    }
    // The read's entries up to this one: ones the transcript gained before it, then its newest copy
    // (the copy held, when the read's holds the same: nothing downstream has to compare them again)
    while (next <= inRead) {
      united.push(next === inRead && sameJson(read[next], message) ? message : read[next]);
      next += 1;
    }
  });
  while (next < read.length) united.push(read[next++]);
  return united;
}

/**
 * Whether a read shares an entry with the transcript held (or there is nothing held to
 * share one with): a read that does not is the newest end of a transcript that grew by
 * more than it holds, and the pages between it and what is held are still to be read.
 */
export function joinsHeld(held: RoomHistory | null, raw: ChatMessage[]): boolean {
  if (!held || held.raw.length === 0 || raw.length === 0 || !hasEntryIds(raw)) return true;
  const known = new Set(held.raw.map(entryId));
  return raw.some((message) => known.has(entryId(message)!));
}

/**
 * Unite a tail read with the room's transcript. `replaced` is set when it joined
 * nothing held (another conversation, or the transcript grew by more than the read
 * holds) and the transcript is the read alone; `dropped` when older pages that were
 * loaded went with it.
 */
export function absorbTail(
  held: RoomHistory | null,
  read: ChatHistoryRead,
  options: BuildOptions = {},
): { history: RoomHistory; dropped: boolean; replaced: boolean } {
  const fresh = () => ({ history: startHistory(read, options), dropped: Boolean(held && held.pages > 0), replaced: true });
  if (!held || held.raw.length === 0 || !hasEntryIds(read.raw)) {
    return { history: startHistory(read, options), dropped: false, replaced: false };
  }
  // Another conversation, even an empty one: what is held belongs to the one that is gone
  if (held.sessionId && read.sessionId && held.sessionId !== read.sessionId) return fresh();
  if (read.raw.length === 0) return { history: held, dropped: false, replaced: false };
  const united = uniteEntries(held.raw, read.raw);
  if (!united) return fresh();

  // A read that begins where what is held begins, or above it (it holds the first entry held and entries
  // before it), speaks for what is before the transcript: its cursor and its start are the transcript's now
  const heldIds = new Set(held.raw.map(entryId));
  const atTop = entryId(read.raw[0]) === entryId(held.raw[0])
    || (!heldIds.has(entryId(read.raw[0])) && read.raw.some((message) => entryId(message) === entryId(held.raw[0])));
  const cursor = atTop ? read.olderCursor : held.cursor;
  const start = atTop ? read.complete : held.start || read.complete;
  const sessionId = held.sessionId ?? read.sessionId;
  // A read that says nothing new leaves the transcript as it is: the same object
  if (
    cursor === held.cursor
    && start === held.start
    && sessionId === held.sessionId
    && united.length === held.raw.length
    && united.every((message, i) => message === held.raw[i])
  ) return { history: held, dropped: false, replaced: false };
  return { history: { ...build(united, held, options), cursor, start, sessionId, pages: held.pages }, dropped: false, replaced: false };
}

/**
 * Join an older page to the room's transcript. Entries already held are not taken
 * twice. Null when the page cannot be told apart from what is held (an entry without
 * an id).
 */
export function prependPage(
  held: RoomHistory,
  page: Pick<ChatHistoryRead, 'raw' | 'olderCursor' | 'sessionId'>,
  options: BuildOptions = {},
): RoomHistory | null {
  if (!hasEntryIds(page.raw)) return null;
  const known = new Set(held.raw.map(entryId));
  const fresh = page.raw.filter((message) => !known.has(entryId(message)));
  return {
    ...(fresh.length > 0 ? build([...fresh, ...held.raw], held, options) : held),
    cursor: page.olderCursor,
    start: page.olderCursor === null,
    sessionId: held.sessionId ?? page.sessionId,
    pages: fresh.length > 0 ? held.pages + 1 : held.pages,
  };
}

/**
 * The transcript with one entry held replaced by another copy of it (a message read whole): the
 * entry with the same transcript id takes `entry`'s place, and only its turn is processed again.
 * The same object when no entry held has that id.
 */
export function withEntry(held: RoomHistory, entry: ChatMessage, options: BuildOptions = {}): RoomHistory {
  const id = entryId(entry);
  const at = id ? held.raw.findIndex((message) => entryId(message) === id) : -1;
  if (at < 0) return held;
  const raw = [...held.raw];
  raw[at] = entry;
  return { ...held, ...build(raw, held, options) };
}

/** The entry held with the transcript id `id`, or null. */
export function heldEntry(held: RoomHistory, id: string): ChatMessage | null {
  return held.raw.find((message) => entryId(message) === id) ?? null;
}

// ─── Rows ──────────────────────────────────────────────────────────────────────

/** The rows of everything held, oldest first. */
export function historyRows(history: RoomHistory): ChatMsg[] {
  return history.rows.flat();
}

/** The transcript entry a row was made from, or null for a row that is not from the transcript. */
export function rowEntryId(row: ChatMsg): string | null {
  const id = transcriptRowId(row);
  // `h-<entry id>-<n>`: the nth row of the entry
  return id ? id.slice(2).replace(/-\d+$/, '') : null;
}

/** What a reply says, for telling copies of it apart from other replies: its words, whitespace aside. */
function wordsOf(row: ChatMsg): string {
  return row.rawText.trim().replace(/\s+/g, ' ');
}

const hasImages = (row: ChatMsg) => Boolean(row.images?.length || row.extractedImages?.length);

/** Whether a recorded user row is the transcript's record of a prompt sent from here (see recordsPrompt in mergeRecoveredTail). */
function recordsLocalPrompt(row: ChatMsg, prompt: ChatMsg): boolean {
  return row.role === 'user' && Boolean(row.idempotencyKey) && Boolean(prompt.tempId)
    && (row.idempotencyKey === `${prompt.tempId}:user` || row.idempotencyKey === prompt.tempId);
}

/**
 * The rows of the turn a live final answers, as a range of `rows`: the turn that starts after the
 * prompt before the live final on screen, to the next prompt. A prompt of the transcript starts it where
 * its row is; a prompt sent from here starts it where the transcript recorded it, and when the
 * transcript has not recorded it yet the turn is not in the transcript at all (null). A live final with
 * no prompt before it answers the transcript's latest turn.
 */
function ownTurn(live: ChatMsg, onScreen: readonly ChatMsg[], rows: readonly ChatMsg[]): [number, number] | null {
  let prompt: ChatMsg | undefined;
  for (let i = onScreen.indexOf(live) - 1; i >= 0 && !prompt; i--) {
    if (onScreen[i].role === 'user') prompt = onScreen[i];
  }
  let start: number;
  if (!prompt) {
    start = rows.length;
    while (start > 0 && rows[start - 1].role !== 'user') start -= 1;
  } else {
    const at = rows.findIndex((row) => row.role === 'user' && (row.msgId === prompt!.msgId || recordsLocalPrompt(row, prompt!)));
    if (at < 0) return null;
    start = at + 1;
  }
  let end = start;
  while (end < rows.length && rows[end].role !== 'user') end += 1;
  return [start, end];
}

/** What a live final on screen has recorded for it in the transcript: the ending reply of the run its frame names, or one of its own turn with the same words. */
function recordedCopyOf(live: ChatMsg, onScreen: readonly ChatMsg[], rows: readonly ChatMsg[]): number {
  const frame = live.liveFinal;
  if (!frame) return -1;
  // Run ids are exact: the words do not matter
  if (frame.runId) {
    const byRun = rows.findIndex((row) => row.role === 'assistant' && row.terminalRunId === frame.runId);
    if (byRun >= 0) return byRun;
  }
  // The frame names another run than the transcript does, or none: the words, in the live final's own turn only
  // A background final may follow a prompt missing from the cache. Match
  // by words only in the latest turn and never to a previously seen answer.
  const turn = ownTurn(live, frame.background ? [] : onScreen, rows);
  if (!turn || wordsOf(live) === '') return -1;
  for (let i = turn[0]; i < turn[1]; i++) {
    const candidate = rows[i];
    if (candidate.role !== 'assistant' || !candidate.terminalRunId || wordsOf(candidate) !== wordsOf(live)) continue;
    if (frame.background && onScreen.some(row => row.terminalRunId === candidate.terminalRunId)) continue;
    return i;
  }
  return -1;
}

/** The live finals on screen that the transcript holds the reply of, and the row each is the copy of. */
function recordedLiveFinals(onScreen: readonly ChatMsg[], rows: readonly ChatMsg[]): Map<ChatMsg, number> {
  const recorded = new Map<ChatMsg, number>();
  for (const row of onScreen) {
    if (!row.liveFinal) continue;
    const at = recordedCopyOf(row, onScreen, rows);
    if (at >= 0) recorded.set(row, at);
  }
  return recorded;
}

/**
 * A live final that has images gives them to the reply the transcript recorded for it when that has
 * none, before the live row goes: the recorded copy is the one row left, with the images the reader saw.
 * Master's keepingShownImages, which follows, covers the same words close in time.
 */
function carryingLiveFinals(rows: ChatMsg[], recorded: ReadonlyMap<ChatMsg, number>, onScreen: ChatMsg[]): ChatMsg[] {
  let result = rows;
  // Preserve only identities already established by reconciliation. Never
  // acknowledge a different run on the strength of a matching preview.
  const aliases = new Map<string, Pick<ChatMsg, 'reconciledRunId' | 'reconciledFinal'>>();
  for (const row of onScreen) {
    if (!row.terminalRunId) continue;
    if (row.reconciledRunId) aliases.set(row.terminalRunId, { reconciledRunId: row.reconciledRunId });
    else if (row.reconciledFinal) aliases.set(row.terminalRunId, { reconciledFinal: row.reconciledFinal });
  }
  for (const [live, at] of recorded) {
    const terminal = rows[at].terminalRunId;
    if (!terminal) continue;
    const id = live.liveFinal?.runId;
    if (!id) aliases.set(terminal, { reconciledFinal: { pinKey: messageKey(live), timestamp: live.timestamp.getTime() } });
    else if (id !== terminal) aliases.set(terminal, { reconciledRunId: id });
  }
  if (aliases.size) result = rows.map(row => {
    const alias = row.terminalRunId && aliases.get(row.terminalRunId);
    return alias && row.terminalPart === undefined ? { ...row, ...alias } : row;
  });
  const claimed = new Set<number>();
  for (const [live, at] of recorded) {
    if (!hasImages(live) || claimed.has(at) || hasImages(result[at])) continue;
    claimed.add(at);
    if (result === rows) result = [...rows];
    result[at] = {
      ...result[at],
      ...(live.images?.length ? { images: live.images } : {}),
      ...(live.extractedImages?.length ? { extractedImages: live.extractedImages } : {}),
    };
  }
  return result;
}

/** Whether the screen holds a live final the transcript has recorded since: showing the rows again removes it. */
export function holdsRecordedLiveFinal(onScreen: ChatMsg[], history: RoomHistory): boolean {
  if (!onScreen.some((row) => row.liveFinal)) return false;
  return recordedLiveFinals(onScreen, historyRows(history)).size > 0;
}

/**
 * The rows to show for the transcript held: its rows, with what only this screen
 * holds put back on top (prompts not sent yet, replies history has not recorded,
 * notices). A row on screen made from an entry held is dropped first: the
 * transcript's rows stand for it, however they were cut when it was made. So is a
 * live final once the transcript holds the reply that ended its run. `without`
 * names rows of the transcript that are not to be shown (a reply the live stream shows).
 */
export function screenRows(onScreen: ChatMsg[], history: RoomHistory, without?: (row: ChatMsg) => boolean): ChatMsg[] {
  const held = new Set(history.raw.map(entryId));
  const all = historyRows(history);
  const rows = without ? all.filter((row) => !without(row)) : all;
  // A live final goes only for a reply that is shown in its place
  const recorded = onScreen.some((row) => row.liveFinal) ? recordedLiveFinals(onScreen, rows) : new Map<ChatMsg, number>();
  const local = onScreen.filter((row) => {
    const entry = rowEntryId(row);
    if (entry !== null) return !held.has(entry);
    return !recorded.has(row);
  });
  // A row never loses the images it showed because a read answers its entry without them
  return keepUnsentMessages(local, keepingShownImages(carryingLiveFinals(rows, recorded, onScreen), onScreen));
}

/**
 * The rows of a read the stream bubble of the run going already shows: the predicate for
 * `screenRows`' `without`. `rows` are the rows of everything held, `read` the entries just read
 * and `streamed` the text streamed so far. Only rows of this read are looked at; thinking, tool rows,
 * what the agent delivered (a post, an image), anything with an image and a reply already on
 * screen always stay (see withoutStreamedReplies).
 */
export function streamedRowsOfRead(
  rows: readonly ChatMsg[],
  read: readonly ChatMessage[],
  onScreen: readonly ChatMsg[],
  streamed: string,
): (row: ChatMsg) => boolean {
  const entries = new Set(read.map(entryId));
  const ofRead = (row: ChatMsg) => entries.has(rowEntryId(row) ?? undefined);
  const kept = new Set(withoutStreamedReplies(rows.filter(ofRead), onScreen, streamed));
  return (row) => ofRead(row) && !kept.has(row);
}
