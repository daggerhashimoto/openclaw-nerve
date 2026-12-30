import { MAX_ATTACHMENTS } from '@/lib/constants';
import type { GatewayAttachmentPolicy } from '@/lib/gatewayPolicy';
import type { StagedAttachment } from '../composerDrafts';
import { checkFileAgainstPolicy, checkRequestAgainstPolicy } from '../gatewayAttachments';
import type { FileUploadReference } from '../types';

export const TOO_MANY_FILES = `Only ${MAX_ATTACHMENTS} files are allowed per message.`;

/** The files of the message being written, as they stand now. A message that came back can bring more than fit beside the newer ones. */
export function markFiles(items: StagedAttachment[], text: string, policy: GatewayAttachmentPolicy | null): StagedAttachment[] {
  const over = items.slice(MAX_ATTACHMENTS).map((item): StagedAttachment => ({ ...item, stage: 'refused', error: TOO_MANY_FILES }));
  const marked = markGatewayFiles(over.length > 0 ? items.slice(0, MAX_ATTACHMENTS) : items, text, policy);
  return over.length > 0 ? [...marked, ...over] : marked;
}

/**
 * The files as they stand for the message they would go in now. One the Gateway would not take is refused:
 * each is checked alone, then with the files before it that fit, beside the text. What a file costs
 * depends on that text and those files, so the mark is worked out again each time and never kept.
 */
export function markGatewayFiles(items: StagedAttachment[], text: string, policy: GatewayAttachmentPolicy | null): StagedAttachment[] {
  if (!policy || !items.some((item) => item.mode === 'gateway_attachment')) return items;
  const textBytes = new TextEncoder().encode(text).length;
  const okSizes: number[] = [];
  return items.map((item) => {
    if (item.mode !== 'gateway_attachment' || item.stage === 'refused') return item;
    const error = checkFileAgainstPolicy(item.file, policy)
      ?? checkRequestAgainstPolicy([...okSizes, item.file.size], textBytes, policy);
    if (error) return { ...item, stage: 'refused', error };
    okSizes.push(item.file.size);
    return item;
  });
}

interface CanonicalUploadReference {
  kind: 'direct_workspace_reference' | 'imported_workspace_reference';
  canonicalPath: string;
  absolutePath: string;
  uri: string;
  mimeType: string;
  sizeBytes: number;
  originalName: string;
}

interface UploadReferenceResolveResponse {
  ok: boolean;
  items?: CanonicalUploadReference[];
  error?: string;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

function buildFileUriFromPath(path: string): string {
  if (path.startsWith('file://')) return path;

  const normalized = path.replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(normalized)) {
    return `file:///${encodeURI(normalized)}`;
  }
  if (normalized.startsWith('/')) {
    return `file://${encodeURI(normalized)}`;
  }
  return `file:///${encodeURI(normalized)}`;
}

export function inferMimeTypeFromName(name: string): string {
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')).toLowerCase() : '';
  switch (ext) {
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.gif': return 'image/gif';
    case '.webp': return 'image/webp';
    case '.avif': return 'image/avif';
    case '.svg': return 'image/svg+xml';
    case '.ico': return 'image/x-icon';
    case '.txt': return 'text/plain';
    case '.md': return 'text/markdown';
    case '.json': return 'application/json';
    case '.pdf': return 'application/pdf';
    default: return 'application/octet-stream';
  }
}

export function createServerPathBackedFile(params: { name: string; absolutePath: string; sizeBytes?: number; mimeType?: string }): File {
  const file = new File([''], params.name, { type: params.mimeType || inferMimeTypeFromName(params.name) });

  Object.defineProperty(file, 'path', {
    configurable: true,
    value: params.absolutePath,
  });

  if (typeof params.sizeBytes === 'number') {
    Object.defineProperty(file, 'size', {
      configurable: true,
      value: params.sizeBytes,
    });
  }

  return file;
}

export function resolveFileReference(file: File): FileUploadReference {
  const fileWithPath = file as File & { path?: string; webkitRelativePath?: string };
  const maybePath = fileWithPath.path || fileWithPath.webkitRelativePath;
  if (!maybePath) {
    throw new Error(`"${file.name}" does not expose a local path for file-reference mode.`);
  }

  const path = maybePath.startsWith('file://')
    ? decodeURI(maybePath.replace(/^file:\/\//, ''))
    : maybePath;

  return {
    kind: 'local_path',
    path,
    uri: buildFileUriFromPath(path),
  };
}

export function hasResolvableLocalPath(file: File): boolean {
  const fileWithPath = file as File & { path?: string; webkitRelativePath?: string };
  return Boolean(fileWithPath.path || fileWithPath.webkitRelativePath);
}

/** A file no second try can bring through. */
export class FileRefused extends Error {}

const stopped = () => new DOMException('Stopped', 'AbortError');

/**
 * Uploads one file to the workspace of the agent. `fetch` cannot say how much of a request is out, so this
 * is an XMLHttpRequest: `onSent` gets the share in percent, and is never called when nothing was measured.
 */
export function uploadBrowserFile(
  file: File,
  { signal, onSent }: { signal: AbortSignal; onSent: (percent: number) => void },
): Promise<CanonicalUploadReference> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(stopped());
      return;
    }
    const request = new XMLHttpRequest();
    const stop = () => request.abort();
    const over = () => signal.removeEventListener('abort', stop);
    request.upload.onprogress = ({ lengthComputable, loaded, total }) => {
      if (lengthComputable && total > 0) onSent(Math.floor((loaded / total) * 100));
    };
    request.onload = () => {
      over();
      // The server's body limit answers 413 with plain text, so there is no JSON to read an error from
      if (request.status === 413) {
        reject(new FileRefused(`"${file.name}" is too large to upload (about 13 MB per file).`));
        return;
      }
      let payload: UploadReferenceResolveResponse | null = null;
      try {
        payload = JSON.parse(request.responseText) as UploadReferenceResolveResponse | null;
      } catch {
        // Not an answer of this server: the check below says that the upload failed
      }
      const item = Array.isArray(payload?.items) ? payload.items[0] : undefined;
      if (request.status < 200 || request.status >= 300 || payload?.ok !== true || !item) {
        reject(new Error(payload?.error ? `Upload failed: ${payload.error}` : 'Upload failed'));
        return;
      }
      resolve(item);
    };
    request.onerror = () => {
      over();
      reject(new Error('Upload failed'));
    };
    request.onabort = () => {
      over();
      reject(stopped());
    };
    signal.addEventListener('abort', stop, { once: true });
    const form = new FormData();
    form.append('files', file, file.name);
    request.open('POST', '/api/upload-reference/resolve');
    request.send(form);
  });
}

/**
 * Reads a file to its end and keeps nothing of it. A folder, a file that was moved, or one that is still in
 * the cloud fails here, where it can be seen, and not when the message goes out.
 */
export function checkReadable(file: File, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(stopped());
      return;
    }
    const reader = new FileReader();
    const stop = () => reader.abort();
    reader.onload = () => resolve();
    reader.onerror = () => reject(new Error('This file could not be read'));
    reader.onabort = () => reject(stopped());
    reader.onloadend = () => signal.removeEventListener('abort', stop);
    signal.addEventListener('abort', stop, { once: true });
    reader.readAsArrayBuffer(file);
  });
}

export async function resolveWorkspacePathToCanonicalReference(
  targetPath: string,
  agentId?: string,
  signal?: AbortSignal,
): Promise<CanonicalUploadReference> {
  const response = await fetch('/api/upload-reference/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: targetPath, ...(agentId ? { agentId } : {}) }),
    signal,
  });

  const payload = await response.json().catch(() => null) as UploadReferenceResolveResponse | null;
  const item = Array.isArray(payload?.items) ? payload.items[0] : null;
  if (!response.ok || payload?.ok !== true || !item) {
    throw new Error(payload?.error || 'Failed to resolve selected workspace path.');
  }

  return item;
}
