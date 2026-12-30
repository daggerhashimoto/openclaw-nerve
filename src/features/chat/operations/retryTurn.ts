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
import type { ChatMsg, ImageAttachment, OutgoingUploadPayload, UploadAttachmentDescriptor } from '@/features/chat/types';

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
  /** Why the gateway did not take it when it was sent again. */
  refused?: string;
  /** The offer was rebuilt from the gateway's keyed transcript, not this tab's memory of its own send. */
  fromHistory?: boolean;
  /** The files the transcript records with the prompt, whose bytes can be had again. */
  files?: RetryFileRef[];
}

/** A file recorded with a prompt in the transcript, where its bytes can be read from again. */
export interface RetryFileRef {
  name: string;
  mimeType: string;
  /** How to read it: `inbound` asks the server for a stored gateway attachment, `inline` decodes base64 the row still holds. */
  via: 'inbound' | 'inline';
  /** `inbound`: the `media://inbound/<id>` reference. `inline`: base64 without a data URL prefix. */
  ref: string;
}

export type RetryResult = { ok: true } | { ok: false; error: string } | { ok: false; missing: string[]; /** Something is left to send without them. */ rest: boolean };

/** The key a prompt went out under, also on its recorded copy (`<key>:user` from 2026.9). */
function promptKey(prompt: ChatMsg): string | null {
  return prompt.tempId ?? prompt.idempotencyKey?.replace(/:user$/, '') ?? null;
}

/** Whether the message this tab last sent in a chat failed and is still the last prompt there. */
export function canSendAgain(messages: readonly ChatMsg[], sent: SentPrompt | undefined): sent is SentPrompt {
  if (!sent) return false;
  let failed = sent.failed === true;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === 'user' && !msg.isSystemNotification) {
      return failed && !msg.failed && !msg.pending && !msg.unconfirmed && promptKey(msg) === sent.key;
    }
    if (msg.stopped || (msg.delivery && msg.delivery.from !== 'post')) return false;
    if (msg.role !== 'assistant') continue;
    if (msg.liveFinal && msg.liveFinal.runId !== sent.key) return false;
    if (msg.terminalRunId !== undefined) {
      if (msg.terminalRunId !== sent.key) return false;
      // A dropped connection can cost us the error frame. Never infer it from text or session status.
      if (msg.terminalError) failed = true;
    }
  }
  return false;
}

/** The files a recorded prompt came with: stored gateway attachments, and the images its row still holds. */
function recordedFiles(msg: ChatMsg): RetryFileRef[] {
  const files: RetryFileRef[] = [];
  for (const chip of msg.uploadAttachments ?? []) {
    if (chip.mode === 'gateway_attachment' && chip.mediaRef) {
      files.push({ name: chip.name, mimeType: chip.mimeType, via: 'inbound', ref: chip.mediaRef });
    }
  }
  for (const image of msg.images ?? []) {
    if (image.content) files.push({ name: image.name || 'image', mimeType: image.mimeType || 'image/png', via: 'inline', ref: image.content });
  }
  return files;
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

/** The bytes of a file a recorded prompt came with, or null when the server cannot serve it. */
async function recordedFileBytes(file: RetryFileRef): Promise<File | null> {
  try {
    let bytes: Uint8Array<ArrayBuffer>;
    if (file.via === 'inline') {
      const binary = atob(file.ref);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    } else {
      const response = await fetch(`/api/chat-attachment?${new URLSearchParams({ ref: file.ref, name: file.name })}`);
      if (!response.ok) return null;
      bytes = new Uint8Array(await response.arrayBuffer());
    }
    if (!bytes.byteLength) return null;
    return new File([bytes], file.name, { type: file.mimeType });
  } catch {
    return null;
  }
}

/** The chip a recorded file shows as in the bubble it goes out in. */
function recordedDescriptor(file: RetryFileRef, bytes: File, index: number): UploadAttachmentDescriptor {
  return {
    id: `recorded-${index}`,
    origin: 'upload',
    mode: 'gateway_attachment',
    name: file.name,
    mimeType: file.mimeType,
    sizeBytes: bytes.size,
    policy: { forwardToSubagents: false },
  };
}

/** The files of a sent message, ready to go out again. `missing` names each that is gone; the payload is without them. */
export async function filesToSendAgain(sent: SentPrompt, agentId: string | null): Promise<{ uploadPayload?: OutgoingUploadPayload; missing: string[] }> {
  const payload = sent.uploadPayload;
  if (!payload && sent.fromHistory) {
    // A recorded prompt: fetch its files back, so they go out with the words as before.
    const fetched = await Promise.all((sent.files ?? []).map(async (file) => ({ file, bytes: await recordedFileBytes(file) })));
    const missing = fetched.filter((one) => !one.bytes).map((one) => one.file.name);
    const descriptors = fetched.flatMap((one, index) => (one.bytes ? [recordedDescriptor(one.file, one.bytes, index)] : []));
    const gatewayFiles = fetched.flatMap((one, index) => (one.bytes ? [{ descriptorId: `recorded-${index}`, file: one.bytes, origin: 'file' as const }] : []));
    return {
      uploadPayload: descriptors.length ? { descriptors, manifest: { enabled: false, exposeInlineBase64ToAgent: false, allowSubagentForwarding: false }, gatewayFiles } : undefined,
      missing,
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
