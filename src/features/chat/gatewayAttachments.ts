/**
 * Files sent as `chat.send` attachments.
 *
 * A Gateway that advertises attachment limits (`policy.attachments`) takes any file as
 * `{ type, mimeType, fileName, origin, content: <base64>, sizeBytes }`, stores it where
 * the agent reads it and records it in the transcript as `media://inbound/<id>`. The
 * checks here are a convenience that spares an upload the Gateway would refuse: its
 * own answer is the last word.
 */
import type { GatewayAttachmentPolicy } from '@/lib/gatewayPolicy';
import type { GatewayUploadFile } from './types';

/** Base64 text: four characters for every three bytes. */
export function base64Length(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

/** Room in a request for what is not a file's bytes: its field names, the session key, the id. */
const ATTACHMENT_FIELDS_OVERHEAD = 512;
const REQUEST_OVERHEAD = 2048;

/** A size as people read it: `20 MB`, `1.5 MB`, `640 KB`. */
export function formatByteLimit(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Number(kb.toFixed(1))} KB`;
  return `${Number((kb / 1024).toFixed(1))} MB`;
}

const MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  bmp: 'image/bmp', svg: 'image/svg+xml', heic: 'image/heic', heif: 'image/heif', tif: 'image/tiff', tiff: 'image/tiff',
  txt: 'text/plain', md: 'text/markdown', markdown: 'text/markdown', csv: 'text/csv', tsv: 'text/tab-separated-values',
  json: 'application/json', xml: 'application/xml', yaml: 'application/yaml', yml: 'application/yaml', html: 'text/html', htm: 'text/html',
  log: 'text/plain', pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', aac: 'audio/aac',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
};

/** The MIME type of a file: the browser's, else one from its extension, else a plain byte stream. */
export function fileMimeType(file: Pick<File, 'name' | 'type'>): string {
  if (file.type) return file.type;
  const dot = file.name.lastIndexOf('.');
  const extension = dot >= 0 ? file.name.slice(dot + 1).toLowerCase() : '';
  return MIME_BY_EXTENSION[extension] ?? 'application/octet-stream';
}

export function isImageFile(file: Pick<File, 'name' | 'type'>): boolean {
  return fileMimeType(file).startsWith('image/');
}

/** The `type` a `chat.send` attachment carries: `image`, `audio` and `video` for those media, `file` for the rest. */
export function attachmentType(mimeType: string): 'image' | 'audio' | 'video' | 'file' {
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('audio/')) return 'audio';
  if (mimeType.startsWith('video/')) return 'video';
  return 'file';
}

/** A short name for the kind of file, for a chip: `PDF`, `CSV`, `ZIP`, or its type when the name has no extension. */
export function fileTypeLabel(file: Pick<File, 'name' | 'type'>): string {
  const dot = file.name.lastIndexOf('.');
  if (dot > 0 && dot < file.name.length - 1) return file.name.slice(dot + 1).toUpperCase();
  const mime = fileMimeType(file);
  return mime === 'application/octet-stream' ? 'File' : mime;
}

/** The reason a file cannot go as an attachment, naming the limit, or null when it can. */
export function checkFileAgainstPolicy(
  file: Pick<File, 'name' | 'size'> & { type?: string },
  policy: GatewayAttachmentPolicy,
): string | null {
  const image = isImageFile({ name: file.name, type: file.type ?? '' });
  const limit = image ? policy.maxImageBytes : policy.maxBytes;
  if (file.size <= limit) return null;
  // A file just over the limit rounds to the same words, which would say that it fits
  const rounded = formatByteLimit(file.size) !== formatByteLimit(limit);
  const words = (bytes: number) => (rounded ? formatByteLimit(bytes) : `${bytes.toLocaleString('en-US')} bytes`);
  return `"${file.name}" is ${words(file.size)}, over the Gateway's limit of ${words(limit)} for one ${image ? 'image' : 'attachment'}.`;
}

/** The size of the request that carries these files and this text, as the Gateway counts it (base64, then the frame). */
export function estimateRequestBytes(fileSizes: number[], textBytes: number): number {
  return fileSizes.reduce((total, size) => total + base64Length(size) + ATTACHMENT_FIELDS_OVERHEAD, REQUEST_OVERHEAD + textBytes);
}

/**
 * The reason these files and this text do not fit one request, naming the limit, or null
 * when they do or the Gateway names no frame limit. A file under the per-attachment limit
 * can still be too big: base64 makes it a third larger, and the frame holds everything.
 */
export function checkRequestAgainstPolicy(fileSizes: number[], textBytes: number, policy: GatewayAttachmentPolicy): string | null {
  if (policy.maxPayload === null) return null;
  if (estimateRequestBytes(fileSizes, textBytes) <= policy.maxPayload) return null;
  return `These files are too large for one message: the Gateway reads at most ${formatByteLimit(policy.maxPayload)} in a request, and files travel about a third larger than their size.`;
}

/** A blob's bytes: through `arrayBuffer` where the browser has it, else a FileReader. */
async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') return new Uint8Array(await blob.arrayBuffer());
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the file'));
    reader.readAsArrayBuffer(blob);
  });
}

/** A file's bytes as base64. */
export async function readFileBase64(file: Blob): Promise<string> {
  const bytes = await readBlobBytes(file);
  // btoa takes a binary string; build it in slices so a large file does not exceed the argument limit
  const slice = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += slice) {
    binary += String.fromCharCode(...bytes.subarray(i, i + slice));
  }
  return btoa(binary);
}

export interface GatewayAttachmentPayload {
  type: 'image' | 'audio' | 'video' | 'file';
  mimeType: string;
  fileName: string;
  origin: 'file' | 'paste';
  content: string;
  sizeBytes: number;
}

/** The `attachments` entries of a `chat.send` for these files (reads each file). */
export async function buildGatewayAttachments(files: GatewayUploadFile[]): Promise<GatewayAttachmentPayload[]> {
  return Promise.all(files.map(async ({ file, origin }) => {
    const mimeType = fileMimeType(file);
    return {
      type: attachmentType(mimeType),
      mimeType,
      fileName: file.name || 'file',
      origin,
      content: await readFileBase64(file),
      sizeBytes: file.size,
    };
  }));
}

/** How long to wait for the reply to a send that carries this many bytes: the upload and the Gateway's staging of it. */
export function sendTimeoutMs(totalFileBytes: number): number {
  const base = 30_000;
  const perMegabyte = 15_000;
  return Math.min(10 * 60_000, base + Math.ceil(totalFileBytes / (1024 * 1024)) * perMegabyte);
}
