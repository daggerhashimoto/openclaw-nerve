/**
 * Files sent as `chat.send` attachments.
 *
 * Probed against a current Gateway: `{ type: "file", mimeType, fileName, origin: "file",
 * content: <base64>, sizeBytes }` is accepted for text, CSV and PDF; the Gateway stores the
 * file where the agent reads it and the text of the message stays the words alone.
 */
import { describe, it, expect, vi } from 'vitest';
import type { GatewayUploadFile, OutgoingUploadPayload, UploadAttachmentDescriptor } from '@/features/chat/types';
import { appendUploadManifest, buildUserMessage, sendChatMessage } from './sendMessage';

const file = (name: string, type: string, content: string) => new File([content], name, { type });

function gatewayDescriptor(id: string, name: string, mimeType: string, sizeBytes: number): UploadAttachmentDescriptor {
  return { id, origin: 'upload', mode: 'gateway_attachment', name, mimeType, sizeBytes, policy: { forwardToSubagents: false } };
}

function imageDescriptor(): UploadAttachmentDescriptor {
  return {
    id: 'img',
    origin: 'upload',
    mode: 'file_reference',
    name: 'shot.png',
    mimeType: 'image/png',
    sizeBytes: 2_000,
    reference: { kind: 'local_path', path: '/workspace/.temp/nerve-uploads/shot.png' },
    policy: { forwardToSubagents: true },
  };
}

function payload(descriptors: UploadAttachmentDescriptor[], gatewayFiles: GatewayUploadFile[]): OutgoingUploadPayload {
  return {
    descriptors,
    manifest: { enabled: true, exposeInlineBase64ToAgent: false, allowSubagentForwarding: true },
    ...(gatewayFiles.length > 0 ? { gatewayFiles } : {}),
  };
}

describe('sendChatMessage with files for the Gateway', () => {
  it('sends each file as an attachment and leaves the message text as typed', async () => {
    const rpc = vi.fn().mockResolvedValue({ runId: 'run-1', status: 'started' });
    const txt = file('probe.txt', 'text/plain', 'nerve upload probe line one');
    const csv = file('probe.csv', 'text/csv', 'fruit,count\napple,3\n');
    const pdf = file('probe.pdf', 'application/pdf', '%PDF-1.3');

    const ack = await sendChatMessage({
      rpc,
      sessionKey: 'agent:main:main',
      text: 'Read the three files',
      uploadPayload: payload(
        [gatewayDescriptor('a', 'probe.txt', 'text/plain', txt.size), gatewayDescriptor('b', 'probe.csv', 'text/csv', csv.size), gatewayDescriptor('c', 'probe.pdf', 'application/pdf', pdf.size)],
        [
          { descriptorId: 'a', file: txt, origin: 'file' },
          { descriptorId: 'b', file: csv, origin: 'file' },
          { descriptorId: 'c', file: pdf, origin: 'file' },
        ],
      ),
      idempotencyKey: 'key-1',
    });

    expect(ack).toEqual({ runId: 'run-1', status: 'started' });
    const [method, params, options] = rpc.mock.calls[0] as [string, Record<string, unknown>, { timeoutMs: number }];
    expect(method).toBe('chat.send');
    expect(params.message).toBe('Read the three files');
    expect(params.sessionKey).toBe('agent:main:main');
    expect(params.idempotencyKey).toBe('key-1');
    expect(params.attachments).toEqual([
      { type: 'file', mimeType: 'text/plain', fileName: 'probe.txt', origin: 'file', content: btoa('nerve upload probe line one'), sizeBytes: txt.size },
      { type: 'file', mimeType: 'text/csv', fileName: 'probe.csv', origin: 'file', content: btoa('fruit,count\napple,3\n'), sizeBytes: csv.size },
      { type: 'file', mimeType: 'application/pdf', fileName: 'probe.pdf', origin: 'file', content: btoa('%PDF-1.3'), sizeBytes: pdf.size },
    ]);
    // A send with files waits longer than the 30 s of an ordinary request
    expect(options.timeoutMs).toBeGreaterThan(30_000);
  });

  it('names the manifest only for the files that go by path: an image beside a document', async () => {
    const rpc = vi.fn().mockResolvedValue({});
    const pdf = file('report.pdf', 'application/pdf', '%PDF-1.3');

    await sendChatMessage({
      rpc,
      sessionKey: 'agent:main:main',
      text: 'Compare these',
      uploadPayload: payload(
        [imageDescriptor(), gatewayDescriptor('doc', 'report.pdf', 'application/pdf', pdf.size)],
        [{ descriptorId: 'doc', file: pdf, origin: 'file' }],
      ),
      idempotencyKey: 'key-2',
    });

    const params = rpc.mock.calls[0][1] as { message: string; attachments: Array<{ fileName: string }> };
    expect(params.attachments.map((attachment) => attachment.fileName)).toEqual(['report.pdf']);
    expect(params.message).toContain('<nerve-upload-manifest>');
    expect(params.message).toContain('/workspace/.temp/nerve-uploads/shot.png');
    expect(params.message).not.toContain('report.pdf');
  });

  it('puts no manifest in the text when every file is an attachment', () => {
    const pdf = file('report.pdf', 'application/pdf', '%PDF-1.3');

    const text = appendUploadManifest('Just the words', payload([gatewayDescriptor('doc', 'report.pdf', 'application/pdf', pdf.size)], [{ descriptorId: 'doc', file: pdf, origin: 'file' }]));

    expect(text).toBe('Just the words');
  });

  it('carries a clipboard file as a paste and a media file by its kind', async () => {
    const rpc = vi.fn().mockResolvedValue({});
    const clip = file('clip.mp4', 'video/mp4', 'abc');

    await sendChatMessage({
      rpc,
      sessionKey: 'agent:main:main',
      text: '',
      uploadPayload: payload([gatewayDescriptor('v', 'clip.mp4', 'video/mp4', clip.size)], [{ descriptorId: 'v', file: clip, origin: 'paste' }]),
      idempotencyKey: 'key-3',
    });

    const params = rpc.mock.calls[0][1] as { attachments: Array<Record<string, unknown>> };
    expect(params.attachments[0]).toMatchObject({ type: 'video', origin: 'paste', mimeType: 'video/mp4' });
  });

  it('lets the Gateway\'s refusal reach the caller', async () => {
    const rpc = vi.fn().mockRejectedValue(new Error('attachments_invalid_name'));
    const txt = file('probe.txt', 'text/plain', 'x');

    await expect(sendChatMessage({
      rpc,
      sessionKey: 'agent:main:main',
      text: 'hi',
      uploadPayload: payload([gatewayDescriptor('a', 'probe.txt', 'text/plain', 1)], [{ descriptorId: 'a', file: txt, origin: 'file' }]),
      idempotencyKey: 'key-4',
    })).rejects.toThrow('attachments_invalid_name');
  });
});

describe('what stays as it was', () => {
  it('sends a message without files exactly as before, with no attachments and no timeout option', async () => {
    const rpc = vi.fn().mockResolvedValue({ status: 'started' });

    await sendChatMessage({ rpc, sessionKey: 'agent:main:main', text: 'hello', idempotencyKey: 'key-5' });

    expect(rpc).toHaveBeenCalledWith('chat.send', {
      sessionKey: 'agent:main:main',
      message: 'hello',
      deliver: false,
      idempotencyKey: 'key-5',
    });
  });

  it('still lists a file reference in the manifest when the Gateway sets no limits and every file goes by path', async () => {
    const rpc = vi.fn().mockResolvedValue({});

    await sendChatMessage({
      rpc,
      sessionKey: 'agent:main:main',
      text: 'Look',
      uploadPayload: payload([imageDescriptor()], []),
      idempotencyKey: 'key-6',
    });

    const params = rpc.mock.calls[0][1] as { message: string; attachments?: unknown };
    expect(params.message).toContain('<nerve-upload-manifest>');
    expect(params.attachments).toBeUndefined();
    expect(rpc.mock.calls[0]).toHaveLength(2);
  });

  it('shows the files of a send in its own bubble as chips', () => {
    const { msg } = buildUserMessage({
      text: 'Read these',
      uploadPayload: payload([gatewayDescriptor('a', 'probe.csv', 'text/csv', 20)], [{ descriptorId: 'a', file: file('probe.csv', 'text/csv', 'x'), origin: 'file' }]),
    });

    expect(msg.uploadAttachments?.map((attachment) => [attachment.name, attachment.mode])).toEqual([['probe.csv', 'gateway_attachment']]);
    expect(msg.rawText).toBe('Read these');
  });
});
