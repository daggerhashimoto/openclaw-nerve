/**
 * The invariant that loading history in pieces rests on: whatever is read, in whatever
 * order and cut anywhere, the rows of the transcript held are the rows one read of the
 * entries held gives. Checked at every cut point, with the shapes that make a turn
 * depend on entries a boundary can cut away (see src/test/fixtures/historyTranscripts.ts).
 */
import { describe, it, expect } from 'vitest';
import type { ChatMessage } from '@/types';
import type { ChatMsg } from '@/features/chat/types';
import { messageKey } from '../transcript/rows';
import { claudeCliTranscript, embeddedTranscript, mixedTranscript } from '@/test/fixtures/historyTranscripts';
import { processChatMessages, transcriptRowId } from './loadHistory';
import { keepUnsentMessages } from './mergeRecoveredTail';
import { clearRecoveredRows } from './oversizedRows';
import {
  absorbTail,
  hasEntryIds,
  historyRecordsSend,
  historyRows,
  holdsRecordedLiveFinal,
  joinsHeld,
  prependPage,
  readChatHistory,
  rowEntryId,
  rowsHoldSendReply,
  screenRows,
  startHistory,
  streamedRowsOfRead,
} from './historyPaging';
import type { ChatHistoryRead, RoomHistory } from './historyPaging';

const OPTIONS = { sessionKey: 'agent:main:main' };

/** Rows as a person sees them: ids that come from the transcript stay, generated ones do not matter. */
function shape(rows: ChatMsg[]): unknown[] {
  return rows.map((row) => ({ ...row, msgId: transcriptRowId(row) ?? '(generated)' }));
}

function read(raw: ChatMessage[], extra: Partial<ChatHistoryRead> = {}): ChatHistoryRead {
  return {
    raw,
    complete: false,
    olderCursor: 'cursor',
    sessionId: 'session-1',
    windowReset: false,
    run: { active: null, run: null },
    heartbeatAt: null,
    ...extra,
  };
}

const whole = (raw: ChatMessage[]) => shape(processChatMessages(raw, OPTIONS));
/** What a fresh load of these entries shows on screen: its rows with the guard that drops a prompt copy whose gateway row is there */
const onScreenWhole = (raw: ChatMessage[]) => shape(keepUnsentMessages([], processChatMessages(raw, OPTIONS)));
const shown = (history: RoomHistory) => shape(historyRows(history));

const TRANSCRIPTS: Array<[string, () => ChatMessage[]]> = [
  ['a Claude CLI agent', claudeCliTranscript],
  ['an embedded agent', embeddedTranscript],
  ['both in one session', mixedTranscript],
];

describe.each(TRANSCRIPTS)('history of %s', (_name, build) => {
  const all = build();
  const cuts = Array.from({ length: all.length - 1 }, (_, i) => i + 1);

  it('has entries with ids, and turns that need the invariant', () => {
    expect(hasEntryIds(all)).toBe(true);
    expect(processChatMessages(all, OPTIONS).length).toBeGreaterThan(10);
  });

  it('gives the rows of the whole transcript when an older page joins a tail, cut at every entry', () => {
    for (const cut of cuts) {
      const tail = startHistory(read(all.slice(cut)), OPTIONS);
      expect(shown(tail), `tail from entry ${cut}`).toEqual(whole(all.slice(cut)));
      const joined = prependPage(tail, { raw: all.slice(0, cut), olderCursor: null, sessionId: 'session-1' }, OPTIONS)!;
      expect(shown(joined), `tail from entry ${cut}, then the page before it`).toEqual(whole(all));
      expect(joined.start).toBe(true);
    }
  });

  it('gives the rows of the whole transcript after two older pages, cut at every pair of entries', () => {
    // Every pair for the short transcript; every third entry for the longer ones
    const stride = all.length > 30 ? 3 : 1;
    for (const second of cuts.filter((c) => c % stride === 0 || stride === 1)) {
      for (let first = 1; first < second; first += stride) {
        const tail = startHistory(read(all.slice(second)), OPTIONS);
        const one = prependPage(tail, { raw: all.slice(first, second), olderCursor: 'c2', sessionId: 'session-1' }, OPTIONS)!;
        expect(shown(one), `pages cut at ${first} and ${second}, after one page`).toEqual(whole(all.slice(first)));
        const two = prependPage(one, { raw: all.slice(0, first), olderCursor: null, sessionId: 'session-1' }, OPTIONS)!;
        expect(shown(two), `pages cut at ${first} and ${second}`).toEqual(whole(all));
      }
    }
  });

  it('gives the rows of the whole transcript when the pages are one entry each', () => {
    let history = startHistory(read(all.slice(-1)), OPTIONS);
    for (let i = all.length - 2; i >= 0; i--) {
      history = prependPage(history, { raw: [all[i]], olderCursor: i > 0 ? `c${i}` : null, sessionId: 'session-1' }, OPTIONS)!;
      expect(shown(history), `back to entry ${i}`).toEqual(whole(all.slice(i)));
    }
    expect(history.start).toBe(true);
    expect(history.pages).toBe(all.length - 1);
  });

  it('gives the rows of the union when a narrower read and a wider one are united, in either order, cut at every entry', () => {
    for (const cut of cuts) {
      const part = read(all.slice(cut));
      const full = read(all, { olderCursor: 'cursor-of-full' });
      const partThenFull = absorbTail(startHistory(part, OPTIONS), full, OPTIONS).history;
      expect(shown(partThenFull), `part from ${cut}, then the full read`).toEqual(whole(all));
      const fullThenPart = absorbTail(startHistory(full, OPTIONS), part, OPTIONS).history;
      expect(shown(fullThenPart), `the full read, then part from ${cut}`).toEqual(whole(all));
    }
  });

  it('shows the rows of the whole transcript on screen after any two reads, whichever came first, cut at every entry', () => {
    // As the hook chains them: what is on screen from the first read goes in with the second
    for (const cut of cuts) {
      const part = read(all.slice(cut));
      const full = read(all, { olderCursor: 'cursor-of-full' });
      const partHeld = startHistory(part, OPTIONS);
      const fullHeld = startHistory(full, OPTIONS);
      const partOnScreen = screenRows([], partHeld);
      expect(shape(screenRows(partOnScreen, absorbTail(partHeld, full, OPTIONS).history)), `part from ${cut} on screen, then the full read`).toEqual(onScreenWhole(all));
      expect(shape(screenRows(screenRows([], fullHeld), absorbTail(fullHeld, part, OPTIONS).history)), `the full read on screen, then part from ${cut}`).toEqual(onScreenWhole(all));
      const paged = prependPage(partHeld, { raw: all.slice(0, cut), olderCursor: null, sessionId: 'session-1' }, OPTIONS)!;
      expect(shape(screenRows(partOnScreen, paged)), `part from ${cut} on screen, then the page before it`).toEqual(onScreenWhole(all));
    }
  });

  it('gives the rows of the union when two windows that overlap are united, in either order', () => {
    for (const end of cuts) {
      const start = Math.max(0, end - Math.ceil(all.length / 2));
      const older = read(all.slice(0, end));
      const newer = read(all.slice(start));
      if (start >= end) continue;
      const union = whole(all);
      expect(shown(absorbTail(startHistory(older, OPTIONS), newer, OPTIONS).history), `[0,${end}) then [${start},end)`).toEqual(union);
      expect(shown(absorbTail(startHistory(newer, OPTIONS), older, OPTIONS).history), `[${start},end) then [0,${end})`).toEqual(union);
    }
  });

  it('gives the rows of the whole transcript for the two reads a room opens with, the second wider', () => {
    for (const first of [3, 7, 12, 20]) {
      if (first >= all.length) continue;
      for (const second of [first + 1, first + 9, all.length]) {
        const opened = startHistory(read(all.slice(-first)), OPTIONS);
        const full = absorbTail(opened, read(all.slice(-Math.min(second, all.length)), { complete: second >= all.length }), OPTIONS).history;
        expect(shown(full), `first ${first}, then ${second}`).toEqual(whole(all.slice(-Math.min(second, all.length))));
      }
    }
  });

  it('keeps the rows of turns an arriving read leaves as they are, the same objects', () => {
    const cut = Math.floor(all.length / 2);
    const tail = startHistory(read(all.slice(cut)), OPTIONS);
    const joined = prependPage(tail, { raw: all.slice(0, cut), olderCursor: null, sessionId: 'session-1' }, OPTIONS)!;
    const before = new Set(historyRows(tail));
    const kept = historyRows(joined).filter((row) => before.has(row));
    // Everything but the turn the page cut shows the rows the tail already had
    expect(kept.length).toBeGreaterThanOrEqual(historyRows(tail).length - 8);
    const again = absorbTail(joined, read(all.slice(cut)), OPTIONS).history;
    expect(historyRows(again).every((row, i) => row === historyRows(joined)[i])).toBe(true);
  });
});

describe('uniting a read with the transcript held', () => {
  const all = claudeCliTranscript();

  it('keeps entries newer than a stale read, and takes the newest copy of an entry the read holds', () => {
    const held = startHistory(read(all), OPTIONS);
    const stale = all.slice(5, 20).map((entry, i) => (i === 3 ? { ...entry, text: 'revised' } : entry)) as ChatMessage[];
    const united = absorbTail(held, read(stale), OPTIONS).history;
    expect(united.raw.map((entry) => entry.__openclaw?.id)).toEqual(all.map((entry) => entry.__openclaw?.id));
    expect(united.raw[8]).toBe(stale[3]);
  });

  it('drops entries inside the read that the read no longer holds', () => {
    const held = startHistory(read(all), OPTIONS);
    const without = [...all.slice(10, 14), ...all.slice(15, 30)];
    const united = absorbTail(held, read(without), OPTIONS).history;
    expect(united.raw.map((entry) => entry.__openclaw?.id)).not.toContain(all[14].__openclaw?.id);
    expect(united.raw).toHaveLength(all.length - 1);
  });

  it('starts over, and says older pages were dropped, when the read shares no entry with what is held', () => {
    const held = prependPage(
      startHistory(read(all.slice(30)), OPTIONS),
      { raw: all.slice(10, 30), olderCursor: 'c-before', sessionId: 'session-1' },
      OPTIONS,
    )!;
    expect(held.pages).toBe(1);
    const elsewhere = read(all.slice(2, 8), { olderCursor: 'c-elsewhere' });
    const result = absorbTail(held, elsewhere, OPTIONS);
    expect(result.dropped).toBe(true);
    expect(result.history.raw).toEqual(elsewhere.raw);
    expect(result.history.cursor).toBe('c-elsewhere');
    expect(result.history.pages).toBe(0);
  });

  it('starts over when the gateway names another conversation', () => {
    const held = prependPage(
      startHistory(read(all.slice(30)), OPTIONS),
      { raw: all.slice(10, 30), olderCursor: 'c-before', sessionId: 'session-1' },
      OPTIONS,
    )!;
    const result = absorbTail(held, read(all.slice(25), { sessionId: 'session-2' }), OPTIONS);
    expect(result.dropped).toBe(true);
    expect(result.history.raw).toHaveLength(all.length - 25);
  });

  it('starts over, even for an empty read, when the gateway names another conversation', () => {
    const held = startHistory(read(all.slice(30), { sessionId: 'session-1' }), OPTIONS);
    const result = absorbTail(held, read([], { sessionId: 'session-2', complete: true, olderCursor: null }), OPTIONS);
    expect(result.history.raw).toEqual([]);
    expect(result.replaced).toBe(true);
    // An empty read that names no conversation says nothing
    expect(absorbTail(held, read([], { sessionId: null }), OPTIONS)).toMatchObject({ history: held, replaced: false });
  });

  it('knows whether a read shares an entry with what is held', () => {
    const held = startHistory(read(all.slice(20)), OPTIONS);
    expect(joinsHeld(held, all.slice(25))).toBe(true);
    expect(joinsHeld(held, all.slice(5, 21))).toBe(true);
    expect(joinsHeld(held, all.slice(2, 8))).toBe(false);
    // Nothing held, nothing to join
    expect(joinsHeld(null, all.slice(2, 8))).toBe(true);
    expect(joinsHeld(held, [])).toBe(true);
  });

  it('does not say anything was dropped when no older page was loaded', () => {
    const held = startHistory(read(all.slice(30)), OPTIONS);
    const result = absorbTail(held, read(all.slice(2, 8)), OPTIONS);
    expect(result.dropped).toBe(false);
    expect(result.replaced).toBe(true);
    expect(result.history.raw).toHaveLength(6);
  });

  it('keeps the cursor of the oldest page loaded when a tail read lands, and takes the read\'s when it reaches higher', () => {
    const tail = startHistory(read(all.slice(30), { olderCursor: 'c-tail' }), OPTIONS);
    const paged = prependPage(tail, { raw: all.slice(10, 30), olderCursor: 'c-page', sessionId: 'session-1' }, OPTIONS)!;
    expect(absorbTail(paged, read(all.slice(35), { olderCursor: 'c-newer' }), OPTIONS).history.cursor).toBe('c-page');

    const narrow = startHistory(read(all.slice(40), { olderCursor: 'c-40' }), OPTIONS);
    expect(absorbTail(narrow, read(all.slice(25), { olderCursor: 'c-25' }), OPTIONS).history.cursor).toBe('c-25');
    expect(absorbTail(narrow, read(all, { olderCursor: null, complete: true }), OPTIONS)).toMatchObject({
      history: { cursor: null, start: true },
    });
  });

  it('takes the cursor and the start from a read that begins at the first entry held', () => {
    const [, b, c, d] = all;
    // [B, C] with a cursor; a complete read of [B, C, D] has none: nothing older is left
    const withCursor = startHistory(read([b, c], { olderCursor: 'c', complete: false }), OPTIONS);
    expect(withCursor.cursor).toBe('c');
    const complete = absorbTail(withCursor, read([b, c, d], { olderCursor: null, complete: true }), OPTIONS).history;
    expect(complete).toMatchObject({ cursor: null, start: true });

    // [B, C] with no cursor (an older gateway answered it); the read of [B, C, D] has one
    const withoutCursor = startHistory(read([b, c], { olderCursor: null, complete: false }), OPTIONS);
    expect(withoutCursor.cursor).toBeNull();
    const supplied = absorbTail(withoutCursor, read([b, c, d], { olderCursor: 'c2', complete: false }), OPTIONS).history;
    expect(supplied).toMatchObject({ cursor: 'c2', start: false });

    // A read that begins after the first entry held says nothing of what is before it
    expect(absorbTail(withCursor, read([c, d], { olderCursor: 'later', complete: false }), OPTIONS).history.cursor).toBe('c');
  });

  it('reads an empty page as no change, and joins the entries of a page only once', () => {
    const tail = startHistory(read(all.slice(30)), OPTIONS);
    expect(absorbTail(tail, read([]), OPTIONS).history).toBe(tail);
    const joined = prependPage(tail, { raw: all.slice(10, 40), olderCursor: 'c', sessionId: null }, OPTIONS)!;
    expect(joined.raw.map((entry) => entry.__openclaw?.id)).toEqual(all.slice(10).map((entry) => entry.__openclaw?.id));
    const empty = prependPage(joined, { raw: [], olderCursor: 'c-more', sessionId: null }, OPTIONS)!;
    expect(empty.raw).toBe(joined.raw);
    expect(empty.cursor).toBe('c-more');
    expect(empty.pages).toBe(joined.pages);
  });

  it('pages nothing for entries without ids', () => {
    const noIds = all.slice(0, 5).map((entry) => ({ ...entry, __openclaw: undefined })) as ChatMessage[];
    expect(startHistory(read(noIds), OPTIONS).cursor).toBeNull();
    expect(prependPage(startHistory(read(all.slice(5)), OPTIONS), { raw: noIds, olderCursor: 'c', sessionId: null }, OPTIONS)).toBeNull();
  });
});

describe('rows on screen', () => {
  const all = claudeCliTranscript();

  it('are the rows of the transcript held when nothing local is on screen', () => {
    const history = startHistory(read(all), OPTIONS);
    expect(shape(screenRows([], history))).toEqual(onScreenWhole(all));
  });

  it('drop rows an earlier, narrower read made of entries held now, and keep rows only this screen holds', () => {
    const part = startHistory(read(all.slice(12)), OPTIONS);
    const onScreen = screenRows([], part);
    const live: ChatMsg = {
      msgId: 'live-1',
      role: 'assistant',
      html: 'late',
      rawText: 'A reply history does not hold yet',
      timestamp: new Date(Number(all[all.length - 1].timestamp) + 60_000),
    };
    const full = absorbTail(part, read(all), OPTIONS).history;
    const rows = screenRows([...onScreen, live], full);
    expect(shape(rows.slice(0, -1))).toEqual(onScreenWhole(all));
    expect(rows.at(-1)).toBe(live);
    expect(new Set(rows.map((row) => row.msgId)).size).toBe(rows.length);
  });

  it('drops a live final once the transcript holds the reply that ended its run, whatever its text and time say', () => {
    const history = startHistory(read(all), OPTIONS);
    const final = (runId: string, text: string, late: number): ChatMsg => ({
      msgId: `live-${runId}-${late}`,
      role: 'assistant',
      html: text,
      rawText: text,
      timestamp: new Date(Number(all.at(-1)!.timestamp) + late),
      liveFinal: runId ? { runId } : {},
    });
    // run-2's reply is in the transcript; run-99's is not
    const late = final('run-2', 'The preview is up on port 3197.', 85_000);
    const reworded = final('run-2', 'The preview is up on port 3197. Done.', 500);
    const unrecorded = final('run-99', 'A reply history does not hold', 1_000);
    expect(holdsRecordedLiveFinal([late], history)).toBe(true);
    expect(holdsRecordedLiveFinal([unrecorded], history)).toBe(false);
    expect(holdsRecordedLiveFinal([], history)).toBe(false);

    const rows = screenRows([late, reworded, unrecorded], history);
    expect(rows).not.toContain(late);
    expect(rows).not.toContain(reworded);
    expect(rows.at(-1)).toBe(unrecorded);
    expect(rows.filter((row) => row.rawText.startsWith('The preview is up on port 3197'))).toHaveLength(1);
  });

  it('drops a live final whose frame names another run, or none, when the current turn\'s recorded ending reply has its words', () => {
    const history = startHistory(read(all), OPTIONS);
    const final = (runId: string | undefined, text: string, late: number): ChatMsg => ({
      msgId: `live-${runId}-${late}`,
      role: 'assistant',
      html: text,
      rawText: text,
      timestamp: new Date(Number(all.at(-1)!.timestamp) + late),
      liveFinal: runId ? { runId } : {},
    });
    // The newest turn ends with "You are welcome." (run-7); an older one with "The preview is up on port 3197." (run-2)
    const otherRun = final('client-run-9', 'You are welcome.', 85_000);
    const noRun = final(undefined, 'You are  welcome.', 300_000);
    const reworded = final('client-run-9', 'You are very welcome.', 500);
    const olderTurn = final('client-run-9', 'The preview is up on port 3197.', 1_000);
    expect(holdsRecordedLiveFinal([otherRun], history)).toBe(true);
    expect(holdsRecordedLiveFinal([reworded], history)).toBe(false);

    const rows = screenRows([otherRun, noRun, reworded, olderTurn], history);
    expect(rows).not.toContain(otherRun);
    expect(rows).not.toContain(noRun);
    // Other words, or the words of an older turn's reply, are another reply
    expect(rows).toContain(reworded);
    expect(rows).toContain(olderTurn);
  });

  it('keeps the images a row showed when a read answers its entry without them, and a prompt\'s local preview on its recorded copy', () => {
    const history = startHistory(read(all), OPTIONS);
    const rows = screenRows([], history);
    const image = { mimeType: 'image/png', content: 'AAAA', preview: 'data:image/png;base64,AAAA', name: 'image' };
    const reply = rows.find((row) => row.role === 'assistant' && transcriptRowId(row) !== null)!;
    const recorded = rows.find((row) => row.role === 'user' && row.idempotencyKey === 'k1:user')!;
    const onScreen = rows.map((row) => {
      if (row === reply) return { ...row, images: [image] };
      return row;
    });
    const preview: ChatMsg = { msgId: 'local-1', role: 'user', html: 'x', rawText: recorded.rawText, timestamp: recorded.timestamp, tempId: 'k1', images: [image] };

    const next = screenRows([...onScreen, preview], history);
    expect(next.find((row) => row.msgId === reply.msgId)?.images).toEqual([image]);
    expect(next.find((row) => row.msgId === recorded.msgId)?.images).toEqual([image]);
    // Nothing else grew images
    expect(next.filter((row) => row.images?.length).length).toBe(2);
  });

  it('drops the rows of a read the stream bubble shows, and keeps deliveries, images, thinking and tool rows', () => {
    const history = startHistory(read(all), OPTIONS);
    const rows = historyRows(history);
    const streamed = 'The build box has 80G free on /srv.';
    const reply = rows.find((row) => row.rawText === streamed)!;
    // Rows of the same entry as the reply, so they are rows of the read; each holds more than its text, or is not a reply
    const entry = reply.msgId!.slice(2).replace(/-\d+$/, '');
    const variant = (n: number, patch: Partial<ChatMsg>): ChatMsg => ({ ...reply, msgId: `h-${entry}-${n}`, ...patch });
    const delivered = variant(11, { delivered: true });
    const withImage = variant(12, { images: [{ mimeType: 'image/png', content: 'AAAA', preview: 'data:,', name: 'image' }] });
    const thinking = variant(13, { isThinking: true });
    const narration = variant(14, { intermediate: true });
    const toolRow = variant(15, { role: 'tool', rawText: streamed, html: streamed });
    const stack = [...rows, delivered, withImage, thinking, narration, toolRow];
    const readEntries = all.filter((message) => message.__openclaw?.id === entry);
    expect(readEntries).toHaveLength(1);

    const without = streamedRowsOfRead(stack, readEntries, [], streamed);
    expect(without(reply)).toBe(true);
    // Rows that hold more than the text the bubble shows stay, though they are rows of this read
    for (const row of [delivered, withImage, thinking, narration, toolRow]) {
      expect(rowEntryId(row), row.msgId).toBe(entry);
      expect(without(row), row.msgId).toBe(false);
    }
    // A row of an older read is never taken out
    expect(streamedRowsOfRead(stack, [], [], streamed)(reply)).toBe(false);
    // Nor is a reply the screen already shows
    expect(streamedRowsOfRead(stack, readEntries, [reply], streamed)(reply)).toBe(false);
  });

  it('matches a live final to a recorded reply by its words only within the live final\'s own turn', () => {
    // The transcript ends at the first turn's reply ("The build box has 80G free on /srv."); the next prompt is
    // on screen but not recorded yet, and the reply to it happens to have the same words
    const history = startHistory(read(all.slice(0, 6)), OPTIONS);
    const asTurn = screenRows([], history);
    const prompt = (tempId: string): ChatMsg => ({ msgId: `local-${tempId}`, role: 'user', html: 'next', rawText: 'next', timestamp: new Date(Number(all[5].timestamp) + 5_000), tempId });
    const final = (runId?: string): ChatMsg => ({
      msgId: 'live-b',
      role: 'assistant',
      html: '',
      rawText: 'The build box has 80G free on /srv.',
      timestamp: new Date(Number(all[5].timestamp) + 60_000),
      liveFinal: runId ? { runId } : {},
    });

    // Prompt B is on screen, not in the transcript: the final answers B, not A
    for (const live of [final('client-run-9'), final()]) {
      const rows = screenRows([...asTurn, prompt('k2'), live], history);
      expect(rows).toContain(live);
      expect(holdsRecordedLiveFinal([...asTurn, prompt('k2'), live], history)).toBe(false);
    }
    // Prompt A's own late final, with no prompt after it, is its copy
    const late = final('client-run-9');
    expect(screenRows([...asTurn, late], history)).not.toContain(late);
    // The run the frame names is recorded: that is the same reply whatever the words
    const exact = { ...final('run-1'), rawText: 'other words' };
    expect(screenRows([...asTurn, prompt('k2'), exact], history)).not.toContain(exact);

    // Prompt B recorded: its turn is the one that counts, and it has no reply yet
    const next = startHistory(read([...all.slice(0, 6), {
      role: 'user',
      content: 'next',
      timestamp: Number(all[5].timestamp) + 5_000,
      idempotencyKey: 'k2:user',
      __openclaw: { id: 'e-next', idempotencyKey: 'k2:user' },
    } as unknown as ChatMessage]), OPTIONS);
    const rowsNext = screenRows([...screenRows([], next), final('client-run-9')], next);
    expect(rowsNext.at(-1)?.msgId).toBe('live-b');
  });

  it('leaves one row, with the images of the live final, when the recorded copy of the reply has none', () => {
    const history = startHistory(read(all), OPTIONS);
    const image = { mimeType: 'image/png', content: 'AAAA', preview: 'data:image/png;base64,AAAA', name: 'image' };
    const lateBy = (ms: number) => new Date(Number(all.at(-1)!.timestamp) + ms);
    // run-2's reply ends an earlier turn; run-7's ("You are welcome.") ends the newest
    const finals: Array<[string, ChatMsg]> = [
      ['the run the transcript names, the same words', { msgId: 'live-a', role: 'assistant', html: '', rawText: 'You are welcome.', timestamp: lateBy(2_000), liveFinal: { runId: 'run-7' }, images: [image] }],
      ['the run the transcript names, other words, minutes late', { msgId: 'live-b', role: 'assistant', html: '', rawText: 'You are welcome. Done.', timestamp: lateBy(300_000), liveFinal: { runId: 'run-7' }, images: [image] }],
      ['another run, the same words, minutes late', { msgId: 'live-c', role: 'assistant', html: '', rawText: 'You are  welcome.', timestamp: lateBy(300_000), liveFinal: { runId: 'client-run-9' }, images: [image] }],
      ['no run, the same words, minutes late', { msgId: 'live-d', role: 'assistant', html: '', rawText: 'You are welcome.', timestamp: lateBy(300_000), liveFinal: {}, extractedImages: [{ url: '/api/files?path=a.png', alt: 'a' }] }],
    ];
    for (const [name, live] of finals) {
      const rows = screenRows([live], history);
      const copies = rows.filter((row) => row.role === 'assistant' && row.terminalRunId === 'run-7');
      expect(copies, name).toHaveLength(1);
      if (live.liveFinal?.runId === 'client-run-9') {
        expect(copies[0].reconciledRunId).toBe('client-run-9');
        expect(screenRows(rows, history).find(row => row.terminalRunId === 'run-7')?.reconciledRunId).toBe('client-run-9');
      }
      if (!live.liveFinal?.runId) {
        const identity = { pinKey: messageKey(live), timestamp: live.timestamp.getTime() };
        expect(copies[0].reconciledRunId).toBeUndefined();
        expect(copies[0].reconciledFinal).toEqual(identity);
        expect(screenRows(rows, history).find(row => row.terminalRunId === 'run-7')?.reconciledFinal).toEqual(identity);
      }
      expect(rows, name).not.toContain(live);
      expect(copies[0].images ?? copies[0].extractedImages, name).toEqual(live.images ?? live.extractedImages);
      expect(rows.filter((row) => row.rawText.startsWith('You are')), name).toHaveLength(1);
    }
  });

  it('reads the entry a row was made from', () => {
    const rows = processChatMessages(all, OPTIONS);
    const ids = new Set(all.map((entry) => entry.__openclaw?.id));
    for (const row of rows) expect(ids.has(rowEntryId(row) ?? '')).toBe(true);
    expect(rowEntryId({ role: 'assistant', html: '', rawText: '', timestamp: new Date(), msgId: 'live-1' })).toBeNull();
  });

  it('reconciles ACP live finals (foreground lag and background return) and image-only replies without duplicating', () => {
    const runId = '35ce64cb-1bd0-4f5f-8739-5422a6037d4f';
    const baseTs = 1_798_511_800_000;
    const acpEntries: ChatMessage[] = [
      {
        role: 'user',
        content: 'do it again',
        timestamp: baseTs,
        idempotencyKey: `${runId}:user`,
        __openclaw: { id: 'u-acp-1', idempotencyKey: `${runId}:user` },
      },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'All passed.' },
          { type: 'text', text: '\n\nDone — 314/314 tests passed and lint is clean. How did that look live?' },
        ],
        stopReason: 'stop',
        timestamp: baseTs + 10_000,
        idempotencyKey: 'u-acp-1:acp:turn-1:acp:assistant',
        __openclaw: { id: 'a-acp-1', runId, idempotencyKey: 'u-acp-1:acp:turn-1:acp:assistant' },
      },
    ];
    const history = startHistory(read(acpEntries), OPTIONS);

    // 1. Background live final (user returned from another room) with 660ms timestamp delta
    const bgLive: ChatMsg = {
      msgId: 'live-bg',
      role: 'assistant',
      html: '<p>Done — 314/314 tests passed and lint is clean. How did that look live?</p>',
      rawText: 'Done — 314/314 tests passed and lint is clean. How did that look live?',
      timestamp: new Date(baseTs + 10_660),
      liveFinal: { runId, background: true },
    };
    const afterBg = screenRows([bgLive], history);
    expect(afterBg.filter((row) => row.rawText.includes('314/314'))).toHaveLength(1);
    expect(afterBg).not.toContain(bgLive);

    // 2. Foreground live final arriving 18s after history timestamp (slow ACP persistence)
    const slowLive: ChatMsg = {
      msgId: 'live-slow',
      role: 'assistant',
      html: '<p>Done — 314/314 tests passed and lint is clean. How did that look live?</p>',
      rawText: 'Done — 314/314 tests passed and lint is clean. How did that look live?',
      timestamp: new Date(baseTs + 28_000),
      liveFinal: { runId },
    };
    const afterSlow = screenRows([slowLive], history);
    expect(afterSlow.filter((row) => row.rawText.includes('314/314'))).toHaveLength(1);
    expect(afterSlow).not.toContain(slowLive);

    // 3. Screenshot-only reply (rawText === '') reconciled by image URL when frame names another run
    const shotEntries: ChatMessage[] = [
      {
        role: 'user',
        content: 'show screenshot',
        timestamp: baseTs,
        __openclaw: { id: 'u-shot' },
      },
      {
        role: 'assistant',
        content: [{ type: 'text', text: '![Preview](/home/ubuntu/shot.png)' }],
        stopReason: 'stop',
        timestamp: baseTs + 5_000,
        __openclaw: { id: 'a-shot', runId: 'run-shot', runTerminal: true },
      },
    ];
    const shotHistory = startHistory(read(shotEntries), OPTIONS);
    const liveShot: ChatMsg = {
      msgId: 'live-shot',
      role: 'assistant',
      html: '',
      rawText: '',
      extractedImages: [{ url: '/api/files?path=%2Fhome%2Fubuntu%2Fshot.png', alt: 'Preview' }],
      timestamp: new Date(baseTs + 25_000),
      liveFinal: { runId: 'other-client-run' },
    };
    const afterShot = screenRows([liveShot], shotHistory);
    expect(afterShot.filter((row) => row.extractedImages?.length)).toHaveLength(1);
    expect(afterShot).not.toContain(liveShot);
  });
});

describe('reading a page', () => {
  const entries = claudeCliTranscript().slice(0, 4);

  it('asks for the newest entries, or with a cursor for the page before them', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const rpc = async (_method: string, params: Record<string, unknown>) => {
      calls.push(params);
      return { messages: entries, olderCursor: 'history-page:abc', sessionId: 'sid', hasMore: true };
    };
    const tail = await readChatHistory({ rpc, sessionKey: 'k', limit: 100, maxBytes: 262_144 });
    expect(calls[0]).toEqual({ sessionKey: 'k', limit: 100, maxBytes: 262_144 });
    expect(tail).toMatchObject({ complete: false, olderCursor: 'history-page:abc', sessionId: 'sid', windowReset: false });
    expect(tail.raw).toBe(entries);

    await readChatHistory({ rpc, sessionKey: 'k', limit: 200, cursor: 'history-page:abc' });
    expect(calls[1]).toEqual({ sessionKey: 'k', limit: 200, cursor: 'history-page:abc' });
  });

  it('reads a row the gateway cut short whole, in the tail read and in a page, before anything is united with it', async () => {
    clearRecoveredRows();
    const placeholder = (id: string) => ({ role: 'assistant', content: [{ type: 'text', text: '[chat.history omitted: message too large]' }], timestamp: 1, __openclaw: { id, truncated: true } });
    const whole = (id: string) => ({ role: 'assistant', content: [{ type: 'text', text: `the whole of ${id}` }, { type: 'image', url: '/api/chat/media/outgoing/x', alt: 'a' }], timestamp: 1, __openclaw: { id } });
    const asked: Array<Record<string, unknown>> = [];
    const rpc = async (method: string, params: Record<string, unknown>) => {
      asked.push({ method, ...params });
      if (method === 'chat.message.get') return { message: whole(String(params.messageId)) };
      return params.cursor
        ? { messages: [placeholder('old-1'), entries[1]], sessionId: 'sid' }
        : { messages: [placeholder('new-1'), entries[2]], olderCursor: 'c', hasMore: true, sessionId: 'sid' };
    };
    const tail = await readChatHistory({ rpc, sessionKey: 'k', limit: 100 });
    const page = await readChatHistory({ rpc, sessionKey: 'k', limit: 200, cursor: 'c' });

    expect(tail.raw[0]).toMatchObject({ content: [{ text: 'the whole of new-1' }, { type: 'image' }], __openclaw: { id: 'new-1' } });
    expect(page.raw[0]).toMatchObject({ content: [{ text: 'the whole of old-1' }, { type: 'image' }] });
    expect(asked.filter((call) => call.method === 'chat.message.get').map((call) => call.messageId)).toEqual(['new-1', 'old-1']);
    // It is the whole entry that is united, so the row made of it has its text and image
    const history = prependPage(startHistory(tail, OPTIONS), page, OPTIONS)!;
    expect(historyRows(history).some((row) => row.rawText.includes('the whole of old-1'))).toBe(true);
  });

  it('reports the newest heartbeat among the entries it read, or none', async () => {
    const newer = Date.parse('2026-11-24T19:35:00Z');
    const heartbeat = (timestamp: number, id: string) => ({
      role: 'assistant' as const,
      timestamp,
      content: [{ type: 'toolCall' as const, id, name: 'heartbeat_respond', arguments: {} }],
    });
    const answer = (messages: ChatMessage[]) => async () => ({ messages });

    const withHeartbeats = await readChatHistory({
      rpc: answer([heartbeat(Date.parse('2026-11-24T19:05:00Z'), 'hb-old'), heartbeat(newer, 'hb-new')]),
      sessionKey: 'k',
      limit: 100,
    });
    const without = await readChatHistory({ rpc: answer(entries), sessionKey: 'k', limit: 100 });

    expect(withHeartbeats.heartbeatAt).toBe(newer);
    expect(without.heartbeatAt).toBeNull();
  });

  it('knows a tail read holds the whole transcript by hasMore, or by fewer entries than asked for', async () => {
    const answer = (res: object) => async () => res;
    expect((await readChatHistory({ rpc: answer({ messages: entries, hasMore: false }), sessionKey: 'k', limit: 2 })).complete).toBe(true);
    expect((await readChatHistory({ rpc: answer({ messages: entries, hasMore: true }), sessionKey: 'k', limit: 100 })).complete).toBe(false);
    expect((await readChatHistory({ rpc: answer({ messages: entries }), sessionKey: 'k', limit: 100 })).complete).toBe(true);
    expect((await readChatHistory({ rpc: answer({ messages: entries }), sessionKey: 'k', limit: 4 })).complete).toBe(false);
  });

  it('knows a cursor page reaches the start only by the cursor it lacks, and reads a window reset', async () => {
    const answer = (res: object) => async () => res;
    const more = await readChatHistory({ rpc: answer({ messages: [], olderCursor: 'c' }), sessionKey: 'k', limit: 200, cursor: 'x' });
    expect(more).toMatchObject({ complete: false, olderCursor: 'c', raw: [] });
    const start = await readChatHistory({ rpc: answer({ messages: entries }), sessionKey: 'k', limit: 200, cursor: 'x' });
    expect(start).toMatchObject({ complete: true, olderCursor: null });
    const reset = await readChatHistory({ rpc: answer({ messages: entries, windowReset: true, olderCursor: 'n' }), sessionKey: 'k', limit: 200, cursor: 'x' });
    expect(reset.windowReset).toBe(true);
    expect((await readChatHistory({ rpc: answer(null as unknown as object), sessionKey: 'k', limit: 2 })).raw).toEqual([]);
  });
});

describe('recognising a send history recorded', () => {
  const row = (extra: Partial<ChatMessage>): ChatMessage => ({ role: 'user', content: 'Hello', timestamp: 1, ...extra });

  it('knows the row a 2026.9 gateway records for a chat.send prompt', () => {
    expect(historyRecordsSend([row({ idempotencyKey: 'send-1:user' })], 'send-1')).toBe(true);
  });

  it('accepts the bare key and the key the gateway copies into the entry metadata', () => {
    expect(historyRecordsSend([row({ idempotencyKey: 'send-1' })], 'send-1')).toBe(true);
    expect(historyRecordsSend([row({ __openclaw: { idempotencyKey: 'send-1:user' } })], 'send-1')).toBe(true);
  });

  it('does not mistake another send, or a reply, for this prompt', () => {
    expect(historyRecordsSend([row({ idempotencyKey: 'send-2:user' })], 'send-1')).toBe(false);
    expect(historyRecordsSend([{ role: 'assistant', content: 'Sure', idempotencyKey: 'send-1:user' }], 'send-1')).toBe(false);
    expect(historyRecordsSend([row({ content: 'Hello' })], 'send-1')).toBe(false);
  });
});

describe('recognising the reply to a send', () => {
  const prompt = (key: string, id: string): ChatMessage => ({ role: 'user', content: 'Hello', timestamp: 1, idempotencyKey: `${key}:user`, __openclaw: { id } });
  const ending = (runId: string, id: string): ChatMessage => ({ role: 'assistant', content: [{ type: 'text', text: 'Hi there' }], timestamp: 2, __openclaw: { id, runId, runTerminal: true } });
  const narration = (id: string): ChatMessage => ({ role: 'assistant', content: [{ type: 'text', text: 'Working on it' }], timestamp: 2, __openclaw: { id } });
  const rows = (raw: ChatMessage[]) => processChatMessages(raw, OPTIONS);

  it('finds the reply that ended the run, after the prompt, under the run id the gateway gave it', () => {
    expect(rowsHoldSendReply(rows([prompt('send-1', 'u1'), ending('run-9', 'a1')]), 'send-1')).toBe(true);
  });

  it('finds the reply marked with the send key wherever it is', () => {
    expect(rowsHoldSendReply(rows([ending('send-1', 'a1')]), 'send-1')).toBe(true);
  });

  it('does not take the prompt alone, narration, or a reply to another prompt for it', () => {
    expect(rowsHoldSendReply(rows([prompt('send-1', 'u1')]), 'send-1')).toBe(false);
    expect(rowsHoldSendReply(rows([prompt('send-1', 'u1'), narration('a1')]), 'send-1')).toBe(false);
    // A reply before the prompt, and the reply to a later prompt, are not this send's
    expect(rowsHoldSendReply(rows([ending('run-8', 'a0'), prompt('send-1', 'u1')]), 'send-1')).toBe(false);
    expect(rowsHoldSendReply(rows([prompt('send-1', 'u1'), prompt('send-2', 'u2'), ending('run-9', 'a1')]), 'send-1')).toBe(false);
  });

  it('does not take words the model only stopped on for the end of the run', () => {
    const stopped: ChatMessage = { ...ending('send-1', 'a1'), stopReason: 'stop', __openclaw: { id: 'a1', runId: 'send-1' } };
    const held = rows([prompt('send-1', 'u1'), stopped]);
    expect(held.at(-1)).toMatchObject({ terminalRunId: 'send-1', terminalInferred: true });
    expect(rowsHoldSendReply(held, 'send-1')).toBe(false);
  });
});

describe('replies that say the same thing', () => {
  // Recent, so a prompt sent from here is still inside the time a read may not hold it yet
  const T = Date.now() - 90_000;
  const CAPTION = 'Here is the screenshot.';
  const shot = (name: string) => ({ mimeType: 'image/png', content: name, preview: `data:image/png;base64,${name}`, name });

  const prompt = (key: string, id: string, at: number): ChatMessage => ({
    role: 'user', content: `Ask ${key}`, timestamp: T + at, idempotencyKey: `${key}:user`, __openclaw: { id, idempotencyKey: `${key}:user` },
  });
  const reply = (runId: string, id: string, at: number, text = CAPTION, meta: Record<string, unknown> = { runTerminal: true }): ChatMessage => ({
    role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: T + at, __openclaw: { id, runId, ...meta },
  });
  const call = (runId: string, id: string, at: number): ChatMessage => ({
    role: 'assistant', content: [{ type: 'toolCall', id: `call-${id}`, name: 'exec', arguments: { command: 'ls' } }], stopReason: 'toolUse', timestamp: T + at, __openclaw: { id, runId },
  });
  const sent = (key: string, at: number): ChatMsg => ({ msgId: `local-${key}`, role: 'user', html: '', rawText: `Ask ${key}`, timestamp: new Date(T + at), tempId: key });
  const live = (runId: string | undefined, at: number, more: Partial<ChatMsg> = {}): ChatMsg => ({
    msgId: `live-${runId ?? 'none'}-${at}`, role: 'assistant', html: '', rawText: CAPTION, timestamp: new Date(T + at), liveFinal: runId ? { runId } : {}, ...more,
  });
  const replies = (rows: ChatMsg[]) => rows.filter((row) => row.role === 'assistant');

  it.each([5_000, 20_000, 59_000])('keeps the answer to the next prompt when a stale read ends at the same answer %d ms before it', (apart) => {
    const history = startHistory(read([prompt('a', 'u-a', 0), reply('a', 'a-a', 1_000)]), OPTIONS);
    const answer = live('b', 1_000 + apart);

    const rows = screenRows([...historyRows(history), sent('b', 1_500), answer], history);

    expect(rows.filter((row) => row.role === 'assistant').map((row) => row.msgId)).toEqual(['h-a-a-0', answer.msgId]);
    expect(rows.some((row) => row.tempId === 'b')).toBe(true);
    // Read again, it is still there, and the read that records it leaves one copy of each
    expect(screenRows(rows, history)).toContain(answer);
    const caughtUp = absorbTail(history, read([prompt('a', 'u-a', 0), reply('a', 'a-a', 1_000), prompt('b', 'u-b', 1_500), reply('b', 'a-b', 1_000 + apart)]), OPTIONS).history;
    expect(screenRows(rows, caughtUp).map((row) => row.msgId)).toEqual(['h-u-a-0', 'h-a-a-0', 'h-u-b-0', 'h-a-b-0']);
  });

  it('keeps that answer when its frame names no run: its prompt is not recorded, so no record answers it', () => {
    const history = startHistory(read([prompt('a', 'u-a', 0), reply('a', 'a-a', 1_000)]), OPTIONS);
    const answer = live(undefined, 21_000);

    const rows = screenRows([...historyRows(history), sent('b', 1_500), answer], history);
    expect(rows.map((row) => row.msgId)).toEqual(['h-u-a-0', 'h-a-a-0', 'local-b', answer.msgId]);
    // A second stale read sees the prompt in front of it still
    expect(screenRows(rows, history).map((row) => row.msgId)).toEqual(rows.map((row) => row.msgId));
  });

  it('still drops an exact copy of the same run that came 18 seconds later', () => {
    const history = startHistory(read([prompt('a', 'u-a', 0), reply('a', 'a-a', 1_000)]), OPTIONS);

    expect(screenRows([sent('a', 0), live('a', 19_000)], history).map((row) => row.msgId)).toEqual(['h-u-a-0', 'h-a-a-0']);
  });

  it.each([['oldest first', false], ['newest first', true]])('gives a record to the run it names, in a read that holds one of two finals that came while away (%s)', (_name, reverse) => {
    const history = startHistory(read([prompt('hidden', 'u-a', 0), reply('run-a', 'a-a', 1_000)]), OPTIONS);
    const a = live('run-a', 1_500, { liveFinal: { runId: 'run-a', background: true } });
    const b = live('run-b', 9_000, { liveFinal: { runId: 'run-b', background: true } });

    const rows = screenRows(reverse ? [b, a] : [a, b], history);

    expect(replies(rows).map((row) => row.msgId)).toEqual(['h-a-a-0', b.msgId]);
    expect(replies(rows)[0].reconciledRunId).toBeUndefined();
  });

  it('matches one of two finals under other names with a single record, the one nearer in time', () => {
    const history = startHistory(read([prompt('hidden', 'u-a', 0), reply('internal-1', 'a-a', 1_000)]), OPTIONS);
    const near = live('client-1', 1_200);
    const far = live('client-2', 30_000);

    const rows = screenRows([far, near], history);

    expect(replies(rows).map((row) => row.msgId)).toEqual(['h-a-a-0', far.msgId]);
    expect(replies(rows)[0].reconciledRunId).toBe('client-1');
    // The record goes by that name from then on, so a later final of another run is not it either
    const later = live('client-3', 40_000);
    expect(screenRows([...rows, later], history)).toContain(later);
  });

  it('takes a final of another run for another reply when the transcript names the recorded run by its send', () => {
    const history = startHistory(read([prompt('a', 'u-a', 0), reply('a', 'a-a', 1_000)]), OPTIONS);
    const other = live('run-of-a-wake', 6_000);

    expect(screenRows([...historyRows(history), other], history)).toContain(other);
  });

  it.each([
    ['named finals', 'a', 'b'],
    ['finals that name no run', undefined, undefined],
  ])('puts a screenshot on its own answer when two turns have one caption (%s)', (_name, runA, runB) => {
    const history = startHistory(read([prompt('a', 'u-a', 0), reply('a', 'a-a', 1_000), prompt('b', 'u-b', 5_000), reply('b', 'a-b', 6_000)]), OPTIONS);
    const picture = shot('BBBB');

    const rows = screenRows([sent('a', 0), live(runA, 1_500), sent('b', 5_000), live(runB, 6_500, { images: [picture] })], history);

    expect(replies(rows).map((row) => [row.msgId, row.images])).toEqual([['h-a-a-0', undefined], ['h-a-b-0', [picture]]]);
    // The next read keeps it that way
    expect(replies(screenRows(rows, history)).map((row) => row.images)).toEqual([undefined, [picture]]);
  });

  it('does not copy a screenshot its own record already holds to the answer before it', () => {
    const recordB = { ...reply('b', 'a-b', 6_000), content: [{ type: 'text', text: CAPTION }, { type: 'image', data: 'BBBB', mimeType: 'image/png' }] } as ChatMessage;
    const history = startHistory(read([prompt('a', 'u-a', 0), reply('a', 'a-a', 1_000), prompt('b', 'u-b', 5_000), recordB]), OPTIONS);

    const rows = screenRows([sent('a', 0), sent('b', 5_000), live(undefined, 6_500, { images: [shot('BBBB')] })], history);

    expect(replies(rows).map((row) => row.images?.length ?? 0)).toEqual([0, 1]);
  });

  it('keeps two answers of one turn apart when their runs differ and so do their screenshots', () => {
    const hosted = (name: string) => [{ url: `/api/files?path=${name}.png`, alt: name }];
    const recordA = reply('internal-1', 'a-a', 1_000, `${CAPTION}\n![a](/srv/a.png)`);
    const history = startHistory(read([prompt('hidden', 'u-a', 0), recordA]), OPTIONS);
    const second = live('client-2', 8_000, { extractedImages: hosted('b') });

    const rows = replies(screenRows([second], history));

    expect(rows).toHaveLength(2);
    expect(rows[0].extractedImages).toHaveLength(1);
    expect(rows[1]).toBe(second);
  });

  it('does not replace a final with words of its run from before a read missed the rest', () => {
    const partial = [prompt('a', 'u-a', 0), reply('a', 'n-a', 1_000, 'Checking GitHub.', {})];
    const history = startHistory(read(partial), OPTIONS);
    const answer = live('a', 9_000, { rawText: 'Two pull requests are open.' });

    const rows = screenRows([sent('a', 0), answer], history);
    expect(replies(rows).map((row) => row.rawText)).toEqual(['Checking GitHub.', 'Two pull requests are open.']);

    // The read with the rest records the answer: one copy, and the words before the call are narration again
    const rest = [...partial, call('a', 'c-a', 2_000), reply('a', 'a-a', 8_800, 'Two pull requests are open.', {})];
    const full = absorbTail(history, read(rest), OPTIONS).history;
    expect(shown(full)).toEqual(whole(rest));
    const caughtUp = replies(screenRows(rows, full));
    expect(caughtUp.map((row) => [row.rawText, Boolean(row.intermediate), row.terminalRunId])).toEqual([
      ['Checking GitHub.', true, undefined],
      ['Two pull requests are open.', false, 'a'],
    ]);
  });
});
