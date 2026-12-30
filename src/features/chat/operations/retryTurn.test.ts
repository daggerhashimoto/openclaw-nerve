import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMsg, UploadAttachmentDescriptor } from '@/features/chat/types';
import type { ChatMessage, TranscriptMedia } from '@/types';
import { systemNotice } from '@/features/chat/types';
import { canSendAgain, filesToSendAgain, recordedFiles, sendAgainFromHistory, type SentPrompt } from './retryTurn';

const row = (role: ChatMsg['role'], rawText: string, more: Partial<ChatMsg> = {}): ChatMsg => ({ role, html: rawText, rawText, timestamp: new Date(1), ...more });
const mine = row('user', 'Read this', { tempId: 'k1' });
const sent: SentPrompt = { key: 'k1', text: 'Read this', failed: true };
const notice = systemNotice('Error: overloaded');

describe('canSendAgain', () => {
  it('knows the message this tab sent, live and as history records it', () => {
    expect(canSendAgain([row('user', 'first'), mine, notice], sent)).toBe(true);
    expect(canSendAgain([row('user', 'Read this', { idempotencyKey: 'k1:user' }), notice], sent)).toBe(true);
    // What its run wrote before it failed is its own.
    expect(canSendAgain([mine, row('assistant', 'I began with', { terminalRunId: 'k1' }), notice], sent)).toBe(true);
  });

  it('takes nothing on trust from the transcript', () => {
    // A key alone does not say whose words these are: a channel's and another agent's have one too.
    expect(canSendAgain([row('user', 'from a group chat', { idempotencyKey: 'x:user' }), notice], undefined)).toBe(false);
    expect(canSendAgain([row('user', 'from a group chat', { idempotencyKey: 'x:user' }), notice], sent)).toBe(false);
  });

  it('will not match an unrelated error, a stopped or ambiguous send, or a later delivery', () => {
    const terminal = row('assistant', 'Error', { terminalRunId: 'k1', terminalError: true });
    expect(canSendAgain([mine, terminal], undefined)).toBe(false);
    expect(canSendAgain([mine, { ...terminal, terminalRunId: 'other' }], { ...sent, failed: undefined })).toBe(false);
    expect(canSendAgain([{ ...mine, unconfirmed: true }, terminal], sent)).toBe(false);
    expect(canSendAgain([mine, terminal, { ...notice, stopped: 'you' }], sent)).toBe(false);
    expect(canSendAgain([mine, terminal, row('assistant', 'Job result', { delivery: { from: 'cron' } })], sent)).toBe(false);
  });

  it('is over when its run did not fail, or the chat has gone on', () => {
    expect(canSendAgain([mine, notice], { ...sent, failed: undefined })).toBe(false);
    expect(canSendAgain([mine, notice, row('user', 'Never mind', { tempId: 'k2' })], sent)).toBe(false);
    expect(canSendAgain([mine, notice, row('assistant', 'Morning brief.', { terminalRunId: 'cron-7' })], sent)).toBe(false);
    expect(canSendAgain([notice], sent)).toBe(false);
  });

  it('is over when its run ended well after the failure', () => {
    const answer = row('assistant', 'Here it is', { terminalRunId: 'k1' });
    const live = row('assistant', 'Here it is', { liveFinal: { runId: 'k1' } });
    const terminal = row('assistant', 'Error', { terminalRunId: 'k1', terminalError: true });
    for (const end of [answer, live]) {
      expect(canSendAgain([mine, notice, end], sent)).toBe(false);
      expect(canSendAgain([mine, terminal, end], sent)).toBe(false);
      expect(canSendAgain([mine, terminal, end], { ...sent, failed: undefined })).toBe(false);
      expect(canSendAgain([mine, end, terminal], { ...sent, failed: undefined })).toBe(true);
    }
    // The parts of an answer come before the part that ends it, and say nothing of how it ended.
    expect(canSendAgain([mine, row('assistant', 'First', { terminalRunId: 'k1', terminalPart: 0 }), terminal], sent)).toBe(true);
  });

  it('tells what a run wrote before it failed from an answer after it, also once the notice is gone', () => {
    const wrote = (at: number) => row('assistant', 'I began with', { terminalRunId: 'k1', timestamp: new Date(at) });
    expect(canSendAgain([mine, wrote(900)], { ...sent, failedAt: 1_000 })).toBe(true);
    expect(canSendAgain([mine, wrote(1_100)], { ...sent, failedAt: 1_000 })).toBe(false);
  });
});

describe('filesToSendAgain', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const reference: UploadAttachmentDescriptor = {
    id: 'r', origin: 'server_path', mode: 'file_reference', name: 'plan.md', mimeType: 'text/markdown', sizeBytes: 3,
    reference: { kind: 'local_path', path: '/work/plan.md' }, policy: { forwardToSubagents: false },
  };
  const uploadPayload = { descriptors: [reference], manifest: { enabled: true, exposeInlineBase64ToAgent: false, allowSubagentForwarding: false } };

  it('sends a path again, unless the file behind it is gone', async () => {
    const answer = (status: number) => { const mock = vi.fn<(url: string) => Promise<Response>>(async () => new Response(null, { status })); vi.stubGlobal('fetch', mock); return mock; };
    const fetchMock = answer(200);
    expect(await filesToSendAgain({ ...sent, uploadPayload }, 'ben')).toMatchObject({ missing: [], uploadPayload: { descriptors: [reference] } });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/files/resolve?path=%2Fwork%2Fplan.md&agentId=ben');
    // A remote workspace cannot say: the path is the same as before.
    answer(501);
    expect((await filesToSendAgain({ ...sent, uploadPayload }, 'ben')).missing).toEqual([]);
    answer(404);
    expect(await filesToSendAgain({ ...sent, uploadPayload }, 'ben')).toEqual({ missing: ['plan.md'], uploadPayload: undefined });
  });
});

describe('sendAgainFromHistory', () => {
  const recorded = row('user', 'Read this', { idempotencyKey: 'k9:user' });
  const failed = row('assistant', 'Error', { terminalRunId: 'k9', terminalError: true });

  it('offers the last recorded prompt whose run the gateway saw fail', () => {
    expect(sendAgainFromHistory([recorded, failed])).toEqual({ key: 'k9', text: 'Read this', fromHistory: true });
    // What its run wrote before it failed is no reason to refuse, as with a tab's own send.
    expect(sendAgainFromHistory([recorded, row('assistant', 'I began', { terminalRunId: 'k9' }), failed]))
      .toEqual({ key: 'k9', text: 'Read this', fromHistory: true });
  });

  it('refuses words that came from elsewhere, rows without a key, and unsettled sends', () => {
    expect(sendAgainFromHistory([row('user', 'from a channel', { idempotencyKey: 'x:user', fromElsewhere: 'external_user' }), failed])).toBeNull();
    expect(sendAgainFromHistory([row('user', 'older than keys'), failed])).toBeNull();
    expect(sendAgainFromHistory([{ ...recorded, pending: true }, failed])).toBeNull();
    expect(sendAgainFromHistory([{ ...recorded, unconfirmed: true }, failed])).toBeNull();
  });

  it('is over when the chat went on, or the run it recorded was not a failed one', () => {
    expect(sendAgainFromHistory([recorded, failed, row('assistant', 'Job result', { delivery: { from: 'cron' } })])).toBeNull();
    expect(sendAgainFromHistory([recorded, row('assistant', 'Error', { terminalRunId: 'other', terminalError: true })])).toBeNull();
    expect(sendAgainFromHistory([recorded, row('assistant', 'All done', { terminalRunId: 'k9' })])).toBeNull();
    expect(sendAgainFromHistory([recorded, { ...notice, stopped: 'you' as const }])).toBeNull();
    expect(sendAgainFromHistory([notice])).toBeNull();
    expect(sendAgainFromHistory([])).toBeNull();
  });

  it('carries the files the transcript records', () => {
    const chip: UploadAttachmentDescriptor = {
      id: 'm', origin: 'upload', mode: 'gateway_attachment', name: 'plan.md', mimeType: 'text/markdown', sizeBytes: 3,
      policy: { forwardToSubagents: false }, mediaRef: 'media://inbound/m1',
    };
    const image = { mimeType: 'image/png', content: 'aGk=', preview: 'data:image/png;base64,aGk=', name: 'shot.png' };
    const withFiles = sendAgainFromHistory([{ ...recorded, uploadAttachments: [chip], images: [image] }, failed]);
    expect(withFiles?.files).toEqual([
      { name: 'plan.md', mimeType: 'text/markdown', via: 'inbound', ref: 'media://inbound/m1' },
      { name: 'shot.png', mimeType: 'image/png', via: 'inline', ref: 'aGk=' },
    ]);
  });
});

describe('filesToSendAgain of a recorded prompt', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('fetches its attachments back and names the one it cannot', async () => {
    const fetchMock = vi.fn(async (url: string | URL) => (
      String(url).includes('good')
        ? new Response(new Uint8Array([1, 2, 3]), { status: 200 })
        : new Response(null, { status: 404 })
    ));
    vi.stubGlobal('fetch', fetchMock);
    const result = await filesToSendAgain({
      key: 'k9', text: 'x', fromHistory: true, files: [
        { name: 'good.md', mimeType: 'text/markdown', via: 'inbound', ref: 'media://inbound/good' },
        { name: 'gone.md', mimeType: 'text/plain', via: 'inbound', ref: 'media://inbound/gone' },
      ],
    }, 'ben');
    expect(result.missing).toEqual(['gone.md']);
    expect(result.uploadPayload?.gatewayFiles?.map((one) => one.file.name)).toEqual(['good.md']);
    expect(result.uploadPayload?.descriptors[0]).toMatchObject({ mode: 'gateway_attachment', name: 'good.md' });
    expect(fetchMock.mock.calls[0][0]).toContain('/api/chat-attachment?ref=media%3A%2F%2Finbound%2Fgood');
  });

  it('decodes the images the row still holds, and sends nothing when all files are gone', async () => {
    const result = await filesToSendAgain({
      key: 'k9', text: 'x', fromHistory: true, files: [
        { name: 'shot.png', mimeType: 'image/png', via: 'inline', ref: 'aGk=' },
      ],
    }, null);
    expect(result.missing).toEqual([]);
    expect(result.uploadPayload?.gatewayFiles?.[0]?.file.size).toBe(2);
    expect(await filesToSendAgain({ key: 'k9', text: 'x', fromHistory: true }, null)).toEqual({ missing: [], uploadPayload: undefined });
  });
});

describe('recordedFiles', () => {
  const file = (more: Partial<UploadAttachmentDescriptor>): UploadAttachmentDescriptor => ({
    id: 'f', origin: 'upload', mode: 'gateway_attachment', name: 'plan.md', mimeType: 'text/markdown', sizeBytes: 3, policy: { forwardToSubagents: false }, ...more,
  });
  const reference = file({ origin: 'server_path', mode: 'file_reference', reference: { kind: 'local_path', path: '/work/plan.md' } });
  const picture = { mimeType: 'image/png', content: 'aGk=', preview: 'data:image/png;base64,aGk=', name: 'image' };
  const entry = (media: TranscriptMedia[], content: ChatMessage['content'] = 'Look'): ChatMessage => ({ role: 'user', content, __openclaw: { id: 'p1', media } });
  const inbound = (id: string, more: Partial<TranscriptMedia> = {}): TranscriptMedia => ({ url: `media://inbound/${id}`, contentType: 'image/png', kind: 'image', fileName: `${id}.png`, ...more });

  it('keeps the path of a workspace file', () => {
    expect(recordedFiles(row('user', 'Look', { uploadAttachments: [reference] }))).toEqual([
      { name: 'plan.md', mimeType: 'text/markdown', via: 'reference', ref: '/work/plan.md', descriptor: reference },
    ]);
  });

  it('finds an image the history left out by the address it is shown from, and reads no other site', () => {
    const url = '/api/sessions/media?sessionKey=k&timestamp=17&imageIndex=1';
    expect(recordedFiles(row('user', 'Look', { extractedImages: [{ url, alt: 'message-17-image-1.jpg' }] }))).toEqual([
      { name: 'image-2.jpg', mimeType: 'image/jpeg', via: 'hosted', ref: url },
    ]);
    expect(recordedFiles(row('user', 'Look', { extractedImages: [{ url: 'https://example.com/a.png', alt: 'a.png' }] }))).toEqual([
      { name: 'a.png', mimeType: 'image/png', via: 'lost', ref: '' },
    ]);
  });

  it('names what it cannot bring back', () => {
    expect(recordedFiles(row('user', 'Look', {
      uploadAttachments: [file({}), file({ name: 'gone.md', mode: 'file_reference' }), file({ name: 'shot.png', mimeType: 'image/png', mode: 'inline' })],
      images: [],
    })).map(({ name, via }) => [name, via])).toEqual([['plan.md', 'lost'], ['gone.md', 'lost'], ['shot.png', 'lost']]);
    expect(recordedFiles(row('user', 'Look', { images: [{ ...picture, content: '', preview: '' }] }))).toEqual([
      { name: 'image', mimeType: 'image/png', via: 'lost', ref: '' },
    ]);
    // A block with no bytes and no address makes no image on the row.
    expect(recordedFiles(row('user', 'Look'), entry([], [{ type: 'text', text: 'Look' }, { type: 'image', omitted: true }]))).toHaveLength(1);
  });

  it('reads a list with fields missing', () => {
    const bare = { mode: 'inline' } as UploadAttachmentDescriptor;
    expect(recordedFiles(row('user', 'Look', { uploadAttachments: [bare] }))).toEqual([
      { name: 'attachment', mimeType: 'application/octet-stream', via: 'lost', ref: '' },
    ]);
  });

  it('takes an image known only from the metadata of the entry', () => {
    expect(recordedFiles(row('user', 'Look'), entry([inbound('a')]))).toEqual([
      { name: 'a.png', mimeType: 'image/png', via: 'inbound', ref: 'media://inbound/a' },
    ]);
    expect(recordedFiles(row('user', 'Look'), entry([inbound('a', { url: undefined, path: '/elsewhere/a.png' })]))).toEqual([
      { name: 'a.png', mimeType: 'image/png', via: 'lost', ref: '' },
    ]);
    // One of two pictures is on the row: which one is not known, so both come from the metadata.
    expect(recordedFiles(row('user', 'Look', { images: [picture] }), entry([inbound('a'), inbound('b')])).map((one) => one.ref))
      .toEqual(['media://inbound/a', 'media://inbound/b']);
  });

  it('lists a file recorded in several ways once', () => {
    const chip = file({ mediaRef: 'media://inbound/m' });
    const both = row('user', 'Look', { uploadAttachments: [chip], images: [picture], extractedImages: [{ url: '/api/files?path=%2Fstore%2Fa.png', alt: 'a.png' }] });
    const recorded = entry([inbound('m', { contentType: 'text/markdown', kind: 'document' }), inbound('a')], [{ type: 'text', text: 'Look' }, { type: 'image', data: 'aGk=', mimeType: 'image/png' }]);
    expect(recordedFiles(both, recorded).map((one) => one.via)).toEqual(['inbound', 'inline']);
    // The inline image named in the text is the one the row holds.
    expect(recordedFiles(row('user', 'Look', { uploadAttachments: [file({ name: 'shot.png', mimeType: 'image/png', mode: 'inline' })], images: [picture] })).map((one) => one.via)).toEqual(['inline']);
    // An older gateway has only the path of its stored copy.
    expect(recordedFiles(row('user', 'Look', { extractedImages: both.extractedImages })).map((one) => one.via)).toEqual(['hosted']);
  });
});

describe('sending recorded files again', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const again = (files: SentPrompt['files']) => filesToSendAgain({ key: 'k9', text: 'x', fromHistory: true, files }, 'ben');
  const serve = (response: () => Response) => { const mock = vi.fn(async (url: string) => { void url; return response(); }); vi.stubGlobal('fetch', mock); return mock; };

  it('lists a workspace path in the text again, unless the file is gone', async () => {
    const descriptor: UploadAttachmentDescriptor = {
      id: 'r', origin: 'server_path', mode: 'file_reference', name: 'plan.md', mimeType: 'text/markdown', sizeBytes: 3,
      reference: { kind: 'local_path', path: '/work/plan.md' }, policy: { forwardToSubagents: true },
    };
    const files: SentPrompt['files'] = [{ name: 'plan.md', mimeType: 'text/markdown', via: 'reference', ref: '/work/plan.md', descriptor }];
    const mock = serve(() => new Response(null, { status: 200 }));
    expect(await again(files)).toMatchObject({ missing: [], uploadPayload: { manifest: { enabled: true }, descriptors: [{ mode: 'file_reference', reference: { path: '/work/plan.md' } }] } });
    expect(mock.mock.calls[0][0]).toBe('/api/files/resolve?path=%2Fwork%2Fplan.md&agentId=ben');
    serve(() => new Response(null, { status: 404 }));
    expect(await again(files)).toEqual({ missing: ['plan.md'], uploadPayload: undefined });
  });

  it('fetches an image from where it is shown, and takes no page for it', async () => {
    const files: SentPrompt['files'] = [{ name: 'image-1.png', mimeType: 'image/png', via: 'hosted', ref: '/api/sessions/media?x=1' }];
    const mock = serve(() => new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'image/webp' } }));
    const { uploadPayload } = await again(files);
    expect(mock.mock.calls[0][0]).toBe('/api/sessions/media?x=1');
    expect(uploadPayload?.gatewayFiles?.[0].file).toMatchObject({ name: 'image-1.png', type: 'image/webp', size: 2 });
    serve(() => new Response('<html></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }));
    expect((await again(files)).missing).toEqual(['image-1.png']);
  });

  it('asks nobody for a file that is lost, and names it beside the ones that go', async () => {
    const mock = serve(() => new Response(null, { status: 200 }));
    const result = await again([
      { name: 'shot.png', mimeType: 'image/png', via: 'lost', ref: '' },
      { name: 'kept.png', mimeType: 'image/png', via: 'inline', ref: 'aGk=' },
    ]);
    expect(mock).not.toHaveBeenCalled();
    expect(result.missing).toEqual(['shot.png']);
    expect(result.uploadPayload?.descriptors.map((one) => one.name)).toEqual(['kept.png']);
  });
});
