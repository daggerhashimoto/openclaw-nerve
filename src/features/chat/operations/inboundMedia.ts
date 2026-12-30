/**
 * Files that came with a prompt as `chat.send` attachments, as the transcript records them.
 *
 * The gateway keeps the prompt's text as the words alone and lists the files in
 * `__openclaw.media[]`: `{ url: "media://inbound/<id>", contentType, kind, fileName,
 * origin, sizeBytes }`. A document, audio or video is only there, and is shown as an
 * attachment chip. An image can be a content block of the row as well, which shows it; a
 * current gateway often records it in the list alone, and then it is read from here.
 */
import type { ChatMessage, TranscriptMedia } from '@/types';
import { fileMimeType } from '@/features/chat/gatewayAttachments';
import type { MessageImage, UploadAttachmentDescriptor } from '@/features/chat/types';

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

/** The entries of a prompt's list that `wanted` takes, as attachments. */
function recordedFiles(message: ChatMessage, wanted: (media: TranscriptMedia) => boolean): UploadAttachmentDescriptor[] {
  const media = message.__openclaw?.media;
  if (message.role !== 'user' || !Array.isArray(media)) return [];
  return media.flatMap((entry, index) => {
    if (!entry || typeof entry !== 'object' || !wanted(entry)) return [];
    if (!entry.url && !entry.path && !entry.fileName) return [];
    const ref = inboundMediaId(entry.url) ? entry.url : undefined;
    const name = mediaName(entry);
    return [{
      id: entry.url ?? entry.path ?? `media-${index}`,
      origin: 'upload' as const,
      mode: 'gateway_attachment' as const,
      name,
      mimeType: entry.contentType || (isImageMedia(entry) ? fileMimeType({ name, type: '' }) : 'application/octet-stream'),
      sizeBytes: typeof entry.sizeBytes === 'number' && Number.isFinite(entry.sizeBytes) ? entry.sizeBytes : 0,
      policy: { forwardToSubagents: false },
      ...(ref ? { mediaRef: ref } : {}),
    }];
  });
}

/** The non-image files recorded with a prompt, as attachment chips. */
export function mediaAttachmentChips(message: ChatMessage): UploadAttachmentDescriptor[] {
  return recordedFiles(message, (entry) => !isImageMedia(entry));
}

/** What is known of a picture a prompt shows already, to tell which of its files that is. */
export interface ShownPicture {
  name?: string;
  sizeBytes?: number;
}

/** How many bytes a base64 text holds. */
export function base64Bytes(content: string): number {
  const padding = /=*$/.exec(content.slice(-2))?.[0].length ?? 0;
  return Math.floor(((content.length - padding) * 3) / 4);
}

/**
 * Takes out of `files` the file each shown picture is, told by its size or else its name. A picture
 * stands for one file. Returns the pictures that could not be told.
 */
function takeShown(files: UploadAttachmentDescriptor[], shown: readonly ShownPicture[]): ShownPicture[] {
  return shown.filter((picture) => {
    let at = picture.sizeBytes ? files.findIndex((file) => file.sizeBytes === picture.sizeBytes) : -1;
    if (at < 0 && picture.name) at = files.findIndex((file) => file.name === picture.name);
    if (at < 0) return true;
    files.splice(at, 1);
    return false;
  });
}

/**
 * The images recorded with a prompt that its content does not show already.
 *
 * The list holds every image the prompt came with, so a picture in the content is one of them. When
 * its size does not say which (the content can hold a smaller copy), it is taken for the first one
 * left. Each picture stands for one image, so a pair with one picture in the content keeps the other.
 */
export function mediaPictures(message: ChatMessage, shown: readonly ShownPicture[] = []): UploadAttachmentDescriptor[] {
  const files = recordedFiles(message, isImageMedia);
  const untold = takeShown(files, shown);
  return files.slice(untold.length);
}

/** Whether the gateway recorded files with a prompt, images included: such a prompt can have no words. */
export function hasRecordedMedia(message: ChatMessage): boolean {
  return recordedFiles(message, () => true).length > 0;
}

/** The image types the server hands out to be drawn (see server/lib/raster-image.ts). */
const DRAWN_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/avif']);

/** Whether a file of a prompt can be drawn: an image of such a type that the gateway keeps. */
export function isInboundPicture(file: UploadAttachmentDescriptor): boolean {
  return inboundMediaId(file.mediaRef) !== null && DRAWN_TYPES.has(file.mimeType.split(';')[0].trim().toLowerCase());
}

/** Where the server hands out an inbound image to be drawn. */
export function inboundPictureUrl(file: UploadAttachmentDescriptor): string {
  return `/api/chat-attachment?ref=${encodeURIComponent(file.mediaRef ?? '')}&name=${encodeURIComponent(file.name)}&view=image`;
}

/**
 * The files of a prompt, without the images its previews show. A prompt sent from this tab keeps
 * its previews when the recorded prompt takes its place, and that one lists the images as well.
 */
export function filesBesidePreviews(files: readonly UploadAttachmentDescriptor[], previews: readonly MessageImage[]): UploadAttachmentDescriptor[] {
  const left = files.filter(isInboundPicture);
  takeShown(left, previews.map((image) => ({ name: image.name, sizeBytes: base64Bytes(image.content) })));
  return files.filter((file) => !isInboundPicture(file) || left.includes(file));
}
