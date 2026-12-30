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
import type { ChatMsg, ImageAttachment, OutgoingUploadPayload } from '@/features/chat/types';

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

/** The files of a sent message, ready to go out again. `missing` names each that is gone; the payload is without them. */
export async function filesToSendAgain(sent: SentPrompt, agentId: string | null): Promise<{ uploadPayload?: OutgoingUploadPayload; missing: string[] }> {
  const payload = sent.uploadPayload;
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
