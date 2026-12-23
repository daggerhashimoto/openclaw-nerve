/**
 * sendMessage: Pure functions for building and sending chat messages.
 *
 * Extracted from ChatContext.handleSend. No React hooks, setState, or refs.
 */
import { generateMsgId } from '@/features/chat/types';
import type { ChatMsg, ImageAttachment, OutgoingUploadPayload, UploadAttachmentDescriptor } from '@/features/chat/types';
import { renderMarkdown } from '@/utils/helpers';
import { buildGatewayAttachments, sendTimeoutMs } from '@/features/chat/gatewayAttachments';

// ─── Voice → TTS prompt hint ───────────────────────────────────────────────────
const VOICE_PREFIX = '[voice] ';
const TTS_HINT = '\n\n[system: User sent a voice message. Always include your full text reply AND a [tts:...] marker so it plays back as audio. Never send only TTS markers — the response must be readable in chat too. TTS marker format: [tts: your spoken text here] — place it at the end of your reply. Example reply:\n\nHere is my text response.\n\n[tts: Here is my text response.]]';
const UPLOAD_MANIFEST_OPEN = '<nerve-upload-manifest>';
const UPLOAD_MANIFEST_CLOSE = '</nerve-upload-manifest>';

/** Detect voice messages and append a TTS prompt hint for the agent. */
export function applyVoiceTTSHint(text: string): string {
  if (!text.startsWith(VOICE_PREFIX)) return text;
  return text + TTS_HINT;
}

/**
 * A file reference as the agent reads it: the path, once. The `file://` URI of the
 * same file is left out: an agent backend that attaches the images a prompt
 * mentions (OpenClaw does, for a Claude CLI agent and an embedded one) finds a
 * path and a URI as two references and attaches the image twice, at twice the
 * tokens.
 */
function withoutFileUri(descriptor: UploadAttachmentDescriptor): UploadAttachmentDescriptor {
  if (!descriptor.reference || descriptor.reference.uri === undefined) return descriptor;
  const { kind, path } = descriptor.reference;
  return { ...descriptor, reference: { kind, path } };
}

function sanitizeUploadDescriptor(
  descriptor: UploadAttachmentDescriptor,
  exposeInlineBase64ToAgent: boolean,
): UploadAttachmentDescriptor {
  if (descriptor.mode !== 'inline' || !descriptor.inline) {
    return withoutFileUri(descriptor);
  }

  const inline = {
    ...descriptor.inline,
    previewUrl: undefined,
    base64: exposeInlineBase64ToAgent ? descriptor.inline.base64 : '',
  };

  return withoutFileUri({
    ...descriptor,
    inline,
  });
}

export function appendUploadManifest(
  text: string,
  uploadPayload?: OutgoingUploadPayload,
): string {
  if (!uploadPayload?.manifest.enabled) return text;
  // A gateway attachment travels beside the text, not in it
  const listed = uploadPayload.descriptors.filter((descriptor) => descriptor.mode !== 'gateway_attachment');
  if (listed.length === 0) return text;

  const manifest = {
    version: 1,
    attachments: listed.map((descriptor) =>
      sanitizeUploadDescriptor(descriptor, uploadPayload.manifest.exposeInlineBase64ToAgent),
    ),
  };

  return `${text}\n\n${UPLOAD_MANIFEST_OPEN}${JSON.stringify(manifest)}${UPLOAD_MANIFEST_CLOSE}`;
}

// ─── RPC type alias ────────────────────────────────────────────────────────────
type RpcFn = (method: string, params: Record<string, unknown>, options?: { timeoutMs?: number }) => Promise<unknown>;

export type ChatSendStatus = 'started' | 'in_flight' | 'ok';

export interface ChatSendAck {
  runId?: string;
  status?: ChatSendStatus;
}

// ─── Build optimistic user message ─────────────────────────────────────────────

/**
 * Build the optimistic ChatMsg for a user message, ready for immediate insertion.
 * Returns both the message and a tempId for later confirmation/failure updates.
 */
export function buildUserMessage(params: {
  text: string;
  images?: ImageAttachment[];
  uploadPayload?: OutgoingUploadPayload;
  /** A reply is on screen, so this message waits for it. */
  midRun?: boolean;
}): { msg: ChatMsg; tempId: string } {
  const { text, images, uploadPayload, midRun = false } = params;
  const tempId = crypto.randomUUID ? crypto.randomUUID() : 'temp-' + Date.now();

  const msg: ChatMsg = {
    msgId: generateMsgId(),
    role: 'user',
    html: renderMarkdown(text),
    rawText: text,
    timestamp: new Date(),
    images: images?.map(i => ({
      mimeType: i.mimeType,
      content: i.content,
      preview: i.preview,
      name: i.name,
    })),
    uploadAttachments: uploadPayload?.descriptors,
    pending: true,
    tempId,
    ...(midRun ? { midRun } : {}),
  };

  return { msg, tempId };
}

// ─── Send the chat message via RPC ─────────────────────────────────────────────

/**
 * Send a chat message through the gateway RPC. Pure network call: no state management.
 */
export async function sendChatMessage(params: {
  rpc: RpcFn;
  sessionKey: string;
  text: string;
  images?: ImageAttachment[];
  uploadPayload?: OutgoingUploadPayload;
  idempotencyKey: string;
}): Promise<ChatSendAck> {
  const { rpc, sessionKey, text, images, uploadPayload, idempotencyKey } = params;

  const messageWithManifest = appendUploadManifest(text, uploadPayload);

  const rpcParams: Record<string, unknown> = {
    sessionKey,
    message: applyVoiceTTSHint(messageWithManifest),
    deliver: false,
    idempotencyKey,
  };

  const attachments: object[] = (images ?? []).map(i => ({
    mimeType: i.mimeType,
    content: i.content,
  }));
  const gatewayFiles = uploadPayload?.gatewayFiles ?? [];
  if (gatewayFiles.length > 0) {
    attachments.push(...await buildGatewayAttachments(gatewayFiles));
  }
  if (attachments.length > 0) rpcParams.attachments = attachments;

  // Files make the request large: give the upload and the Gateway's staging time to answer
  const totalFileBytes = gatewayFiles.reduce((total, { file }) => total + file.size, 0);
  const ackRaw = gatewayFiles.length > 0
    ? await rpc('chat.send', rpcParams, { timeoutMs: sendTimeoutMs(totalFileBytes) })
    : await rpc('chat.send', rpcParams);
  const ack = (ackRaw || {}) as { runId?: unknown; status?: unknown };

  const status = typeof ack.status === 'string' && ['started', 'in_flight', 'ok'].includes(ack.status)
    ? (ack.status as ChatSendStatus)
    : undefined;

  return {
    runId: typeof ack.runId === 'string' ? ack.runId : undefined,
    status,
  };
}
