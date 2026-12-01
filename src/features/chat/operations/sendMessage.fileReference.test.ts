/**
 * A file reference in the upload manifest names the file once.
 *
 * OpenClaw attaches every image path or `file://` URL a prompt mentions, and keys
 * its list by the text it found, so the same file named both ways was attached
 * twice (the Claude CLI was handed two identical image files for each upload).
 */
import { describe, it, expect } from 'vitest';
import type { OutgoingUploadPayload, UploadAttachmentDescriptor } from '@/features/chat/types';
import { processChatMessages } from './loadHistory';
import { appendUploadManifest } from './sendMessage';

const reference = (name: string) => ({
  kind: 'local_path' as const,
  path: `/home/agent/.openclaw/workspace/.temp/nerve-uploads/2026/11/30/${name}`,
  uri: `file:///home/agent/.openclaw/workspace/.temp/nerve-uploads/2026/11/30/${name}`,
});

const fileDescriptor = (id: string, name: string): UploadAttachmentDescriptor => ({
  id,
  origin: 'upload',
  mode: 'file_reference',
  name,
  mimeType: 'image/png',
  sizeBytes: 2_000,
  reference: reference(name),
  policy: { forwardToSubagents: true },
});

function payload(...descriptors: UploadAttachmentDescriptor[]): OutgoingUploadPayload {
  return { descriptors, manifest: { enabled: true, exposeInlineBase64ToAgent: false, allowSubagentForwarding: true } };
}

function manifestOf(message: string): { attachments: UploadAttachmentDescriptor[] } {
  const match = message.match(/<nerve-upload-manifest>(.*?)<\/nerve-upload-manifest>/);
  expect(match?.[1]).toBeTruthy();
  return JSON.parse(match![1]);
}

describe('appendUploadManifest file references', () => {
  it('names each file by its path only, with no file:// URI', () => {
    const upload = payload(fileDescriptor('a', 'one.png'), fileDescriptor('b', 'two.png'));

    const message = appendUploadManifest('Look at these', upload);

    expect(message).not.toContain('file://');
    expect(manifestOf(message).attachments.map((attachment) => attachment.reference)).toEqual([
      { kind: 'local_path', path: reference('one.png').path },
      { kind: 'local_path', path: reference('two.png').path },
    ]);
    // Each image path appears once in the text the agent backend scans
    for (const name of ['one.png', 'two.png']) {
      expect(message.split(reference(name).path)).toHaveLength(2);
    }
  });

  it('leaves the descriptor on screen as it was', () => {
    const descriptor = fileDescriptor('a', 'one.png');

    appendUploadManifest('Look', payload(descriptor));

    expect(descriptor.reference).toEqual(reference('one.png'));
  });

  it('leaves an inline attachment, which has no file reference, as it was', () => {
    const inline: UploadAttachmentDescriptor = {
      id: 'i',
      origin: 'upload',
      mode: 'inline',
      name: 'small.png',
      mimeType: 'image/png',
      sizeBytes: 100,
      inline: { encoding: 'base64', base64: 'AAAA', base64Bytes: 4, compressed: false },
      policy: { forwardToSubagents: false },
    };

    const [sent] = manifestOf(appendUploadManifest('Look', payload(inline))).attachments;

    expect(sent.mode).toBe('inline');
    expect(sent.reference).toBeUndefined();
    expect(sent.inline?.base64).toBe('');
  });

  it('still reads a manifest an earlier Nerve wrote, with the URI in it', () => {
    const earlier = `Look\n\n<nerve-upload-manifest>${JSON.stringify({ version: 1, attachments: [fileDescriptor('a', 'one.png')] })}</nerve-upload-manifest>`;

    const [row] = processChatMessages([{ role: 'user', content: earlier, timestamp: 1 }]);

    expect(row.uploadAttachments?.[0].reference?.path).toBe(reference('one.png').path);
  });
});
