import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMsg, UploadAttachmentDescriptor } from '@/features/chat/types';
import { systemNotice } from '@/features/chat/types';
import { canSendAgain, filesToSendAgain, sendAgainFromHistory, type SentPrompt } from './retryTurn';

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
