/**
 * Sending the message of a failed turn again.
 *
 * Sending is not undone, so this offers only what is certain: a message this tab sent, whose own run this
 * tab saw fail, while it is still the last one in its chat. The transcript cannot tell as much. There the
 * words of a channel, of another agent and of the operator all carry a send key.
 *
 * A run can have done part of the work before it failed, so it is always a new turn: a new prompt under a
 * new key, with the words and files of the old one.
 */
import type { ChatMsg, ImageAttachment, OutgoingUploadPayload } from '@/features/chat/types';

/** A message this tab sent, kept with its files until its run ends well. */
export interface SentPrompt {
  /** The key it went out under, which is also the id of the run it began. */
  key: string;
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
  if (!sent?.failed) return false;
  const prompt = messages.filter((msg) => msg.role === 'user' && !msg.isSystemNotification).at(-1);
  return prompt !== undefined && promptKey(prompt) === sent.key
    // Another run has reported since, such as an automation: the chat went on.
    && !messages.slice(messages.indexOf(prompt) + 1).some((msg) => msg.role === 'assistant' && msg.terminalRunId !== undefined && msg.terminalRunId !== sent.key);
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
