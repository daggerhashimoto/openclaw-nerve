import { describe, it, expect } from 'vitest';
import type { GatewayAttachmentPolicy } from '@/lib/gatewayPolicy';
import {
  attachmentType,
  base64Length,
  buildGatewayAttachments,
  checkFileAgainstPolicy,
  checkRequestAgainstPolicy,
  estimateRequestBytes,
  fileMimeType,
  fileTypeLabel,
  formatByteLimit,
  isImageFile,
  readFileBase64,
  sendTimeoutMs,
} from './gatewayAttachments';

const MB = 1024 * 1024;
const policy: GatewayAttachmentPolicy = { maxBytes: 20 * MB, maxImageBytes: 6 * MB, maxPayload: 25 * MB };

describe('what kind of file it is', () => {
  it('takes the browser\'s type, and an extension\'s when the browser gives none', () => {
    expect(fileMimeType({ name: 'a.bin', type: 'application/x-thing' })).toBe('application/x-thing');
    expect(fileMimeType({ name: 'notes.MD', type: '' })).toBe('text/markdown');
    expect(fileMimeType({ name: 'data.csv', type: '' })).toBe('text/csv');
    expect(fileMimeType({ name: 'deck.pptx', type: '' })).toBe('application/vnd.openxmlformats-officedocument.presentationml.presentation');
    expect(fileMimeType({ name: 'mystery', type: '' })).toBe('application/octet-stream');
  });

  it('knows an image from its name too', () => {
    expect(isImageFile({ name: 'shot.PNG', type: '' })).toBe(true);
    expect(isImageFile({ name: 'shot', type: 'image/webp' })).toBe(true);
    expect(isImageFile({ name: 'paper.pdf', type: 'application/pdf' })).toBe(false);
  });

  it('sends images, audio and video as such and everything else as a file', () => {
    expect(attachmentType('image/png')).toBe('image');
    expect(attachmentType('audio/mpeg')).toBe('audio');
    expect(attachmentType('video/mp4')).toBe('video');
    expect(attachmentType('application/pdf')).toBe('file');
    expect(attachmentType('text/csv')).toBe('file');
  });

  it('labels a file for its chip', () => {
    expect(fileTypeLabel({ name: 'report.pdf', type: 'application/pdf' })).toBe('PDF');
    expect(fileTypeLabel({ name: 'archive.tar.gz', type: '' })).toBe('GZ');
    expect(fileTypeLabel({ name: 'README', type: 'text/plain' })).toBe('text/plain');
    expect(fileTypeLabel({ name: 'blob', type: '' })).toBe('File');
  });
});

describe('the Gateway\'s limits', () => {
  it('passes a file at the limit and refuses one over it, naming both sizes', () => {
    expect(checkFileAgainstPolicy({ name: 'ok.zip', size: 20 * MB }, policy)).toBeNull();
    expect(checkFileAgainstPolicy({ name: 'big.zip', size: 31.2 * MB }, policy))
      .toBe('"big.zip" is 31.2 MB, over the Gateway\'s limit of 20 MB for one attachment.');
  });

  it('names both sizes in bytes when they would round to the same', () => {
    const limit = 19_464_192;
    const policy = { maxBytes: limit, maxImageBytes: limit, maxPayload: null };
    expect(checkFileAgainstPolicy({ name: 'log.txt', size: limit }, policy)).toBeNull();
    expect(checkFileAgainstPolicy({ name: 'log.txt', size: limit + 1 }, policy))
      .toBe('"log.txt" is 19,464,193 bytes, over the Gateway\'s limit of 19,464,192 bytes for one attachment.');
  });

  it('holds an image to the image limit, which can be below the file limit, and names that limit', () => {
    expect(checkFileAgainstPolicy({ name: 'photo.png', type: 'image/png', size: 6 * MB }, policy)).toBeNull();
    expect(checkFileAgainstPolicy({ name: 'huge.png', type: 'image/png', size: 7 * MB }, policy))
      .toBe('"huge.png" is 7 MB, over the Gateway\'s limit of 6 MB for one image.');
    // A document between the image limit and the file limit still passes.
    expect(checkFileAgainstPolicy({ name: 'report.pdf', type: 'application/pdf', size: 7 * MB }, policy)).toBeNull();
    // The name is enough when the browser gives no type.
    expect(checkFileAgainstPolicy({ name: 'huge.PNG', size: 7 * MB }, policy))
      .toBe('"huge.PNG" is 7 MB, over the Gateway\'s limit of 6 MB for one image.');
  });

  it('counts the request as base64 plus the text, and refuses one over the frame limit with that limit in the message', () => {
    expect(base64Length(3)).toBe(4);
    expect(base64Length(4)).toBe(8);
    expect(estimateRequestBytes([3 * MB], 100)).toBeGreaterThan(4 * MB);

    // 20 MB is under the file limit but, as base64, past the 25 MB frame
    expect(checkRequestAgainstPolicy([20 * MB], 100, policy)).toContain('25 MB');
    expect(checkRequestAgainstPolicy([12 * MB, 8 * MB], 100, policy)).toContain('25 MB');
    expect(checkRequestAgainstPolicy([10 * MB], 100, policy)).toBeNull();
  });

  it('asks nothing of the request when the Gateway names no frame limit', () => {
    expect(checkRequestAgainstPolicy([20 * MB], 100, { ...policy, maxPayload: null })).toBeNull();
  });

  it('writes a size as people read it', () => {
    expect(formatByteLimit(500)).toBe('500 B');
    expect(formatByteLimit(1536)).toBe('1.5 KB');
    expect(formatByteLimit(20 * MB)).toBe('20 MB');
    expect(formatByteLimit(1.5 * MB)).toBe('1.5 MB');
  });

  it('gives a bigger send longer to answer, up to ten minutes', () => {
    expect(sendTimeoutMs(0)).toBe(30_000);
    expect(sendTimeoutMs(10 * MB)).toBe(30_000 + 10 * 15_000);
    expect(sendTimeoutMs(10_000 * MB)).toBe(600_000);
  });
});

describe('reading a file for chat.send', () => {
  it('reads its bytes as base64', async () => {
    expect(await readFileBase64(new Blob(['nerve upload probe']))).toBe(btoa('nerve upload probe'));
    expect(await readFileBase64(new Blob([new Uint8Array([0, 255, 128, 7])]))).toBe(btoa(String.fromCharCode(0, 255, 128, 7)));
  });

  it('reads a file larger than one slice of the encoder', async () => {
    const bytes = new Uint8Array(100_000).map((_, i) => i % 251);
    const encoded = await readFileBase64(new Blob([bytes]));
    const decoded = Uint8Array.from(atob(encoded), (ch) => ch.charCodeAt(0));
    expect(decoded.length).toBe(100_000);
    expect(decoded[99_999]).toBe(99_999 % 251);
  });

  it('builds the attachments of a send: type, name, MIME type, origin, size and bytes', async () => {
    const csv = new File(['fruit,count\napple,3\n'], 'probe.csv', { type: 'text/csv' });
    const song = new File(['abc'], 'clip.mp3', { type: '' });
    const shot = new File(['png'], 'shot.png', { type: 'image/png' });

    const attachments = await buildGatewayAttachments([
      { descriptorId: 'a', file: csv, origin: 'file' },
      { descriptorId: 'b', file: song, origin: 'paste' },
      { descriptorId: 'c', file: shot, origin: 'file' },
    ]);

    expect(attachments).toEqual([
      { type: 'file', mimeType: 'text/csv', fileName: 'probe.csv', origin: 'file', content: btoa('fruit,count\napple,3\n'), sizeBytes: 20 },
      { type: 'audio', mimeType: 'audio/mpeg', fileName: 'clip.mp3', origin: 'paste', content: btoa('abc'), sizeBytes: 3 },
      { type: 'image', mimeType: 'image/png', fileName: 'shot.png', origin: 'file', content: btoa('png'), sizeBytes: 3 },
    ]);
  });
});
