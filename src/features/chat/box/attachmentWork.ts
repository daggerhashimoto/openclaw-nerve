import type { GatewayAttachmentPolicy } from '@/lib/gatewayPolicy';
import type { AttachmentSource, ComposerDraft, StagedAttachment } from '../composerDrafts';
import { checkFileAgainstPolicy, checkRequestAgainstPolicy } from '../gatewayAttachments';
import { getInlineAttachmentMaxBytes, isUploadsEnabled, type UploadFeatureConfig } from '../uploadPolicy';
import {
  checkReadable,
  createServerPathBackedFile,
  FileRefused,
  inferMimeTypeFromName,
  resolveWorkspacePathToCanonicalReference,
  uploadBrowserFile,
} from './staging';

/** What decides how a file travels, as it stands when the work on the file starts. */
export interface AttachmentMeans {
  /** The limits of a Gateway that takes files in the message itself. Without them a file is uploaded first. */
  policy: GatewayAttachmentPolicy | null;
  config: () => Promise<UploadFeatureConfig>;
}

export const WORKSPACE_FILES_OFF = 'Workspace path attachments are disabled by configuration.';

/** Why this Nerve takes no files from the browser at all, or null when it does. */
export function browserFilesOff(config: UploadFeatureConfig): string | null {
  if (!isUploadsEnabled(config)) return 'Uploads are disabled by configuration.';
  if (!config.inlineEnabled) return 'Browser uploads are disabled by configuration. Attach a workspace file with "Add to chat" in the file browser.';
  return null;
}

/** The older upload path has a limit of its own for anything but images. */
function tooLargeToUpload(file: File, config: UploadFeatureConfig): string | null {
  if (file.type.startsWith('image/') || file.size <= getInlineAttachmentMaxBytes(config)) return null;
  const maxMb = Number.isInteger(config.inlineAttachmentMaxMb) ? String(config.inlineAttachmentMaxMb) : config.inlineAttachmentMaxMb.toFixed(1);
  const elsewhere = config.fileReferenceEnabled ? ', or attach it with "Add to chat" in the file browser' : '';
  return `"${file.name}" is too large to send as a browser upload (${maxMb}MB max inline). Choose a smaller file${elsewhere}.`;
}

type Attempt = ReturnType<ComposerDraft['startAttempt']>;

async function bring(source: AttachmentSource, { policy, config }: AttachmentMeans, attempt: Attempt): Promise<Partial<StagedAttachment>> {
  const allowed = await config();

  if ('path' in source) {
    if (!allowed.fileReferenceEnabled) throw new FileRefused(WORKSPACE_FILES_OFF);
    const { path, agentId } = source;
    const reference = await resolveWorkspacePathToCanonicalReference(path, agentId, attempt.signal);
    const mimeType = reference.mimeType || inferMimeTypeFromName(reference.originalName || path);
    return {
      file: createServerPathBackedFile({
        name: reference.originalName, absolutePath: reference.absolutePath, sizeBytes: reference.sizeBytes, mimeType,
      }),
      relativePath: reference.canonicalPath,
      previewUrl: mimeType.startsWith('image/')
        ? `/api/files/raw?path=${encodeURIComponent(reference.canonicalPath)}${agentId ? '&agentId=' + encodeURIComponent(agentId) : ''}`
        : undefined,
    };
  }

  const { file } = source;
  const off = browserFilesOff(allowed);
  if (off) throw new FileRefused(off);
  if (policy) {
    // Too large by itself, whatever goes beside it: reading it to its end would be for nothing
    const never = checkFileAgainstPolicy(file, policy) ?? checkRequestAgainstPolicy([file.size], 0, policy);
    if (never) throw new FileRefused(never);
    await checkReadable(file, attempt.signal);
    return {};
  }
  const tooLarge = tooLargeToUpload(file, allowed);
  if (tooLarge) throw new FileRefused(tooLarge);

  let shown: number | undefined;
  attempt.report({ stage: 'uploading' });
  const artifact = await uploadBrowserFile(file, {
    signal: attempt.signal,
    onSent: (uploaded) => {
      if (uploaded === shown) return;
      shown = uploaded;
      attempt.report({ uploaded });
    },
  });
  return {
    file: createServerPathBackedFile({
      name: file.name || artifact.originalName,
      absolutePath: artifact.absolutePath,
      sizeBytes: artifact.sizeBytes,
      mimeType: artifact.mimeType || file.type || 'application/octet-stream',
    }),
    relativePath: artifact.canonicalPath,
  };
}

/**
 * Makes one file of a draft ready to send, or says on the file why it is not. It belongs to the draft and not
 * to a composer on screen, so it goes on while another chat is open. Resolves to what went wrong, or to null
 * when the file is ready or was taken out meanwhile.
 */
export async function prepareAttachment(draft: ComposerDraft, id: string, means: AttachmentMeans): Promise<string | null> {
  const source = draft.read().stagedAttachments.find((item) => item.id === id)?.source;
  if (!source) return null;
  const attempt = draft.startAttempt(id);
  attempt.report({
    stage: 'preparing',
    mode: 'file' in source && means.policy ? 'gateway_attachment' : 'file_reference',
    uploaded: undefined,
    error: undefined,
  });
  try {
    const ready = await bring(source, means, attempt);
    attempt.finish({ ...ready, stage: undefined, uploaded: undefined });
    return null;
  } catch (reason) {
    const error = reason instanceof Error && reason.message ? reason.message : 'This file could not be attached';
    const counts = attempt.finish({ stage: reason instanceof FileRefused ? 'refused' : 'failed', uploaded: undefined, error });
    return counts ? error : null;
  }
}
