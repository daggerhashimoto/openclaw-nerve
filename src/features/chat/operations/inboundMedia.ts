/**
 * Files that came with a prompt as `chat.send` attachments, as the transcript records them.
 *
 * The gateway keeps the prompt's text as the words alone and lists the files in
 * `__openclaw.media[]`: `{ url: "media://inbound/<id>", contentType, kind, fileName,
 * origin, sizeBytes }`. An image is also a content block of the row, and is shown as an
 * image; every other file (a document, audio, video) is shown as an attachment chip, so
 * it is read from here.
 */
import type { ChatMessage, TranscriptMedia } from '@/types';
import type { UploadAttachmentDescriptor } from '@/features/chat/types';

export const INBOUND_MEDIA_PREFIX = 'media://inbound/';

/** The id the gateway adds to a stored name: `notes---<uuid>.txt`. */
const STORED_NAME_SUFFIX = /---[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\.[^./]*$|$)/i;

function isImageMedia(media: TranscriptMedia): boolean {
  return media.kind === 'image' || Boolean(media.contentType?.toLowerCase().startsWith('image/'));
}

/** The name a person gave the file: the recorded `fileName`, else the stored name without its id. */
function mediaName(media: TranscriptMedia): string {
  const named = media.fileName?.trim();
  if (named) return named;
  const stored = (media.url ?? media.path ?? '').split('/').filter(Boolean).pop() ?? '';
  return stored.replace(STORED_NAME_SUFFIX, '') || 'attachment';
}

/** The id of a `media://inbound/<id>` reference, or null for anything else. */
export function inboundMediaId(ref: string | undefined): string | null {
  if (!ref || !ref.startsWith(INBOUND_MEDIA_PREFIX)) return null;
  const id = ref.slice(INBOUND_MEDIA_PREFIX.length);
  return id && !id.includes('/') ? id : null;
}

/** The non-image files recorded with a prompt, as attachment chips. */
export function mediaAttachmentChips(message: ChatMessage): UploadAttachmentDescriptor[] {
  const media = message.__openclaw?.media;
  if (message.role !== 'user' || !Array.isArray(media)) return [];
  return media.flatMap((entry, index) => {
    if (!entry || typeof entry !== 'object' || isImageMedia(entry)) return [];
    if (!entry.url && !entry.path && !entry.fileName) return [];
    const ref = inboundMediaId(entry.url) ? entry.url : undefined;
    return [{
      id: entry.url ?? entry.path ?? `media-${index}`,
      origin: 'upload' as const,
      mode: 'gateway_attachment' as const,
      name: mediaName(entry),
      mimeType: entry.contentType || 'application/octet-stream',
      sizeBytes: typeof entry.sizeBytes === 'number' && Number.isFinite(entry.sizeBytes) ? entry.sizeBytes : 0,
      policy: { forwardToSubagents: false },
      ...(ref ? { mediaRef: ref } : {}),
    }];
  });
}
