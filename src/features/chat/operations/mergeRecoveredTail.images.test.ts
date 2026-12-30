/**
 * A read of the transcript never takes the images off a row already on screen: a copy history
 * answers without them (an entry cut down to a placeholder, images the gateway left out) keeps
 * what the screen had.
 */
import { describe, expect, it } from 'vitest';
import type { ChatMsg } from '@/features/chat/types';
import type { ChatMessage, ContentBlock } from '@/types';
import { keepUnsentMessages, mergeRecoveredTail, withoutStreamedReplies } from './mergeRecoveredTail';
import { processChatMessages } from './loadHistory';

const T = 1_700_000_015_000;
const image = { url: '/api/chat-media?path=%2Fapi%2Fchat%2Fmedia%2Foutgoing%2Fs%2Fimg-1%2Ffull', alt: 'sheet.png' };

/** The entry as chat.history first gave it: a reply with a gateway-hosted image. */
const withImage = (id: string, text: string, ts: number): ChatMessage => ({
  role: 'assistant',
  timestamp: ts,
  content: [
    { type: 'text', text },
    { type: 'image', url: '/api/chat/media/outgoing/s/img-1/full', alt: 'sheet.png' },
  ] as ContentBlock[],
  __openclaw: { id },
});
/** The same entry in a read that cut it down: no image block. */
const withoutImage = (id: string, text: string, ts: number): ChatMessage => ({
  role: 'assistant', timestamp: ts, content: text, __openclaw: { id },
});
const prompt = (id: string, text: string, ts: number): ChatMessage => ({ role: 'user', timestamp: ts, content: text, __openclaw: { id } });
const rows = (...entries: ChatMessage[]): ChatMsg[] => processChatMessages(entries);
const texts = (list: ChatMsg[]) => list.map((m) => m.rawText);

describe('a full history read over the rows on screen (a session switch)', () => {
  it('keeps the images of a row whose history copy has none', () => {
    const shown = rows(prompt('u1', 'Make a sheet', T), withImage('a1', 'Here it is.', T + 1000));
    const history = rows(prompt('u1', 'Make a sheet', T), withoutImage('a1', 'Here it is.', T + 1000));

    const result = keepUnsentMessages(shown, history);

    expect(texts(result)).toEqual(['Make a sheet', 'Here it is.']);
    expect(result[1].extractedImages).toEqual([image]);
  });

  it('takes history\'s images when it has them', () => {
    const shown = rows(withImage('a1', 'Here it is.', T));
    const history = rows({ ...withImage('a1', 'Here it is.', T), content: [
      { type: 'text', text: 'Here it is.' },
      { type: 'image', url: '/api/chat/media/outgoing/s/img-2/full', alt: 'other.png' },
    ] as ContentBlock[] });

    expect(keepUnsentMessages(shown, history)[0].extractedImages?.map((i) => i.alt)).toEqual(['other.png']);
  });

  it('does not put images on a different row', () => {
    const shown = rows(withImage('a1', 'Here it is.', T));
    const history = rows(withoutImage('a2', 'Here it is.', T + 60_000));

    expect(keepUnsentMessages(shown, history)[0].extractedImages).toBeUndefined();
  });

  it('keeps the images of an upload\'s local preview when the recorded prompt has none', () => {
    const preview = { mimeType: 'image/png', content: 'AAAA', preview: 'data:image/png;base64,AAAA', name: 'shot.png' };
    const local: ChatMsg = {
      role: 'user', html: '', rawText: 'What is this?', timestamp: new Date(T), tempId: 'k1', images: [preview],
    };
    const recorded = rows({ ...prompt('u1', 'What is this?', T + 500), idempotencyKey: 'k1:user' });

    const result = keepUnsentMessages([local], recorded);

    expect(result).toHaveLength(1);
    expect(result[0].images).toEqual([preview]);
  });
});

describe('a recovered tail over the rows on screen', () => {
  it('keeps the images of a row both hold, where the tail starts the same as the screen ends', () => {
    const shown = rows(prompt('u1', 'Make a sheet', T), withImage('a1', 'Here it is.', T + 1000));
    const recovered = rows(withoutImage('a1', 'Here it is.', T + 1000), prompt('u2', 'Thanks', T + 5000));

    const result = mergeRecoveredTail(shown, recovered);

    expect(texts(result)).toEqual(['Make a sheet', 'Here it is.', 'Thanks']);
    expect(result[1].extractedImages).toEqual([image]);
  });

  it('keeps the images of a row found by an anchor, behind rows the tail does not hold', () => {
    const shown = rows(
      prompt('u1', 'Make a sheet', T),
      withImage('a1', 'Here it is.', T + 1000),
      withoutImage('a2', 'Anything else?', T + 2000),
    );
    // The tail shares the image row with the screen but not the row after it
    const recovered = rows(withoutImage('a1', 'Here it is.', T + 1000), prompt('u3', 'No thanks', T + 9000));

    const result = mergeRecoveredTail(shown, recovered);

    expect(result.find((m) => m.rawText === 'Here it is.')?.extractedImages).toEqual([image]);
  });

  it('keeps the images of an upload\'s local preview when the recorded prompt arrives in a tail', () => {
    const preview = { mimeType: 'image/png', content: 'AAAA', preview: 'data:image/png;base64,AAAA', name: 'shot.png' };
    const local: ChatMsg = {
      role: 'user', html: '', rawText: 'What is this?', timestamp: new Date(T), tempId: 'k1', images: [preview],
    };
    const shown = [...rows(withoutImage('a0', 'Ready.', T - 5000)), local];
    const recovered = rows(withoutImage('a0', 'Ready.', T - 5000), { ...prompt('u1', 'What is this?', T + 500), idempotencyKey: 'k1:user' });

    const result = mergeRecoveredTail(shown, recovered);

    expect(texts(result)).toEqual(['Ready.', 'What is this?']);
    expect(result[1].images).toEqual([preview]);
  });
});

describe('a recovery read while a run is streaming', () => {
  const streamed = 'Checking the live drive time home and what is waiting for you.';
  const reply = (id: string, text: string, ts: number, extra: Partial<ChatMessage> = {}) => rows({ ...withoutImage(id, text, ts), ...extra });

  it('still drops the reply the stream bubble is already showing', () => {
    expect(withoutStreamedReplies(reply('a1', streamed, T), [], streamed)).toEqual([]);
  });

  it('keeps an image-only delivery and a reply with images, whatever the stream says', () => {
    const imageOnly = rows({
      role: 'assistant',
      timestamp: T,
      content: [{ type: 'image', url: '/api/chat/media/outgoing/s/img-1/full', alt: 'sheet.png' }] as ContentBlock[],
      __openclaw: { id: 'a1' },
    });
    const textAndImage = rows(withImage('a2', streamed, T + 1000));

    expect(withoutStreamedReplies([...imageOnly, ...textAndImage], [], streamed)).toHaveLength(2);
  });

  it('keeps a post the agent sent the operator with the message tool', () => {
    const post = reply('a1', streamed, T, { idempotencyKey: 'run-1:message-tool:abc:mcp-1', __openclaw: { id: 'a1', runId: 'run-1' } });

    expect(post[0].delivered).toBe(true);
    expect(withoutStreamedReplies(post, [], streamed)).toHaveLength(1);
  });
});

describe('a live reply and history\'s copy of it', () => {
  // The live final has no transcript id; history's copy of the same reply has one, and no images
  const liveReply = (text: string, ts: number): ChatMsg => ({
    ...rows(withoutImage('tmp', text, ts))[0],
    msgId: 'm-live-1',
    extractedImages: [image],
  });
  const historyCopy = (id: string, text: string, ts: number) => rows(withoutImage(id, text, ts));

  it('a full read keeps the live reply\'s images on history\'s copy, as one row', () => {
    const shown = [...rows(prompt('u1', 'Make a sheet', T)), liveReply('Here it is.', T + 2000)];
    const history = [...rows(prompt('u1', 'Make a sheet', T)), ...historyCopy('a1', 'Here it is.', T + 1000)];

    const result = keepUnsentMessages(shown, history);

    expect(texts(result)).toEqual(['Make a sheet', 'Here it is.']);
    expect(result[1].extractedImages).toEqual([image]);
    expect(result[1].msgId).toBe('h-a1-0');
  });

  it('a recovered tail that starts at the reply sees it as the row on screen, with its images', () => {
    const shown = [...rows(prompt('u1', 'Make a sheet', T)), liveReply('Here it is.', T + 2000)];
    const recovered = historyCopy('a1', 'Here it is.', T + 1000);

    const result = mergeRecoveredTail(shown, recovered);

    // The overlap path takes history's copy and the reply on screen for one row, and keeps the one on screen
    expect(texts(result)).toEqual(['Make a sheet', 'Here it is.']);
    expect(result[1].msgId).toBe('m-live-1');
    expect(result[1].extractedImages).toEqual([image]);
  });

  it('a recovered tail replacing the screen keeps the images too', () => {
    const shown = [liveReply('Here it is.', T + 2000)];
    const recovered = [...historyCopy('a1', 'Here it is.', T + 1000), ...rows(prompt('u2', 'Thanks', T + 9000))];

    const result = mergeRecoveredTail(shown, recovered);

    expect(texts(result)).toEqual(['Here it is.', 'Thanks']);
    expect(result[0].extractedImages).toEqual([image]);
  });

  it('gives the images to no other reply: other text, far in time, or already given to another copy', () => {
    const shown = [liveReply('Here it is.', T + 2000)];
    const history = [
      ...historyCopy('a0', 'Something else.', T + 1000),
      ...historyCopy('a-old', 'Here it is.', T - 10 * 60_000),
      ...historyCopy('a1', 'Here it is.', T + 1000),
      ...historyCopy('a2', 'Here it is.', T + 1500),
    ];

    const result = keepUnsentMessages(shown, history);

    const withImages = result.filter((m) => m.extractedImages?.length).map((m) => m.msgId);
    expect(withImages).toEqual(['h-a1-0']);
  });

  it('leaves a user row and a reply with no images of its own alone', () => {
    const shown = [liveReply('Here it is.', T)];
    const history = [...rows(prompt('u1', 'Here it is.', T + 500)), ...historyCopy('a1', 'Other.', T + 600)];

    const result = keepUnsentMessages(shown, history);

    expect(result.filter((m) => m.extractedImages?.length)).toHaveLength(0);
  });

  it('does not duplicate an image-only live reply or a delayed text reply when history already recorded it', () => {
    const imageOnlyLive: ChatMsg = {
      msgId: 'm-live-img-only',
      role: 'assistant',
      html: '',
      rawText: '',
      extractedImages: [image],
      timestamp: new Date(T + 2_000),
    };
    const imageOnlyHistory = rows({
      role: 'assistant',
      timestamp: T + 1_000,
      content: [{ type: 'image', url: '/api/chat/media/outgoing/s/img-1/full', alt: 'sheet.png' }] as ContentBlock[],
      __openclaw: { id: 'a-img' },
    });
    const imgResult = keepUnsentMessages([imageOnlyLive], imageOnlyHistory);
    expect(imgResult).toHaveLength(1);
    expect(imgResult[0].msgId).toBe('h-a-img-0');

    // A live final arriving 18s after the persisted assistant timestamp (e.g. slow ACP persistence)
    const delayedLive: ChatMsg = {
      ...rows(withoutImage('tmp', 'Here it is.', T + 18_000))[0],
      msgId: 'm-live-18s',
      extractedImages: [image],
    };
    const delayedHistory = rows(withImage('a-18s', 'Here it is.', T));
    const delayedResult = keepUnsentMessages([delayedLive], delayedHistory);
    expect(delayedResult).toHaveLength(1);
    expect(delayedResult[0].msgId).toBe('h-a-18s-0');
  });

  it('carries shown images onto the recorded row when liveFinal.runId matches terminalRunId even with empty text', () => {
    const liveShot: ChatMsg = {
      msgId: 'm-live-shot',
      role: 'assistant',
      html: '',
      rawText: '',
      extractedImages: [image],
      timestamp: new Date(T + 180_000),
      liveFinal: { runId: 'run-shot' },
    };
    const historyNoImg = rows({
      role: 'assistant',
      timestamp: T,
      content: 'Here it is.',
      __openclaw: { id: 'a-shot', runId: 'run-shot', runTerminal: true },
    });
    const result = keepUnsentMessages([liveShot], historyNoImg);
    expect(result.find((m) => m.msgId === 'h-a-shot-0')?.extractedImages).toEqual([image]);
  });
});

describe('pictures under one caption', () => {
  const inline = (content: string) => ({ mimeType: 'image/png', content, preview: `data:image/png;base64,${content}`, name: 'image' });
  const live = (id: string, ts: number, more: Partial<ChatMsg>): ChatMsg => ({ ...rows(withoutImage('tmp', 'Here it is.', ts))[0], msgId: id, ...more });

  it('keeps a hosted and an inline picture when the read answers with the hosted one alone', () => {
    const shown = [{ ...rows(withImage('a1', 'Here it is.', T))[0], images: [inline('AAAA')] }];

    const [row] = keepUnsentMessages(shown, rows(withImage('a1', 'Here it is.', T)));

    expect(row.images).toEqual([inline('AAAA')]);
    expect(row.extractedImages).toEqual([image]);
  });

  it('does not take the picture of the next turn for the first one with the same caption', () => {
    const history = rows(prompt('u1', 'One', T), withoutImage('a1', 'Here it is.', T + 1000), prompt('u2', 'Two', T + 3000), withoutImage('a2', 'Here it is.', T + 4000));
    const shown = [history[0], live('m-1', T + 1500, {}), history[2], live('m-2', T + 2500, { images: [inline('BBBB')] })];

    expect(keepUnsentMessages(shown, history).map((row) => row.images?.length ?? 0)).toEqual([0, 0, 0, 1]);
  });

  it('does not see one row in two live screenshots with the same caption in a recovered tail', () => {
    const existing = [live('m-1', T, { images: [inline('AAAA')] })];
    const recovered = [
      { ...rows(withoutImage('a0', 'Here it is.', T - 500))[0], images: [inline('BBBB')] },
      { ...rows(withoutImage('a1', 'Here it is.', T))[0], images: [inline('AAAA')] },
    ];

    expect(mergeRecoveredTail(existing, recovered).map((row) => row.images?.[0].content)).toEqual(['BBBB', 'AAAA']);
  });
});
