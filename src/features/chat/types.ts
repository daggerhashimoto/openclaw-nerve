export interface ImageAttachment {
  id: string;
  mimeType: string;
  // Base64 without a data URL prefix, as the gateway expects it.
  content: string;
  // Data URL for display.
  preview: string;
  name: string;
}

/** Image data as stored on messages (no id needed: not user-removable) */
export type MessageImage = Omit<ImageAttachment, 'id'>;

/**
 * How an upload reaches the agent: `inline` and `file_reference` (a path in the upload
 * manifest in the message text) or `gateway_attachment` (a `chat.send` attachment the
 * Gateway stores for the agent, with nothing in the text).
 */
export type UploadMode = 'inline' | 'file_reference' | 'gateway_attachment';
export type UploadAttachmentOrigin = 'upload' | 'server_path';

export interface UploadAttachmentPolicy {
  forwardToSubagents: boolean;
}

export interface InlineUploadReference {
  encoding: 'base64';
  base64: string;
  base64Bytes: number;
  previewUrl?: string;
  compressed: boolean;
}

export type UploadPreparationOutcome =
  | 'inline_ready'
  | 'optimized_inline'
  | 'file_reference_ready'
  | 'downgraded_to_file_reference'
  | 'blocked_inline';

export interface UploadPreparationMetadata {
  sourceMode: UploadMode;
  finalMode: UploadMode;
  outcome: UploadPreparationOutcome;
  reason?: string;
  originalMimeType: string;
  originalSizeBytes: number;
  inlineBase64Bytes?: number;
  contextSafetyMaxBytes?: number;
  inlineTargetBytes?: number;
  inlineChosenWidth?: number;
  inlineChosenHeight?: number;
  inlineIterations?: number;
  inlineMinDimension?: number;
  inlineFallbackReason?: string;
  localPathAvailable?: boolean;
}

export interface FileUploadReference {
  kind: 'local_path';
  path: string;
  /**
   * The `file://` form of `path`. Not sent to the agent (see appendUploadManifest),
   * so a prompt written since then has none; earlier ones in history do.
   */
  uri?: string;
}

export interface UploadAttachmentDescriptor {
  id: string;
  origin: UploadAttachmentOrigin;
  mode: UploadMode;
  name: string;
  mimeType: string;
  sizeBytes: number;
  inline?: InlineUploadReference;
  reference?: FileUploadReference;
  preparation?: UploadPreparationMetadata;
  policy: UploadAttachmentPolicy;
  /** On a gateway attachment read back from history: its `media://inbound/<id>` reference. */
  mediaRef?: string;
}

export interface UploadManifestOptions {
  enabled: boolean;
  exposeInlineBase64ToAgent: boolean;
  allowSubagentForwarding: boolean;
}

/** A file the message carries as a `chat.send` attachment; its bytes are read when the message goes out. */
export interface GatewayUploadFile {
  /** The descriptor in the payload that stands for this file. */
  descriptorId: string;
  file: File;
  /** Where the file came from: the picker or a drop (`file`), or the clipboard (`paste`). */
  origin: 'file' | 'paste';
}

export interface OutgoingUploadPayload {
  /** Every attachment of the message, for its bubble; `gateway_attachment` ones stay out of the manifest. */
  descriptors: UploadAttachmentDescriptor[];
  manifest: UploadManifestOptions;
  /** The files sent as `chat.send` attachments. */
  gatewayFiles?: GatewayUploadFile[];
}

/**
 * What a send came to, for a composer that keeps its draft when the Gateway refused it.
 * `unconfirmed`: the message went out but its answer was lost (the connection dropped, or no
 * answer came in time), so the Gateway may have taken it.
 * `said`: `error` is a whole sentence, and nothing went to the Gateway as a message.
 */
export type SendResult = { ok: true } | { ok: false; error: string; unconfirmed?: true; sendKey?: string; said?: true };
export const UNKNOWN_DELIVERY = 'Delivery unknown · Check chat before resending';

export type ChatMsgRole = 'user' | 'assistant' | 'tool' | 'toolResult' | 'system' | 'event';

/**
 * An assistant row with nothing to show: no words, images or charts. A transcript
 * entry of tool blocks or an unknown block type used to reach the screen as one,
 * a name and a time above an empty body; the panel never draws it.
 */
export function isBlankAssistantRow(msg: ChatMsg): boolean {
  if (msg.role !== 'assistant') return false;
  if (msg.isThinking || msg.isSystemNotification || msg.questionSummary || msg.streaming) return false;
  if (msg.images?.length || msg.extractedImages?.length || msg.charts?.length || msg.uploadAttachments?.length) return false;
  return !(msg.rawText || '').trim() && !(msg.html || '').replace(/<[^>]*>/g, '').trim();
}

/** A `sessions_send` message between two agents, as either chat shows it (see agentMessages). */
export interface AgentMessage {
  direction: 'received' | 'sent';
  /** The other session: who sent it, or who it went to. */
  sessionKey?: string;
  agentId?: string;
  /** The other session's name when the gateway or the call gives one (an automation, a labelled chat). */
  sessionLabel?: string;
  /** The sender's short preview. */
  summary?: string;
  /** On a sent message: its words. A received one holds them in rawText. */
  text?: string;
  /** What went wrong with a sent message, in the gateway's words, and whether it arrived all the same. */
  problem?: { reason: string; arrived: 'yes' | 'no' | 'unknown' };
  /** An answer the call waited for. */
  reply?: string;
}

/** A single tool entry within a grouped tool bubble */
export interface ToolGroupEntry {
  html: string;
  rawText: string;
  /** Human-friendly description from describeToolUse() */
  preview: string;
  /** The call's result as plain text, when its transcript entry carried it (see ChatMsg.toolResult) */
  result?: string;
  /** The result said the tool failed (see ChatMsg.toolError). */
  error?: boolean;
  /** See ChatMsg.toolCameBack. */
  cameBack?: boolean;
  /** Transcript id of the entry this call came from, when the gateway gave one. */
  entryId?: string;
  /** The call's own id: what the live run names it by (see ChatMsg.callId). */
  callId?: string;
  /** Epoch ms of the entry it came in; the group carries the time of its first call. */
  at?: number;
}

import type { ChartData } from '@/features/charts/extractCharts';
import type { QuestionPrompt } from '@/features/questions/questionModel';
import { esc } from '@/lib/formatting';

let _msgIdCounter = 0;
/** Generate a stable, unique ID for a ChatMsg (monotonic counter + timestamp). */
export function generateMsgId(): string {
  return `m-${Date.now()}-${++_msgIdCounter}`;
}

/**
 * A system row raised in the browser (a failed send, reset or history read; a
 * session reset). The bubble renders rawText, so the text lives there, as plain
 * text: an error message can carry markdown or markup that must never render
 * (an image in it would be fetched). html carries the same text escaped.
 */
export function systemNotice(text: string): ChatMsg {
  return { msgId: generateMsgId(), role: 'system', html: esc(text), rawText: text, plainText: true, timestamp: new Date() };
}

export interface ChatMsg {
  /** Stable unique ID for React keying: assigned once at creation, never changes. */
  msgId?: string;
  role: ChatMsgRole;
  html: string;
  rawText: string;
  timestamp: Date;
  streaming?: boolean;
  collapsed?: boolean;
  /**
   * A notice only this screen holds (the gateway's reason a turn ended in an error): history
   * never records it, so recovery merges put it back instead of dropping it.
   */
  keepThroughRecovery?: boolean;
  images?: MessageImage[];
  /** Local attachment metadata for upload mode summaries/debug rendering. */
  uploadAttachments?: UploadAttachmentDescriptor[];
  /** Optimistic: message is being sent, not yet confirmed */
  pending?: boolean;
  /** Show rawText as plain text, not markdown (local notices quoting an error message) */
  plainText?: boolean;
  /** Optimistic: message send failed */
  failed?: boolean;
  /** On a prompt sent from this tab: a reply was on screen when it went out, so it waits for that one. */
  midRun?: boolean;
  /** On a notice raised here: the run on screen was stopped. `you` when Stop was pressed in this tab. */
  stopped?: 'you' | 'elsewhere';
  /** Awaiting proof from history after the gateway response was lost. */
  unconfirmed?: boolean;
  /** Temporary ID for optimistic updates; also the idempotency key chat.send carried */
  tempId?: string;
  /** On a prompt from history: the key the gateway recorded it under (see recordsPrompt) */
  idempotencyKey?: string;
  /** On a prompt from history that another sender's words carry (`provenance.kind`): not the chat field's to send again. */
  fromElsewhere?: string;
  /** On a reply from history that ended its run: the run's id, which its live final carries too */
  terminalRunId?: string;
  /**
   * With `terminalRunId`: the gateway did not say this reply ended the run. It is the last of the run
   * read so far and the model stopped on it, which words before a tool call do too. Enough to tell a
   * live final's copy by, not to call the run over (see runEnding in loadHistory).
   */
  terminalInferred?: true;
  /** The gateway explicitly marked that terminal reply as an error. */
  terminalError?: true;
  /** Position of an earlier answer in a multi-part terminal entry. The last answer keeps the live final's key. */
  terminalPart?: number;
  /** A live frame reconciled to this row under a different id. Never sent to the gateway. */
  reconciledRunId?: string;
  /** Identity of an ID-less live reply replaced by this transcript row. Local only. */
  reconciledFinal?: { pinKey: string; timestamp: number };
  /**
   * On a prompt from history that is the Claude CLI session import's copy of a prompt (no send
   * key) and whose gateway row was not in the same read. It shows alone when a read starts
   * between the two rows; a merge drops it once the gateway row is in the transcript too.
   */
  importedPromptCopy?: boolean;
  /**
   * On a reply that came as a run's live final (a chat final frame): the run the frame names, when it
   * names one. Once history holds the reply that ended the run, or the current turn's recorded ending
   * reply has this row's words, this row is a second copy of it.
   */
  liveFinal?: { runId?: string; background?: boolean };
  /** Grouped tool calls: when set, this is a grouped tool bubble */
  toolGroup?: ToolGroupEntry[];
  /**
   * On a tool call row: the call's result as plain text, when the same transcript
   * entry carried it (an OpenClaw nested tool entry holds both). Shown as text,
   * never parsed as markdown or HTML; an empty string is an empty result.
   */
  toolResult?: string;
  /** On a tool call row: the result marked the call as failed (`isError`, `is_error`). */
  toolError?: boolean;
  /** On a tool call row without a result: it came back, and there was nothing to show of it. */
  toolCameBack?: boolean;
  /** On a tool call row: the call's own id, which the live run's frames carry too. */
  callId?: string;
  /** Intermediate assistant message (narration between tool calls, not the final answer) */
  intermediate?: boolean;
  /**
   * A message that arrived on its own: another agent's forwarded message, a subagent
   * completion report, a cron result, or a post the agent sent the operator with the
   * message tool. It is never narration, whatever tool rows follow it.
   */
  delivered?: boolean;
  /**
   * Where a delivered message came from. `post`: this chat's agent sent it on the way to its answer.
   * `agent`, `subagent`, `cron`: it came by itself.
   */
  delivery?: { from: 'post' | 'agent' | 'subagent' | 'cron'; sessionKey?: string; name?: string };
  /** A message between this chat's agent and another one. */
  agentMessage?: AgentMessage;
  /** Extracted chart data for inline rendering */
  charts?: ChartData[];
  /** Extracted image URLs from agent messages (markdown, MEDIA:, bare URLs) */
  extractedImages?: { url: string; alt?: string }[];
  /** Whether this is a thinking bubble (not regular assistant content) */
  isThinking?: boolean;
  /** Thinking trace text */
  thinkingText?: string;
  /** How long the model spent thinking (milliseconds) */
  thinkingDurationMs?: number;
  /** Whether this is a voice (STT-transcribed) message */
  isVoice?: boolean;
  /** System notification (subagent/cron completion): rendered as collapsible strip */
  isSystemNotification?: boolean;
  /** Short label for system notification strip (e.g. "Subagent completed: kb-fix-auth") */
  systemLabel?: string;
  /** An ended ask_user prompt that the transcript shows as your answer, or as a question nobody answered. */
  questionSummary?: QuestionPrompt;
  /**
   * On a row from history: chat.history cut the message's words short (past 8000 characters), and
   * the row shows only the start. "Show more" reads the rest (see oversizedRows).
   */
  cutShort?: boolean;
}
