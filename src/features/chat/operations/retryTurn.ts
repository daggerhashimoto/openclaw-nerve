/**
 * Sending the message of a failed turn again.
 *
 * Sending is not undone, so this offers only what is certain: a message this tab sent, whose own run this
 * tab saw fail live or in a keyed terminal reply, while it is still the last one in its chat. A transcript
 * alone cannot say whose words they were: a channel, another agent and the operator all carry a send key.
 *
 * A run can have done part of the work before it failed, so it is always a new turn: a new prompt under a
 * new key, with the words and files of the old one.
 */
import { fileMimeType } from '@/features/chat/gatewayAttachments';
import type { ChatMsg, ImageAttachment, MessageImage, OutgoingUploadPayload, UploadAttachmentDescriptor } from '@/features/chat/types';
import type { ChatMessage } from '@/types';
import { inboundMediaId } from './inboundMedia';

/** A message this tab sent, kept with its files until its run ends well. */
export interface SentPrompt {
  /** The key it went out under, which is also the id of the run it began. */
  key: string;
  /** A reset can replace the chat under the same key. */
  sessionId?: string;
  text: string;
  images?: ImageAttachment[];
  uploadPayload?: OutgoingUploadPayload;
  /** Its run ended in an error. */
  failed?: true;
  /** When that was heard: what its run had written by then is no answer to it. */
  failedAt?: number;
  /** Why the gateway did not take it when it was sent again. */
  refused?: string;
  /** The offer was rebuilt from the gateway's keyed transcript, not this tab's memory of its own send. */
  fromHistory?: boolean;
  /** Every file the transcript records with the prompt, also one that nothing here can bring back. */
  files?: RetryFileRef[];
}

/** A file recorded with a prompt in the transcript, and where it can be had again. */
export interface RetryFileRef {
  name: string;
  mimeType: string;
  /**
   * How to get it: `inbound` asks the server for a stored gateway attachment, `inline` decodes base64 the
   * row still holds, `hosted` fetches it from the Nerve route that shows it, `reference` sends its path in
   * the workspace again. `lost`: the transcript says it was there, and not where it is.
   */
  via: 'inbound' | 'inline' | 'hosted' | 'reference' | 'lost';
  /**
   * `inbound`: the `media://inbound/<id>` reference. `inline`: base64 without a data URL prefix.
   * `hosted`: a path on this origin. `reference`: the path the agent was given. `lost`: nothing.
   */
  ref: string;
  /** `reference`: the file as the message listed it. */
  descriptor?: UploadAttachmentDescriptor;
}

export type RetryResult = { ok: true } | { ok: false; error: string } | { ok: false; missing: string[]; /** Something is left to send without them. */ rest: boolean };

/** The key a prompt went out under, also on its recorded copy (`<key>:user` from 2026.9). */
export function promptKey(prompt: ChatMsg): string | null {
  return prompt.tempId ?? prompt.idempotencyKey?.replace(/:user$/, '') ?? null;
}

/** The notice of a run that ended in an error, as this screen raises it (see chatErrorText). */
const isErrorNotice = (msg: ChatMsg) => msg.role === 'system' && !msg.isSystemNotification && /^error\b/i.test(msg.rawText);

/** Whether a row is the reply its run ended with, live or as history marks it. */
const endsRun = (msg: ChatMsg) => Boolean(msg.liveFinal) || (msg.terminalRunId !== undefined && msg.terminalPart === undefined);

/** Whether the message this tab last sent in a chat failed and is still the last prompt there. */
export function canSendAgain(messages: readonly ChatMsg[], sent: SentPrompt | undefined): sent is SentPrompt {
  if (!sent) return false;
  let failed = false;
  let noticed = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === 'user' && !msg.isSystemNotification) {
      return (failed || sent.failed === true) && !msg.failed && !msg.pending && !msg.unconfirmed && promptKey(msg) === sent.key;
    }
    if (msg.stopped || (msg.delivery && msg.delivery.from !== 'post')) return false;
    if (isErrorNotice(msg)) noticed = true;
    if (msg.role !== 'assistant') continue;
    if (msg.liveFinal && msg.liveFinal.runId !== sent.key) return false;
    if (msg.terminalRunId !== undefined && msg.terminalRunId !== sent.key) return false;
    // A dropped connection can cost us the error frame. Never infer it from text or session status.
    if (msg.terminalError) failed = true;
    else if (!failed && endsRun(msg)) {
      // The run ended well after all, unless this is what it wrote before the failure this tab heard.
      const before = noticed || (sent.failedAt !== undefined && msg.timestamp.getTime() <= sent.failedAt);
      if (!sent.failed || !before) return false;
    }
  }
  return false;
}

const isPicture = (file: RetryFileRef) => file.mimeType.startsWith('image/');
const lostFile = (name: string, mimeType: string): RetryFileRef => ({ name, mimeType, via: 'lost', ref: '' });

/** An image of the row: its bytes, or the address it is shown from. */
function recordedImage(image: MessageImage): RetryFileRef {
  const name = image.name || 'image';
  const mimeType = image.mimeType || 'image/png';
  const bytes = image.content || /^data:[^,]*;base64,(.+)$/s.exec(image.preview ?? '')?.[1];
  if (bytes) return { name, mimeType, via: 'inline', ref: bytes };
  return image.preview?.startsWith('/api/') ? { name, mimeType, via: 'hosted', ref: image.preview } : lostFile(name, mimeType);
}

/** An image the row shows from an address. Only Nerve's own routes are read again, never another site. */
function shownImage({ url, alt }: { url: string; alt?: string }): RetryFileRef {
  // An image the history left out is named after its place in the transcript.
  const leftOut = /^message-\d+-image-(\d+)(\.\w+)$/.exec(alt ?? '');
  const name = leftOut ? `image-${Number(leftOut[1]) + 1}${leftOut[2]}` : alt || 'image';
  const known = fileMimeType({ name, type: '' });
  const mimeType = known === 'application/octet-stream' ? 'image/png' : known;
  if (inboundMediaId(url)) return { name, mimeType, via: 'inbound', ref: url };
  return url.startsWith('/api/') ? { name, mimeType, via: 'hosted', ref: url } : lostFile(name, mimeType);
}

/** A file the message listed in its text, or the gateway beside it. An inline image is not here: its row holds it. */
function recordedChip(chip: UploadAttachmentDescriptor): RetryFileRef {
  // The list comes from the text of the message: nothing vouches for its fields.
  const name = chip.name || 'attachment';
  const mimeType = chip.mimeType || 'application/octet-stream';
  if (chip.mode === 'file_reference') {
    const path = chip.reference?.path;
    return path ? { name, mimeType, via: 'reference', ref: path, descriptor: chip } : lostFile(name, mimeType);
  }
  if (chip.mode === 'inline' && chip.inline?.base64) return { name, mimeType, via: 'inline', ref: chip.inline.base64 };
  return chip.mediaRef ? { name, mimeType, via: 'inbound', ref: chip.mediaRef } : lostFile(name, mimeType);
}

/** What the gateway lists beside the prompt's text: every attachment, also an image its row does not show. */
function recordedMedia(entry: ChatMessage | undefined): RetryFileRef[] {
  const media = entry?.__openclaw?.media;
  if (!Array.isArray(media)) return [];
  return media.map((item) => {
    const image = item?.kind === 'image' || item?.contentType?.toLowerCase().startsWith('image/');
    const name = item?.fileName?.trim() || (image ? 'image' : 'attachment');
    const mimeType = item?.contentType || (image ? 'image/png' : 'application/octet-stream');
    return item && inboundMediaId(item.url) ? { name, mimeType, via: 'inbound', ref: item.url! } : lostFile(name, mimeType);
  });
}

/**
 * Every file a recorded prompt came with. `entry` is the transcript entry the row was made from, when it is
 * at hand: it can name files the row does not show. What cannot be had again is listed as `lost`, never left out.
 */
export function recordedFiles(msg: ChatMsg, entry?: ChatMessage): RetryFileRef[] {
  const chips = msg.uploadAttachments ?? [];
  const isInlineImage = (chip: UploadAttachmentDescriptor) => chip.mode === 'inline' && Boolean(chip.mimeType?.startsWith('image/'));
  const listed = chips.filter((chip) => !isInlineImage(chip)).map(recordedChip);
  // Older gateways name the stored copy of each attachment by its path or address (`MediaPath`, `MediaUrl`).
  const isStoredCopy = ({ url }: { url: string }) => !url.startsWith('/api/') || url.startsWith('/api/files?');
  const shown = msg.extractedImages ?? [];

  // One attachment can be recorded in several ways. The fullest record is the one to go by, so none goes out twice.
  let attached = [
    ...listed.filter((file) => file.via !== 'reference'),
    ...(msg.images ?? []).map(recordedImage),
    ...shown.filter((image) => !isStoredCopy(image)).map(shownImage),
  ];
  const lostIn = (files: RetryFileRef[]) => files.filter((file) => file.via === 'lost').length;
  for (const record of [recordedMedia(entry), shown.filter(isStoredCopy).map(shownImage)]) {
    if (record.length > attached.length || (record.length === attached.length && lostIn(record) < lostIn(attached))) attached = record;
  }

  // An image named in the text or left in the entry as a bare block, with nothing to read it from.
  const named = chips.filter(isInlineImage);
  const blocks = Array.isArray(entry?.content) ? entry.content.filter((block) => block.type === 'image').length : 0;
  const pictures = attached.filter(isPicture).length;
  const lost = Array.from({ length: Math.max(0, named.length, blocks) }, (_, i) => lostFile(named[i]?.name ?? 'image', named[i]?.mimeType ?? 'image/png'));
  return [...listed.filter((file) => file.via === 'reference'), ...attached, ...lost.slice(pictures)];
}

/**
 * The last prompt in the transcript whose keyed send the gateway recorded, with the reply that
 * ended its run in an error. A channel's or another sender's words carry their provenance and
 * are refused; the files come back by reference, so the offer carries them. An offer like this
 * survives a reload, where the tab's own memory of a send does not.
 */
export function sendAgainFromHistory(messages: readonly ChatMsg[]): SentPrompt | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === 'user' && !msg.isSystemNotification) {
      const key = promptKey(msg);
      if (!key || msg.fromElsewhere || msg.failed || msg.pending || msg.unconfirmed) return null;
      const files = recordedFiles(msg);
      const sent: SentPrompt = { key, text: msg.rawText, fromHistory: true, ...(files.length ? { files } : {}) };
      return canSendAgain(messages, sent) ? sent : null;
    }
    if (msg.stopped || (msg.delivery && msg.delivery.from !== 'post')) return null;
    if (msg.role !== 'assistant') continue;
  }
  return null;
}

/** A picked file can have been moved, changed or deleted since: the browser then refuses to read it. */
const readable = (file: File) => new Promise<boolean>((resolve) => {
  const reader = new FileReader();
  reader.onload = () => resolve(true);
  reader.onerror = () => resolve(false);
  reader.readAsArrayBuffer(file.slice(0, 1));
});

/** Whether the file a prompt refers to by path is still there. Only a clear no counts: the path can go out again unchecked. */
async function referenceGone(path: string, agentId: string | null): Promise<boolean> {
  try {
    const query = new URLSearchParams({ path, ...(agentId ? { agentId } : {}) });
    return (await fetch(`/api/files/resolve?${query.toString()}`)).status === 404;
  } catch {
    return false;
  }
}

/** The bytes of a file a recorded prompt came with, or null when they cannot be had. */
async function recordedFileBytes(file: RetryFileRef): Promise<File | null> {
  if (file.via === 'lost') return null;
  try {
    let bytes: Uint8Array<ArrayBuffer>;
    let type = file.mimeType;
    if (file.via === 'inline') {
      const binary = atob(file.ref);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    } else {
      const response = await fetch(file.via === 'hosted'
        ? file.ref : `/api/chat-attachment?${new URLSearchParams({ ref: file.ref, name: file.name })}`);
      if (!response.ok) return null;
      const served = response.headers.get('content-type') ?? '';
      // A page or an error in the image's place is not the image.
      if (file.via === 'hosted' && /^(text\/html|application\/json)\b/i.test(served)) return null;
      if (file.via === 'hosted' && served.startsWith('image/')) type = served.split(';')[0];
      bytes = new Uint8Array(await response.arrayBuffer());
    }
    if (!bytes.byteLength) return null;
    return new File([bytes], file.name, { type });
  } catch {
    return null;
  }
}

/** A recorded file as it goes out again: its path as the message listed it, or its bytes. Null when it is gone. */
async function recordedUpload(file: RetryFileRef, id: string, agentId: string | null): Promise<{ descriptor: UploadAttachmentDescriptor; bytes?: File } | null> {
  if (file.via === 'reference') {
    return file.descriptor && !await referenceGone(file.ref, agentId) ? { descriptor: { ...file.descriptor, id } } : null;
  }
  const bytes = await recordedFileBytes(file);
  if (!bytes) return null;
  return {
    bytes,
    descriptor: {
      id, origin: 'upload', mode: 'gateway_attachment', name: file.name, mimeType: bytes.type || file.mimeType, sizeBytes: bytes.size,
      policy: { forwardToSubagents: false },
    },
  };
}

/** The files of a sent message, ready to go out again. `missing` names each that is gone; the payload is without them. */
export async function filesToSendAgain(sent: SentPrompt, agentId: string | null): Promise<{ uploadPayload?: OutgoingUploadPayload; missing: string[] }> {
  const payload = sent.uploadPayload;
  if (!payload && sent.fromHistory) {
    // A recorded prompt: get its files back, so they go out with the words as before.
    const files = sent.files ?? [];
    const uploads = await Promise.all(files.map((file, index) => recordedUpload(file, `recorded-${index}`, agentId)));
    const descriptors = uploads.flatMap((one) => (one ? [one.descriptor] : []));
    const gatewayFiles = uploads.flatMap((one) => (one?.bytes ? [{ descriptorId: one.descriptor.id, file: one.bytes, origin: 'file' as const }] : []));
    // Only a path is listed in the text; an attachment travels beside it.
    const enabled = descriptors.some((item) => item.mode === 'file_reference');
    return {
      uploadPayload: descriptors.length ? { descriptors, manifest: { enabled, exposeInlineBase64ToAgent: false, allowSubagentForwarding: enabled }, gatewayFiles } : undefined,
      missing: files.flatMap((file, index) => (uploads[index] ? [] : [file.name])),
    };
  }
  if (!payload) return { missing: [] };
  const gone = new Map<string, string>();
  await Promise.all([
    ...(payload.gatewayFiles ?? []).map(async ({ descriptorId, file }) => {
      if (!await readable(file)) gone.set(descriptorId, file.name);
    }),
    ...payload.descriptors.map(async (item) => {
      if (item.reference && await referenceGone(item.reference.path, agentId)) gone.set(item.id, item.name);
    }),
  ]);
  const descriptors = payload.descriptors.filter((item) => !gone.has(item.id));
  return {
    uploadPayload: descriptors.length
      ? { ...payload, descriptors, gatewayFiles: payload.gatewayFiles?.filter((file) => !gone.has(file.descriptorId)) } : undefined,
    missing: [...gone.values()],
  };
}
