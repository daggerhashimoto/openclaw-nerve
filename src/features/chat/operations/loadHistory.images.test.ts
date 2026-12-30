/**
 * Images in chat.history: the blocks the gateway leaves out, gateway-hosted media, attachments,
 * and the rows an agent posts to the operator along the way. Shapes follow real entries (field
 * names and nesting); the texts are invented.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ChatMsg } from '@/features/chat/types';
import type { ChatMessage, ContentBlock } from '@/types';
import { readChatHistory } from './historyPaging';
import { filterMessage, groupToolMessages, processChatMessages, splitIntoTurns } from './loadHistory';
import { clearRecoveredRows } from './oversizedRows';

const T = 1_795_990_000_000;
const SESSION = 'agent:taylor:main';
let nextId = 0;
const blocks = (list: unknown[]) => list as ContentBlock[];
const meta = (extra: Record<string, unknown> = {}) => ({ id: `entry-${++nextId}`, ...extra });

const MANAGED_ID = 'artifact_managed_image_85bc29bc-8958-456f-9572-939ad350a9cc';
const TRANSCRIPT_ID = 'artifact_transcript_image_eyJzb3VyY2UiOiJzcWxpdGUifQ';

/** An image block as current OpenClaw leaves it in a page that omits the heavy blocks: no bytes, no url. */
const omittedImage = (artifactId: string, extra: Record<string, unknown> = {}) => ({
  type: 'image', omitted: true, bytes: 284742, mimeType: 'image/jpeg', artifactId, ...extra,
});

/** A managed image as the gateway records a delivered attachment. */
const managedImage = (id: string, alt: string) => ({
  type: 'image',
  artifactId: `artifact_managed_image_${id}`,
  url: `/api/chat/media/outgoing/agent%3Ataylor%3Amain/${id}/full`,
  openUrl: `/api/chat/media/outgoing/agent%3Ataylor%3Amain/${id}/full`,
  alt,
  mimeType: 'image/png',
  width: 1024,
  height: 1024,
  sizeBytes: 1455961,
});

const proxied = (id: string) => `/api/chat-media?path=${encodeURIComponent(`/api/chat/media/outgoing/agent%3Ataylor%3Amain/${id}/full`)}`;
const sessionMedia = (index: number, artifactId?: string) =>
  `/api/sessions/media?sessionKey=${encodeURIComponent(SESSION)}&timestamp=${T}&imageIndex=${index}${artifactId ? `&artifactId=${artifactId}` : ''}`;

const rowWith = (rows: ChatMsg[], text: string) => {
  const row = rows.find((m) => m.rawText === text);
  if (!row) throw new Error(`no row says "${text}"`);
  return row;
};

describe('omitted image blocks', () => {
  it('are read in the interleave path of a message with thinking', () => {
    const rows = processChatMessages([{
      role: 'assistant',
      timestamp: T,
      content: blocks([
        { type: 'thinking', thinking: 'Plan the reply.' },
        { type: 'text', text: 'Here is the sheet.' },
        omittedImage(TRANSCRIPT_ID),
      ]),
    }], { sessionKey: SESSION });

    expect(rowWith(rows, 'Here is the sheet.').extractedImages).toEqual([
      { url: sessionMedia(0, TRANSCRIPT_ID), alt: `message-${T}-image-0.jpg` },
    ]);
  });

  it('are read in the interleave path of a message with tool calls, in the order of the message\'s image blocks', () => {
    const rows = processChatMessages([{
      role: 'assistant',
      timestamp: T,
      content: blocks([
        { type: 'toolCall', id: 'c1', name: 'exec', arguments: { command: 'ls' } },
        { type: 'text', text: 'Two images.' },
        managedImage('img-1', 'first.png'),
        omittedImage(MANAGED_ID),
      ]),
    }], { sessionKey: SESSION });

    // The second image block is the second of the message, so the older gateway's lookup by index lines up
    expect(rowWith(rows, 'Two images.').extractedImages).toEqual([
      { url: proxied('img-1'), alt: 'first.png' },
      { url: sessionMedia(1, MANAGED_ID), alt: `message-${T}-image-1.jpg` },
    ]);
  });

  it('give an image-only entry with thinking a row of its own', () => {
    const rows = processChatMessages([{
      role: 'assistant',
      timestamp: T,
      content: blocks([{ type: 'thinking', thinking: '' }, omittedImage(MANAGED_ID)]),
    }], { sessionKey: SESSION });

    expect(rows.filter((m) => m.extractedImages?.length)).toHaveLength(1);
  });

  it('are not stored on a thinking row, which shows no images', () => {
    const entry = (content: unknown[]): ChatMessage => ({ role: 'assistant', timestamp: T, content: blocks(content) });
    const thinking = { type: 'thinking', thinking: 'Weigh the options.' };

    // No reply text: the image gets a row of its own, after the thinking and the tool call
    const noText = processChatMessages([entry([thinking, { type: 'toolCall', id: 'c1', name: 'exec', arguments: { command: 'ls' } }, omittedImage(MANAGED_ID)])], { sessionKey: SESSION });
    const thinkingRow = noText.find((m) => m.isThinking)!;
    const imageRow = noText.find((m) => m.extractedImages?.length)!;
    expect(thinkingRow.extractedImages).toBeUndefined();
    expect(thinkingRow.images).toBeUndefined();
    expect(imageRow.isThinking).toBeFalsy();
    expect(imageRow.role).toBe('assistant');
    expect(imageRow.extractedImages).toEqual([{ url: sessionMedia(0, MANAGED_ID), alt: `message-${T}-image-0.jpg` }]);

    // The same for inline images the entry carries
    const inline = processChatMessages([entry([thinking, { type: 'image', data: 'AAAA', mimeType: 'image/png' }])]);
    expect(inline.find((m) => m.isThinking)!.images).toBeUndefined();
    expect(inline.find((m) => m.images?.length)!.isThinking).toBeFalsy();

    // Thinking after the reply text: the images stay on the text row
    const withText = processChatMessages([entry([{ type: 'text', text: 'Here it is.' }, thinking, omittedImage(MANAGED_ID)])], { sessionKey: SESSION });
    expect(rowWith(withText, 'Here it is.').extractedImages).toHaveLength(1);
    expect(withText.find((m) => m.isThinking)!.extractedImages).toBeUndefined();
  });

  it('pass either artifact id form to the session media route in the normal path as well', () => {
    for (const artifactId of [TRANSCRIPT_ID, MANAGED_ID]) {
      const rows = processChatMessages([{
        role: 'assistant',
        timestamp: T,
        content: blocks([{ type: 'text', text: 'One image.' }, omittedImage(artifactId)]),
      }], { sessionKey: SESSION });

      expect(rows[0].extractedImages).toEqual([{ url: sessionMedia(0, artifactId), alt: `message-${T}-image-0.jpg` }]);
    }
  });

  it('are left out where there is no session or time to look them up by, as in the normal path', () => {
    const rows = processChatMessages([{
      role: 'assistant',
      content: blocks([{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'No time.' }, omittedImage(MANAGED_ID)]),
    }]);

    expect(rowWith(rows, 'No time.').extractedImages).toBeUndefined();
  });
});

describe('attachment blocks', () => {
  /** What a message tool post carries (the real ones seen are HTML documents), with an invented file. */
  const documentAttachment = {
    type: 'attachment',
    attachment: {
      artifactId: 'artifact_managed_media_de2e25dd-9cef-4166-b055-db519158e09e',
      url: '/api/chat/media/outgoing/agent%3Alinus%3Amain/de2e25dd-9cef-4166-b055-db519158e09e/full',
      kind: 'document',
      label: 'gallery.html',
      mimeType: 'text/html',
      sizeBytes: 197258,
    },
  };
  const imageAttachment = (kind: string | undefined, mimeType: string | undefined) => ({
    type: 'attachment',
    attachment: {
      artifactId: 'artifact_managed_image_5f65fe78-1407-4fb1-afce-a1d652b04349',
      url: '/api/chat/media/outgoing/agent%3Ataylor%3Amain/5f65fe78-1407-4fb1-afce-a1d652b04349/full',
      ...(kind ? { kind } : {}),
      label: 'sheet.png',
      ...(mimeType ? { mimeType } : {}),
      sizeBytes: 362130,
    },
  });
  const post = (...attachments: unknown[]): ChatMessage => ({
    role: 'assistant',
    timestamp: T,
    content: blocks([{ type: 'text', text: 'Posted the files.' }, ...attachments]),
  });

  it('show an image attachment as an image, through the media proxy', () => {
    const rows = processChatMessages([post(imageAttachment('image', 'image/png'))], { sessionKey: SESSION });

    expect(rows[0].extractedImages).toEqual([{ url: proxied('5f65fe78-1407-4fb1-afce-a1d652b04349'), alt: 'sheet.png' }]);
  });

  it('take an attachment for an image by its type, or by its kind when it names no type', () => {
    expect(processChatMessages([post(imageAttachment(undefined, 'image/jpeg'))])[0].extractedImages).toHaveLength(1);
    expect(processChatMessages([post(imageAttachment('image', undefined))])[0].extractedImages).toHaveLength(1);
  });

  it('leave a document attachment alone, and an SVG, which the proxy does not serve', () => {
    const rows = processChatMessages([post(documentAttachment, imageAttachment('image', 'image/svg+xml'))]);

    expect(rows[0].rawText).toBe('Posted the files.');
    expect(rows[0].extractedImages).toBeUndefined();
  });

  it('do not proxy an attachment whose url is not a gateway chat media path', () => {
    const outside = { type: 'attachment', attachment: { kind: 'image', mimeType: 'image/png', url: 'https://evil.example/a.png' } };

    expect(processChatMessages([post(outside)])[0].extractedImages).toBeUndefined();
  });

  it('keep an entry whose only content is an image attachment, and drop one that holds only documents', () => {
    const imageOnly = post(imageAttachment('image', 'image/png'));
    imageOnly.content = (imageOnly.content as ContentBlock[]).filter((b) => b.type === 'attachment');
    const documentOnly: ChatMessage = { role: 'assistant', timestamp: T, content: blocks([documentAttachment]) };
    const svgOnly: ChatMessage = { role: 'assistant', timestamp: T, content: blocks([imageAttachment('image', 'image/svg+xml')]) };
    const outsideOnly: ChatMessage = { role: 'assistant', timestamp: T, content: blocks([{ type: 'attachment', attachment: { kind: 'image', mimeType: 'image/png', url: 'https://evil.example/a.png' } }]) };

    expect(filterMessage(imageOnly)).toBe(true);
    expect(filterMessage(documentOnly)).toBe(false);
    expect(filterMessage(svgOnly)).toBe(false);
    expect(filterMessage(outsideOnly)).toBe(false);
    expect(processChatMessages([documentOnly])).toEqual([]);

    const rows = processChatMessages([imageOnly]);
    expect(rows).toHaveLength(1);
    expect(rows[0].extractedImages).toEqual([{ url: proxied('5f65fe78-1407-4fb1-afce-a1d652b04349'), alt: 'sheet.png' }]);
  });

  it('show a message tool post that carries only an image, and keep it out of the narration rows', () => {
    const runId = '35fb6c79-97a4-4510-a95b-35ec1b342b8f';
    const key = `${runId}:message-tool:M0VKhtL7vCXv5KOuwaXHsXDY:mcp-c74f8e2f`;
    const imagePost: ChatMessage = {
      role: 'assistant',
      timestamp: T + 60,
      content: blocks([imageAttachment('image', 'image/png')]),
      stopReason: 'stop',
      model: 'delivery-mirror',
      idempotencyKey: key,
      __openclaw: { id: 'post-1', runId, idempotencyKey: key },
    };
    const tools: ChatMessage = {
      role: 'assistant',
      timestamp: T + 100,
      content: blocks([{ type: 'toolCall', id: 'c1', name: 'exec', arguments: { command: 'ls' } }]),
      __openclaw: { id: 'tools-1', runId },
    };

    const rows = processChatMessages([{ role: 'user', content: 'Send it', timestamp: T, __openclaw: { id: 'u1', runId } }, imagePost, tools]);

    const posted = rows.find((m) => m.extractedImages?.length)!;
    expect(posted).toBeDefined();
    expect(posted.delivered).toBe(true);
    expect(posted.intermediate).toBeFalsy();
  });

  it('show an image attachment in the interleave path as well', () => {
    const rows = processChatMessages([{
      role: 'assistant',
      timestamp: T,
      content: blocks([{ type: 'thinking', thinking: 'Attach it.' }, { type: 'text', text: 'Attached.' }, imageAttachment('image', 'image/png')]),
    }]);

    expect(rowWith(rows, 'Attached.').extractedImages).toHaveLength(1);
  });
});

describe('posts the agent sends the operator with the message tool', () => {
  const callRow = (id: string): ChatMessage => ({
    role: 'assistant',
    timestamp: T + 100,
    content: blocks([{ type: 'toolcall', id, name: 'exec', arguments: { command: 'ls' } }, { type: 'tool_result', tool_use_id: id, name: 'exec', content: [{ type: 'text', text: 'ok' }] }]),
    stopReason: 'tool_use',
    __openclaw: meta({ importedFrom: 'claude-cli' }),
  });
  const narration = (text: string): ChatMessage => ({
    role: 'assistant',
    timestamp: T + 50,
    content: blocks([{ type: 'text', text }]),
    stopReason: 'tool_use',
    __openclaw: meta({ importedFrom: 'claude-cli' }),
  });
  const runId = '35fb6c79-97a4-4510-a95b-35ec1b342b8f';
  // As the gateway records it for a claude-cli run: runId, a stop reason, the key `<runId>:message-tool:...`
  const keyedPost = (text: string): ChatMessage => ({
    role: 'assistant',
    timestamp: T + 60,
    content: blocks([{ type: 'text', text }]),
    stopReason: 'stop',
    model: 'delivery-mirror',
    idempotencyKey: `${runId}:message-tool:M0VKhtL7vCXv5KOuwaXHsXDY:mcp-c74f8e2f`,
    __openclaw: meta({ runId, idempotencyKey: `${runId}:message-tool:M0VKhtL7vCXv5KOuwaXHsXDY:mcp-c74f8e2f` }),
  });
  // A subagent's announce, with the gateway's delivery marker and its files attached
  const mirroredPost = (text: string): ChatMessage => ({
    role: 'assistant',
    timestamp: T + 60,
    content: blocks([{ type: 'text', text }, { type: 'attachment', attachment: { kind: 'document', label: 'gallery.html', mimeType: 'text/html' } }]),
    stopReason: 'stop',
    model: 'delivery-mirror',
    openclawDeliveryMirror: { kind: 'message-tool-source-reply', final: false },
    idempotencyKey: 'announce:v1:agent:taylor:subagent:b08fc16a:c497b958:message-tool:_XXyFd:mcp-f5fdf41c',
    __openclaw: meta({ runId: 'announce:v1:agent:taylor:subagent:b08fc16a:c497b958' }),
  });

  it('stand on their own when the run goes on with tools', () => {
    for (const post of [keyedPost('Checking the live drive time.'), mirroredPost('Posted the gallery.')]) {
      const rows = processChatMessages([
        { role: 'user', content: 'Check my ride', timestamp: T, __openclaw: meta() },
        post,
        callRow('c1'),
        callRow('c2'),
      ]);

      const posted = rows.find((m) => m.rawText === (post.content as ContentBlock[])[0].text)!;
      expect(posted.intermediate).toBeFalsy();
      expect(posted.delivered).toBe(true);
      // Not the run's last reply: its run id is not claimed for a live final
      expect(posted.terminalRunId).toBeUndefined();
    }
  });

  it('do not take the run\'s own narration around them out of the narration rows, nor split the run', () => {
    const rows = processChatMessages([
      { role: 'user', content: 'Check my ride', timestamp: T, __openclaw: meta() },
      narration('Looking up the route.'),
      callRow('c1'),
      keyedPost('Got the ETA.'),
      narration('Writing it into the notes.'),
      callRow('c2'),
    ]);

    expect(rows.filter((m) => m.intermediate).map((m) => m.rawText)).toEqual(['Looking up the route.', 'Writing it into the notes.']);
    expect(rowWith(rows, 'Got the ETA.').intermediate).toBeFalsy();
  });
});

describe('a history read that holds an oversized row', () => {
  /** The rows a read of the room shows: the page as the real reader returns it, then made into rows */
  const rowsOfARead = async (params: { rpc: (method: string, params: Record<string, unknown>) => Promise<unknown>; sessionKey: string }) => {
    const { raw } = await readChatHistory({ ...params, limit: 100 });
    return processChatMessages(raw, { sessionKey: params.sessionKey });
  };

  const placeholderRow = (id: string): ChatMessage => ({
    role: 'assistant',
    timestamp: T,
    content: blocks([{ type: 'text', text: '[chat.history omitted: message too large]' }]),
    __openclaw: { id, truncated: true },
  });

  it('reads the row whole through chat.message.get, in the same place with the same entry id', async () => {
    clearRecoveredRows();
    const whole: ChatMessage = {
      role: 'assistant',
      timestamp: T,
      content: blocks([{ type: 'text', text: 'The whole reply.' }, managedImage('img-9', 'big.png')]),
      __openclaw: { id: 'whole-entry' },
    };
    const calls: Array<[string, Record<string, unknown>]> = [];
    const rpc = async (method: string, params: Record<string, unknown>) => {
      calls.push([method, params]);
      if (method === 'chat.history') {
        return { sessionId: 'sess-1', messages: [{ role: 'user', content: 'Show it', timestamp: T - 1, __openclaw: { id: 'u1' } }, placeholderRow('e2')] };
      }
      return { message: whole };
    };

    const rows = await rowsOfARead({ rpc, sessionKey: SESSION });

    expect(calls[1]).toEqual(['chat.message.get', { sessionKey: SESSION, messageId: 'e2', sessionId: 'sess-1' }]);
    expect(rows.map((m) => m.rawText)).toEqual(['Show it', 'The whole reply.']);
    expect(rows[1].extractedImages).toEqual([{ url: proxied('img-9'), alt: 'big.png' }]);
    expect(rows[1].msgId).toBe('h-e2-0');
  });

  it('keeps the placeholder when the gateway cannot return the entry', async () => {
    clearRecoveredRows();
    const rpc = async (method: string) => {
      if (method === 'chat.history') return { messages: [placeholderRow('e2')] };
      throw new Error('unknown method: chat.message.get');
    };

    const rows = await rowsOfARead({ rpc, sessionKey: SESSION });

    expect(rows.map((m) => m.rawText)).toEqual(['[chat.history omitted: message too large]']);
  });

  it('keeps the placeholder when the entry comes back cut short again', async () => {
    clearRecoveredRows();
    const rpc = async (method: string) => (method === 'chat.history'
      ? { messages: [placeholderRow('e2')] }
      : { message: placeholderRow('e2') });

    const rows = await rowsOfARead({ rpc, sessionKey: SESSION });

    expect(rows.map((m) => m.rawText)).toEqual(['[chat.history omitted: message too large]']);
  });

  it('recognises the placeholder by its text, and reads no other row, flagged long tool rows included', async () => {
    clearRecoveredRows();
    const bare: ChatMessage = { ...placeholderRow('e2'), __openclaw: { id: 'e2' } };
    // As the gateway sends a long tool row: flagged, with the reason, and otherwise whole
    const longToolRow: ChatMessage = {
      role: 'assistant',
      timestamp: T,
      content: blocks([{ type: 'toolcall', id: 'c1', name: 'exec', arguments: { command: 'ls' } }, { type: 'tool_result', tool_use_id: 'c1', name: 'exec', content: [{ type: 'text', text: 'ok' }] }]),
      stopReason: 'tool_use',
      __openclaw: { id: 'e4', importedFrom: 'claude-cli', truncated: true, reason: 'display-cap' },
    };
    const methods: string[] = [];
    const rpc = async (method: string) => {
      methods.push(method);
      return method === 'chat.history'
        ? { messages: [bare, { role: 'assistant', content: 'A normal reply.', __openclaw: { id: 'e3' } }, longToolRow] }
        : { message: { role: 'assistant', content: 'Whole.', __openclaw: { id: 'e2' } } };
    };

    const rows = await rowsOfARead({ rpc, sessionKey: SESSION });

    expect(methods).toEqual(['chat.history', 'chat.message.get']);
    expect(rows.slice(0, 2).map((m) => m.rawText)).toEqual(['Whole.', 'A normal reply.']);
  });

  it('asks once for an entry across reads', async () => {
    clearRecoveredRows();
    let gets = 0;
    const rpc = async (method: string) => {
      if (method === 'chat.history') return { messages: [placeholderRow('e2')] };
      gets += 1;
      return { message: { role: 'assistant', content: 'Whole.', __openclaw: { id: 'e2' } } };
    };

    await rowsOfARead({ rpc, sessionKey: SESSION });
    await rowsOfARead({ rpc, sessionKey: SESSION });

    expect(gets).toBe(1);
  });

  it('does not ask again for an entry the gateway could not return, until a while has passed', async () => {
    clearRecoveredRows();
    vi.useFakeTimers();
    try {
      let gets = 0;
      const rpc = async (method: string) => {
        if (method === 'chat.history') return { messages: [placeholderRow('e2')] };
        gets += 1;
        throw new Error('unavailable');
      };

      await rowsOfARead({ rpc, sessionKey: SESSION });
      await rowsOfARead({ rpc, sessionKey: SESSION });
      expect(gets).toBe(1);

      vi.advanceTimersByTime(3 * 60_000);
      await rowsOfARead({ rpc, sessionKey: SESSION });
      expect(gets).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a prompt that is only an image', () => {
  const imageAttachment: ContentBlock = {
    type: 'attachment',
    attachment: {
      artifactId: 'artifact_managed_image_5f65fe78-1407-4fb1-afce-a1d652b04349',
      url: '/api/chat/media/outgoing/agent%3Ataylor%3Amain/5f65fe78-1407-4fb1-afce-a1d652b04349/full',
      kind: 'image',
      label: 'photo.png',
      mimeType: 'image/png',
    },
  };

  it('shows a user entry whose only content is a gateway image attachment, or an inline image', () => {
    const attached = processChatMessages([{ role: 'user', timestamp: T, content: [imageAttachment] }]);
    expect(attached).toHaveLength(1);
    expect(attached[0].role).toBe('user');
    expect(attached[0].extractedImages).toEqual([{ url: proxied('5f65fe78-1407-4fb1-afce-a1d652b04349'), alt: 'photo.png' }]);

    const inline = processChatMessages([{ role: 'user', timestamp: T, content: blocks([{ type: 'image', data: 'AAAA', mimeType: 'image/png' }]) }]);
    expect(inline).toHaveLength(1);
    expect(inline[0].images).toHaveLength(1);
  });

  it('shows the same entry beside tool results, where the entry is read in runs', () => {
    const rows = processChatMessages([{
      role: 'user',
      timestamp: T,
      content: blocks([{ type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'text', text: 'ok' }] }, imageAttachment]),
    }]);

    expect(rows.find((m) => m.role === 'user')?.extractedImages).toHaveLength(1);
  });

  it('still drops a voice entry with no words and nothing displayable, a voice file included', () => {
    expect(processChatMessages([{ role: 'user', content: '[voice] ' }])).toEqual([]);
    expect(processChatMessages([{ role: 'user', content: '[voice] ', MediaPath: '/tmp/voice-note.ogg' }])).toEqual([]);
    expect(processChatMessages([{ role: 'user', timestamp: T, content: blocks([{ type: 'text', text: '[voice] ' }, { type: 'attachment', attachment: { kind: 'document', mimeType: 'text/html', url: '/api/chat/media/outgoing/s/d1/full' } }]) }])).toEqual([]);
  });
});

describe('images from tool results the chat does not show', () => {
  const gatewayImage = { type: 'image', url: '/api/chat/media/outgoing/agent%3Ataylor%3Amain/img-7/full', alt: 'shot.png', mimeType: 'image/png' };

  it('go to the next assistant row, whether they are inline or gateway-hosted', () => {
    const rows = processChatMessages([
      { role: 'user', content: 'Take a screenshot', timestamp: T },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'screenshot', timestamp: T + 1, content: blocks([gatewayImage]) },
      { role: 'toolResult', toolCallId: 'c2', toolName: 'screenshot', timestamp: T + 2, content: blocks([{ type: 'image', data: 'AAAA', mimeType: 'image/png' }]) },
      { role: 'assistant', content: 'Here you go.', timestamp: T + 3 },
    ]);

    const reply = rowWith(rows, 'Here you go.');
    expect(reply.extractedImages).toEqual([{ url: proxied('img-7'), alt: 'shot.png' }]);
    expect(reply.images).toHaveLength(1);
  });

  it('get a row of their own when no assistant row follows', () => {
    const rows = processChatMessages([
      { role: 'user', content: 'Take a screenshot', timestamp: T },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'screenshot', timestamp: T + 1, content: blocks([gatewayImage]) },
    ]);

    const last = rows[rows.length - 1];
    expect(last.role).toBe('assistant');
    expect(last.extractedImages).toEqual([{ url: proxied('img-7'), alt: 'shot.png' }]);
  });

  it('keep the rows\' own images and do not repeat an image the reply already has', () => {
    const toolRow: ChatMsg = { role: 'toolResult', html: '', rawText: '', timestamp: new Date(T), extractedImages: [{ url: '/a.png' }, { url: '/b.png' }] };
    const reply: ChatMsg = { role: 'assistant', html: '', rawText: 'Done.', timestamp: new Date(T + 1), extractedImages: [{ url: '/b.png' }] };

    const grouped = groupToolMessages([toolRow, reply]);

    expect(grouped).toHaveLength(1);
    expect(grouped[0].extractedImages?.map((i) => i.url)).toEqual(['/b.png', '/a.png']);

    const inlineA = { mimeType: 'image/png', content: 'AAAA', preview: 'data:image/png;base64,AAAA', name: 'image' };
    const inlineB = { mimeType: 'image/png', content: 'BBBB', preview: 'data:image/png;base64,BBBB', name: 'image' };
    const inlineGrouped = groupToolMessages([
      { role: 'toolResult', html: '', rawText: '', timestamp: new Date(T), images: [inlineA, inlineB] },
      { role: 'assistant', html: '', rawText: 'Done.', timestamp: new Date(T + 1), images: [inlineB] },
    ]);
    expect(inlineGrouped).toHaveLength(1);
    expect(inlineGrouped[0].images?.map((i) => i.content)).toEqual(['BBBB', 'AAAA']);
  });

  it('does not emit the same gateway image block into both images and extractedImages when it carries both url and data', () => {
    const dualBlock = {
      type: 'image',
      url: '/api/chat/media/outgoing/agent%3Ataylor%3Amain/img-7/full',
      alt: 'shot.png',
      mimeType: 'image/png',
      data: 'AAAA',
    };
    const rows = processChatMessages([
      { role: 'user', timestamp: T, content: blocks([{ type: 'text', text: 'Look' }, dualBlock]) },
    ]);
    expect(rows[0].extractedImages).toEqual([{ url: proxied('img-7'), alt: 'shot.png' }]);
    expect(rows[0].images).toBeUndefined();
  });

  it('are kept for the reply, not given to a thinking row between the result and the reply', () => {
    const rows = processChatMessages([
      { role: 'user', content: 'Take a screenshot', timestamp: T },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'screenshot', timestamp: T + 1, content: blocks([gatewayImage]) },
      { role: 'assistant', timestamp: T + 2, content: blocks([{ type: 'thinking', thinking: 'The screenshot is in.' }]) },
      { role: 'assistant', content: 'Here you go.', timestamp: T + 3 },
    ]);

    const thinking = rows.find((m) => m.isThinking)!;
    expect(thinking.extractedImages).toBeUndefined();
    expect(thinking.images).toBeUndefined();
    expect(rowWith(rows, 'Here you go.').extractedImages).toEqual([{ url: proxied('img-7'), alt: 'shot.png' }]);
  });

  it('get a row of their own when only thinking follows them', () => {
    const rows = processChatMessages([
      { role: 'user', content: 'Take a screenshot', timestamp: T },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'screenshot', timestamp: T + 1, content: blocks([gatewayImage]) },
      { role: 'assistant', timestamp: T + 2, content: blocks([{ type: 'thinking', thinking: 'Now what.' }]) },
    ]);

    expect(rows.find((m) => m.isThinking)!.extractedImages).toBeUndefined();
    const last = rows[rows.length - 1];
    expect(last.isThinking).toBeFalsy();
    expect(last.role).toBe('assistant');
    expect(last.extractedImages).toEqual([{ url: proxied('img-7'), alt: 'shot.png' }]);
  });
});

describe('a prompt that is only an image attachment', () => {
  const imageAttachmentPrompt = (at: number): ChatMessage => ({
    role: 'user',
    timestamp: T + at,
    content: blocks([{
      type: 'attachment',
      attachment: {
        artifactId: 'artifact_managed_image_5f65fe78-1407-4fb1-afce-a1d652b04349',
        url: '/api/chat/media/outgoing/agent%3Ataylor%3Amain/5f65fe78-1407-4fb1-afce-a1d652b04349/full',
        kind: 'image',
        label: 'photo.png',
        mimeType: 'image/png',
      },
    }]),
    __openclaw: { id: `prompt-${at}` },
  });
  const tools = (at: number): ChatMessage => ({
    role: 'assistant',
    timestamp: T + at,
    content: blocks([{ type: 'toolCall', id: `c${at}`, name: 'exec', arguments: { command: 'ls' } }]),
    __openclaw: { id: `tools-${at}` },
  });
  const sequence = (): ChatMessage[] => [
    { role: 'user', content: 'Go', timestamp: T, __openclaw: { id: 'u0' } },
    { role: 'assistant', content: 'Here is the answer.', timestamp: T + 10, __openclaw: { id: 'a0' } },
    imageAttachmentPrompt(20),
    tools(30),
  ];

  it('starts a turn, as a prompt with text or an image block does', () => {
    expect(splitIntoTurns(sequence()).map((turn) => turn.length)).toEqual([2, 2]);
  });

  it('leaves the reply before it out of the narration rows when the next run uses tools', () => {
    const rows = processChatMessages(sequence());

    expect(rowWith(rows, 'Here is the answer.').intermediate).toBeFalsy();
    expect(rows.find((m) => m.role === 'user' && m.extractedImages?.length)).toBeDefined();
  });

  it('does not start a turn for a document attachment, or an SVG, which show nothing', () => {
    const document: ChatMessage = { role: 'user', timestamp: T + 20, content: blocks([{ type: 'attachment', attachment: { kind: 'document', mimeType: 'text/html', url: '/api/chat/media/outgoing/s/d1/full' } }]) };

    expect(splitIntoTurns([...sequence().slice(0, 2), document, tools(30)]).map((turn) => turn.length)).toEqual([4]);
  });
});
