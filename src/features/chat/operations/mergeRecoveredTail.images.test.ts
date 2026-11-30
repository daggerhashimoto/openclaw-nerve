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
