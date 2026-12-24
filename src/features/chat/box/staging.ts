import type { GatewayAttachmentPolicy } from '@/lib/gatewayPolicy';
import type { StagedAttachment } from '../composerDrafts';
import { checkFileAgainstPolicy, checkRequestAgainstPolicy } from '../gatewayAttachments';
import type { FileUploadReference } from '../types';

/**
 * The staged files marked again for the message they would go in now, as staging marks them:
 * each alone, then with the files before it that fit, beside the text. A mark says what a file
 * costs next to the text of the moment, so it is only good for that text.
 */
export function markGatewayFiles(items: StagedAttachment[], textBytes: number, policy: GatewayAttachmentPolicy): StagedAttachment[] {
  const okSizes: number[] = [];
  return items.map((item) => {
    if (item.mode !== 'gateway_attachment') return item;
    const error = checkFileAgainstPolicy(item.file, policy)
      ?? checkRequestAgainstPolicy([...okSizes, item.file.size], textBytes, policy);
    if (!error) okSizes.push(item.file.size);
    if ((error ?? undefined) === item.error) return item;
    return { ...item, error: error ?? undefined };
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

export async function importBrowserUploadsToCanonicalReferences(files: File[]): Promise<CanonicalUploadReference[]> {
  const formData = new FormData();
  files.forEach((file) => formData.append('files', file, file.name));

  const response = await fetch('/api/upload-reference/resolve', {
    method: 'POST',
    body: formData,
  });

  // The server's body limit answers 413 with plain text, so there is no JSON to read an error from
  if (response.status === 413) {
    throw new Error(`"${files[0].name}" is too large to upload (about 13 MB per file).`);
  }

  const payload = await response.json().catch(() => null) as UploadReferenceResolveResponse | null;
  if (!response.ok || payload?.ok !== true || !Array.isArray(payload.items)) {
    throw new Error(payload?.error || 'Failed to import browser uploads.');
  }

  return payload.items;
}

export async function resolveWorkspacePathToCanonicalReference(
  targetPath: string,
  agentId?: string,
): Promise<CanonicalUploadReference> {
  const response = await fetch('/api/upload-reference/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: targetPath, ...(agentId ? { agentId } : {}) }),
  });

  const payload = await response.json().catch(() => null) as UploadReferenceResolveResponse | null;
  const item = Array.isArray(payload?.items) ? payload.items[0] : null;
  if (!response.ok || payload?.ok !== true || !item) {
    throw new Error(payload?.error || 'Failed to resolve selected workspace path.');
  }

  return item;
}
