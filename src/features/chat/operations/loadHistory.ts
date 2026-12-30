/**
 * loadHistory: Pure functions for loading, filtering, grouping, and tagging chat history.
 *
 * Extracted from ChatContext to keep the context a thin state-management wrapper.
 * All functions here are pure (no React hooks, setState, or refs).
 */
import { QuestionHistory, questionTool } from '@/features/questions/questionHistory';
import { generateMsgId } from '@/features/chat/types';
import type { ChatMsg, ChatMsgRole, ToolGroupEntry, UploadAttachmentDescriptor } from '@/features/chat/types';
import type { ChatMessage, ContentBlock, SubagentCompletion } from '@/types';
import {
  extractText,
  describeToolUse,
  renderMarkdown,
  isToolCallBlock,
  isToolResultBlock,
  isToolErrorBlock,
  toolBlockId,
  toolDisplayName,
  toolResultName,
  toolResultText,
} from '@/utils/helpers';
import { decodeHtmlEntities, esc } from '@/lib/formatting';
import { extractTTSMarkers } from '@/features/tts/useTTS';
import { extractChartMarkers } from '@/features/charts/extractCharts';
import { extractEditBlocks, extractWriteBlocks } from '@/features/chat/edit-blocks';
import { extractImages } from '@/features/chat/extractImages';
import { isClaudeCliImport, isImportedPromptCopy, stripCliImportedPrompt, withoutImportedPromptTwins } from './cliImportedPrompt';
import { base64Bytes, hasRecordedMedia, mediaAttachmentChips, mediaPictures, type ShownPicture } from './inboundMedia';
import { CUT_MARKER, isCutShort } from './oversizedRows';
import { receivedAgentMessage, sentAgentMessage, withSendResult } from '@/features/chat/agentMessages';
import type { MessageImage } from '@/features/chat/types';

function toArray<T>(value: T | T[] | undefined): T[] {
  if (Array.isArray(value)) return value;
  return value ? [value] : [];
}

function getFilenameFromPathish(value: string, fallback: string): string {
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  const segments = trimmed.split('/').filter(Boolean);
  return segments[segments.length - 1] || fallback;
}

function imageExtensionFromMimeType(mimeType?: string): string {
  if (!mimeType?.startsWith('image/')) return 'png';
  const subtype = mimeType.slice('image/'.length).toLowerCase();
  if (subtype === 'jpeg') return 'jpg';
  return subtype || 'png';
}

function dedupeExtractedImages(images: Array<{ url: string; alt?: string }>): Array<{ url: string; alt?: string }> {
  const seen = new Set<string>();
  return images.filter((image) => {
    if (seen.has(image.url)) return false;
    seen.add(image.url);
    return true;
  });
}

function dedupeMessageImages(images: MessageImage[]): MessageImage[] {
  const seen = new Set<string>();
  return images.filter((image) => {
    const key = image.preview || `${image.mimeType}:${image.content}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Gateway path prefix of media an agent delivered as a reply attachment (generated images). */
const GATEWAY_CHAT_MEDIA_PREFIX = '/api/chat/media/outgoing/';

/**
 * A gateway-hosted image as a displayable image. The gateway path needs the gateway token,
 * so the browser loads it through Nerve's /api/chat-media proxy.
 */
function gatewayMediaImage(source: { url?: string; openUrl?: string }, alt: string): { url: string; alt?: string } | null {
  const ref = [source.url, source.openUrl].find(
    (value): value is string => typeof value === 'string' && value.startsWith(GATEWAY_CHAT_MEDIA_PREFIX),
  );
  if (!ref) return null;
  return { url: `/api/chat-media?path=${encodeURIComponent(ref)}`, alt };
}

/**
 * An `attachment` block (a message tool post carries its files this way) as an image, when the
 * file is one. Other files (the real ones seen are HTML documents) have no inline view here.
 */
function attachmentImage(block: ContentBlock): { url: string; alt?: string } | null {
  const attachment = block.type === 'attachment' ? block.attachment : undefined;
  if (!attachment) return null;
  const mime = attachment.mimeType?.toLowerCase();
  const isImage = mime ? mime.startsWith('image/') && mime !== 'image/svg+xml' : attachment.kind === 'image';
  return isImage ? gatewayMediaImage(attachment, attachment.label || 'Agent image') : null;
}

/**
 * The images a message's content blocks point at, in block order:
 * - gateway-hosted media, from an image block or an image attachment;
 * - an image chat.history left out (`omitted`), which loads through /api/sessions/media. That
 *   needs the session and the message's time, and takes the artifact id current OpenClaw gives it.
 * Inline base64 images are read elsewhere (extractImageBlocks).
 */
function extractBlockImages(
  content: ContentBlock[],
  options: { sessionKey?: string; messageTimestampMs?: number },
): Array<{ url: string; alt?: string }> {
  const extracted: Array<{ url: string; alt?: string }> = [];
  // Omitted images are looked up in the transcript, which needs the session and timestamp;
  // gateway-hosted images carry their own path and render without either (live finals too).
  const hasTimestamp = Number.isFinite(options.messageTimestampMs);
  const timestampMs = options.messageTimestampMs as number;
  let imageIndex = 0;
  for (const block of content) {
    const attached = attachmentImage(block);
    if (attached) extracted.push(attached);
    if (block.type !== 'image') continue;
    const gatewayImage = gatewayMediaImage(block, block.alt || 'Agent image');
    if (gatewayImage) {
      extracted.push(gatewayImage);
    } else if (block.omitted && hasTimestamp && options.sessionKey) {
      const extension = imageExtensionFromMimeType(block.mimeType || block.source?.media_type);
      // Current OpenClaw names the stored image with an artifact id the server downloads it by;
      // older gateways leave the server to find it in the transcript by timestamp and index.
      const artifactParam = typeof block.artifactId === 'string' && block.artifactId
        ? `&artifactId=${encodeURIComponent(block.artifactId)}`
        : '';
      extracted.push({
        url: `/api/sessions/media?sessionKey=${encodeURIComponent(options.sessionKey)}&timestamp=${timestampMs}&imageIndex=${imageIndex}${artifactParam}`,
        alt: `message-${timestampMs}-image-${imageIndex}.${extension}`,
      });
    }
    imageIndex += 1;
  }
  return extracted;
}

/**
 * Whether a message's content blocks hold an image to show: an inline image, gateway-hosted media,
 * an image attachment, or one chat.history left out that can be looked up. A voice file named in
 * the message's media fields is not one.
 */
function hasImageBlocks(message: ChatMessage, sessionKey: string | undefined, messageTimestampMs: number | undefined): boolean {
  const content = message.content;
  return Array.isArray(content)
    && (extractImageBlocks(content).length > 0 || extractBlockImages(content, { sessionKey, messageTimestampMs }).length > 0);
}

/** The pictures a prompt's content blocks show, each with its size where that is known (see mediaPictures). */
function contentPictures(message: ChatMessage, options: { sessionKey?: string; messageTimestampMs?: number }): ShownPicture[] {
  if (!Array.isArray(message.content)) return [];
  return message.content.flatMap((block) => {
    if (extractImageBlocks([block]).length === 0 && extractBlockImages([block], options).length === 0) return [];
    const data = block.data ?? block.source?.data;
    return [{ sizeBytes: data ? base64Bytes(data) : block.bytes }];
  });
}

function extractLegacyMessageImages(
  message: ChatMessage,
  options: { sessionKey?: string; messageTimestampMs?: number },
): Array<{ url: string; alt?: string }> {
  const extracted: Array<{ url: string; alt?: string }> = [];

  for (const mediaPath of [...toArray(message.MediaPath), ...toArray(message.MediaPaths)]) {
    const trimmedPath = mediaPath.trim();
    if (!trimmedPath) continue;
    extracted.push({
      url: `/api/files?path=${encodeURIComponent(trimmedPath)}`,
      alt: getFilenameFromPathish(trimmedPath, 'image'),
    });
  }

  for (const mediaUrl of [...toArray(message.MediaUrl), ...toArray(message.MediaUrls)]) {
    const trimmedUrl = mediaUrl.trim();
    if (!trimmedUrl) continue;
    extracted.push({
      url: trimmedUrl,
      alt: getFilenameFromPathish(trimmedUrl.split('?')[0] || trimmedUrl, 'image'),
    });
  }

  if (Array.isArray(message.content)) extracted.push(...extractBlockImages(message.content, options));

  return extracted;
}

/** Convert an image content block (from gateway) into a MessageImage for rendering. */
function imageBlockToMessageImage(block: ContentBlock): MessageImage | null {
  // Format 1: { type: "image", data: "base64...", mimeType: "image/jpeg" }
  if (block.data && block.mimeType) {
    const dataUrl = `data:${block.mimeType};base64,${block.data}`;
    return { mimeType: block.mimeType, content: block.data, preview: dataUrl, name: 'image' };
  }
  // Format 2: { type: "image", source: { type: "base64", media_type: "image/png", data: "..." } }
  if (block.source?.data && block.source?.media_type) {
    const dataUrl = `data:${block.source.media_type};base64,${block.source.data}`;
    return { mimeType: block.source.media_type, content: block.source.data, preview: dataUrl, name: 'image' };
  }
  return null;
}

/** Extract MessageImage[] from content blocks, skipping gateway-hosted media handled by extractBlockImages. */
function extractImageBlocks(content: ContentBlock[]): MessageImage[] {
  return content
    .filter(b => b.type === 'image' && !gatewayMediaImage(b, ''))
    .map(imageBlockToMessageImage)
    .filter((img): img is MessageImage => img !== null);
}

// ─── Filtering ─────────────────────────────────────────────────────────────────

/** Patterns that identify system notification messages (subagent/cron completions). */
const SYSTEM_NOTIFICATION_PATTERNS = [
  /^A \w[\w\s-]* task "(.+?)" just (completed|finished|failed|timed out)/is,
  /^A background task/i,
  /^A cron job "(.+?)" just (completed|finished|failed)/is,
  /^\[Queued announce messages while agent was busy\]/i,
  /^\[System Message\].*?(?:subagent|task|cron).*?(?:completed|finished|failed)/is,
];

/** Matches timestamped gateway-injected system lines, including untrusted variants. */
const SYSTEM_EVENT_LINE = /^System(?: \(untrusted\))?: \[\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})? [^\]]*\]/;

/** Internal follow-up lines appended after async exec/cron system events. */
const SYSTEM_EVENT_FOLLOWUP_LINE = /^(?:An async command you ran earlier has completed\.|A scheduled reminder has been triggered\.|A scheduled cron event was triggered(?:, but no event content was found)?\.|Handle this reminder internally\.|Handle this internally\.|Handle the result internally\.?|Do not relay it to the user unless explicitly requested\.|Please relay the command output to the user in a helpful way\.|Please relay this reminder to the user in a helpful and friendly way\.|Current time:)/i;

/** Internal assistant control replies that should never render as chat bubbles. */
const INTERNAL_CONTROL_REPLY_RE = /^(?:NO_REPLY|HEARTBEAT_OK)(?:\s+(?:NO_REPLY|HEARTBEAT_OK))*$/i;
const INTERNAL_MESSAGE_KIND_RE = /(?:^|[._:-])(?:internal|compaction|checkpoint|memory[-_. ]?flush|memory[-_. ]?sync)(?:$|[._:-])/i;
const INTERNAL_ASSISTANT_STATUS_RE = /^(?:\[?(?:internal|system)\]?\s*)?(?:(?:session|context|history)\s+)?(?:compaction|memory[-_ ]?flush|memory\s+sync|memory\s+checkpoint|checkpoint)(?:\s+(?:started|complete|completed|finished|failed|succeeded|skipped|saved|written|updated))?(?:[.:]\s*)?$/i;
const INTERNAL_RUNTIME_CONTEXT_RE = /<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>[\s\S]*<<<END_OPENCLAW_INTERNAL_CONTEXT>>>/;

function readStringField(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === 'string' ? field : undefined;
}

function hasInternalMessageMetadata(message: ChatMessage): boolean {
  const messageRecord = message as unknown as Record<string, unknown>;
  const openclaw = (!Array.isArray(messageRecord.__openclaw)
    && typeof messageRecord.__openclaw === 'object')
    ? messageRecord.__openclaw
    : undefined;
  const candidates = [
    readStringField(openclaw, 'kind'),
    readStringField(message, 'kind'),
    readStringField(message, 'type'),
    readStringField(message, 'source'),
    readStringField(message, 'event'),
    readStringField(message, 'category'),
    readStringField(message, 'subtype'),
  ].filter((value): value is string => Boolean(value));

  return candidates.some((value) => INTERNAL_MESSAGE_KIND_RE.test(value));
}

function isSilentControlReply(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (INTERNAL_CONTROL_REPLY_RE.test(trimmed)) return true;
  try {
    const envelope: unknown = JSON.parse(trimmed);
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return false;
    const action = (envelope as Record<string, unknown>).action;
    return typeof action === 'string' && /^(?:NO_REPLY|HEARTBEAT_OK)$/i.test(action);
  } catch {
    return false;
  }
}

function stripInternalRuntimeContext(text: string): string {
  return text.replace(INTERNAL_RUNTIME_CONTEXT_RE, '').trim();
}

function isInternalAssistantStatus(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (isSilentControlReply(trimmed)) return true;
  if (INTERNAL_RUNTIME_CONTEXT_RE.test(trimmed)) {
    return !stripInternalRuntimeContext(trimmed);
  }
  return INTERNAL_ASSISTANT_STATUS_RE.test(trimmed);
}

function isInternalWakeBundle(text: string): boolean {
  let sawSystemEvent = false;

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (SYSTEM_EVENT_LINE.test(line)) {
      sawSystemEvent = true;
      continue;
    }
    if (SYSTEM_EVENT_FOLLOWUP_LINE.test(line)) continue;
    return false;
  }

  return sawSystemEvent;
}

/** Check if text matches a system notification and extract label. */
export function detectSystemNotification(text: string): { match: boolean; label: string } {
  // Extract task/job name from quotes if present
  const taskMatch = text.match(/(?:task|job)\s+"([^"]+)"/i);
  const label = taskMatch?.[1] || 'System notification';

  // Detect status
  const statusMatch = text.match(/just\s+(completed|finished|failed|timed out)/i);
  const status = statusMatch?.[1]?.toLowerCase();

  for (const pattern of SYSTEM_NOTIFICATION_PATTERNS) {
    if (pattern.test(text)) {
      return { match: true, label: status ? `${label}: ${status}` : label };
    }
  }

  // Also catch "Findings:" + "Summarize this naturally" blocks
  if (/\bFindings:\b/.test(text) && /\bSummarize this naturally\b/i.test(text)) {
    return {
      match: true,
      label: label !== 'System notification'
        ? (status ? `${label}: ${status}` : label)
        : 'Agent relay',
    };
  }

  return { match: false, label: '' };
}

/**
 * Whether a content block can show anything: text, an image (or an attachment that is a
 * displayable image), a tool call or result (a tool row), a subagent completion (a
 * notification strip) or a thinking trace that is not empty. A block of any other type (a
 * hidden reasoning trace, a part no renderer knows, a document attachment) shows nothing,
 * so a message of only those is not a message.
 */
function isShownBlock(block: ContentBlock): boolean {
  if (block.type === 'text') return Boolean(block.text?.trim());
  if (block.type === 'thinking') return Boolean(((block as { thinking?: string }).thinking || block.text || '').trim());
  return block.type === 'image'
    || attachmentImage(block) !== null
    || block.type === 'subagent_completion'
    || isToolCallBlock(block)
    || isToolResultBlock(block);
}

function hasVisibleContent(message: ChatMessage, trimmedText: string): boolean {
  if (trimmedText) return true;
  if (Array.isArray(message.content) && message.content.some(isShownBlock)) return true;
  // A prompt of files or images alone: its words are empty and they are the message
  if (hasRecordedMedia(message)) return true;
  return Boolean(
    message.MediaPath
    || message.MediaPaths?.length
    || message.MediaUrl
    || message.MediaUrls?.length,
  );
}

/** The result of an edit or a write that went well: the diff already shows it. */
function saysOnlyThatItWorked(result: string): boolean {
  return /^Successfully replaced text in .+\.$/.test(result) || /^Successfully wrote \d+ bytes to .+\.$/.test(result);
}

/** Determine whether a history message should be shown in the chat UI. */
export function filterMessage(m: ChatMessage): boolean {
  const text = extractText(m);
  const trimmedText = text.trim();

  if (hasInternalMessageMetadata(m)) {
    return false;
  }

  if (
    (m.role === 'assistant' || m.role === 'user' || m.role === 'tool' || m.role === 'toolResult' || m.role === 'custom')
    && !hasVisibleContent(m, trimmedText)
  ) {
    return false;
  }

  if ((m.role === 'assistant' || m.role === 'system') && isInternalAssistantStatus(trimmedText)) {
    return false;
  }

  if (m.role === 'user' && isInternalWakeBundle(trimmedText)) {
    return false;
  }

  // System notifications are now rendered as collapsible strips, not hidden.
  // They pass through the filter and get tagged during message processing.

  // Hide redundant tool results for Edit/Write operations
  // (diff view already shows the changes: only hide exact success patterns)
  if ((m.role === 'tool' || m.role === 'toolResult') && saysOnlyThatItWorked(trimmedText)) return false;

  return true;
}

/** The tool a heartbeat turn calls to answer the poll. */
const HEARTBEAT_TOOL = 'heartbeat_respond';

function isHeartbeatToolCall(block: ContentBlock): boolean {
  return isToolCallBlock(block) && toolDisplayName(block.name ?? '') === HEARTBEAT_TOOL;
}

/** The results of a heartbeat's own call: whole entries, and blocks inside others. */
type HeartbeatResults = ReadonlySet<ChatMessage | ContentBlock>;

function isUnnamedResultBlock(block: ContentBlock): boolean {
  return isToolResultBlock(block) && !toolResultName(block) && !toolBlockId(block);
}

function isUnnamedResultMessage(message: ChatMessage): boolean {
  return (message.role === 'tool' || message.role === 'toolResult')
    && !message.toolName
    && !message.toolCallId;
}

/**
 * Every heartbeat result in history, by the tool's name or by its call. An id can stand for several calls,
 * one after the other, so a result belongs to the last call before it that had its id.
 */
function heartbeatResults(messages: ChatMessage[]): HeartbeatResults {
  const results = new Set<ChatMessage | ContentBlock>();
  // Whether the last call of an id was a heartbeat's
  const calls = new Map<string, boolean>();
  for (const message of messages) {
    if (message.role === 'tool' || message.role === 'toolResult') {
      if (message.toolName ? message.toolName === HEARTBEAT_TOOL : message.toolCallId !== undefined && calls.get(message.toolCallId)) results.add(message);
    }
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      const id = toolBlockId(block);
      if (isToolCallBlock(block)) {
        if (id) calls.set(id, isHeartbeatToolCall(block));
      } else if (isToolResultBlock(block)) {
        const name = toolResultName(block);
        if (name ? name === HEARTBEAT_TOOL : id !== undefined && calls.get(id)) results.add(block);
      }
    }
  }
  return results;
}

/**
 * Remove a heartbeat's tool call and result from history. The containing
 * message stays so its turn boundary and run id still split the transcript;
 * an empty message is dropped later by filterMessage.
 */
export function stripHeartbeatToolCalls(messages: ChatMessage[], onHeartbeat?: (at: number | null) => void): ChatMessage[] {
  const results = heartbeatResults(messages);
  // An older gateway can omit both the call id and the result's tool name/id.
  // The only link is then recorded order: the result belongs to the call just
  // before it, in the same message or the one that follows.
  let previousLastCallWasHeartbeat = false;

  return messages.map((message) => {
    if (results.has(message)) {
      onHeartbeat?.(messageTimeMs(message));
      previousLastCallWasHeartbeat = false;
      return { ...message, content: [], text: '' };
    }
    if (
      previousLastCallWasHeartbeat
      && isUnnamedResultMessage(message)
    ) {
      previousLastCallWasHeartbeat = false;
      return { ...message, content: [], text: '' };
    }
    if (!Array.isArray(message.content)) {
      previousLastCallWasHeartbeat = false;
      return message;
    }

    const content: ContentBlock[] = [];
    let lastCall: 'heartbeat' | 'other' | null = null;
    let changed = false;

    for (const block of message.content) {
      if (isHeartbeatToolCall(block)) {
        onHeartbeat?.(messageTimeMs(message));
        lastCall = 'heartbeat';
        changed = true;
        continue;
      }
      if (isToolCallBlock(block)) {
        content.push(block);
        lastCall = 'other';
        continue;
      }
      if (results.has(block)) {
        onHeartbeat?.(messageTimeMs(message));
        lastCall = null;
        changed = true;
        continue;
      }
      if (isToolResultBlock(block)) {
        const adjacentHeartbeat = lastCall === 'heartbeat'
          || (lastCall == null && previousLastCallWasHeartbeat);
        if (isUnnamedResultBlock(block) && adjacentHeartbeat) {
          lastCall = null;
          changed = true;
          continue;
        }
        content.push(block);
        lastCall = null;
        continue;
      }
      content.push(block);
    }

    const next = changed ? { ...message, content } : message;
    previousLastCallWasHeartbeat = lastCall === 'heartbeat';
    return next;
  });
}

function messageTimeMs(message: ChatMessage): number | null {
  for (const raw of [message.timestamp, message.createdAt, message.ts]) {
    if (raw == null) continue;
    const normalized = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
    const time = new Date(normalized).getTime();
    if (Number.isFinite(time)) return time;
  }
  return null;
}

/** Newest heartbeat call or result time in history, or null when there is none. */
export function latestHeartbeatAt(messages: ChatMessage[]): number | null {
  const results = heartbeatResults(messages);
  let latest: number | null = null;
  for (const message of messages) {
    const isHeartbeat = (Array.isArray(message.content)
      && message.content.some((block) => isHeartbeatToolCall(block) || results.has(block)))
      || results.has(message);
    if (!isHeartbeat) continue;
    const at = messageTimeMs(message);
    if (at != null && (latest == null || at > latest)) latest = at;
  }
  return latest;
}

// ─── Splitting ─────────────────────────────────────────────────────────────────

/**
 * Split an assistant message into interleaved text + tool ChatMsg objects.
 *
 * text → tool_use → text → tool_use → text becomes:
 *   [assistant, tool, assistant, tool, assistant]
 *
 * Non-assistant messages (or assistant messages without tool_use blocks) are
 * returned as a single-element array.
 */
// ─── System event splitting ────────────────────────────────────────────────────

/** Strip the TTS system prompt hint appended to voice messages by sendMessage. */
const TTS_SYSTEM_HINT_RE = /\s*\[system: User sent a voice message\.[\s\S]*$/;

/**
 * Strip the "Conversation info (untrusted metadata)" envelope that the OpenClaw
 * gateway (≥2026.2.17) prepends to webchat user messages. The decoration includes
 * emoji, a JSON block with message_id/sender, and a timestamp prefix.
 * Pattern:  Conversation info (untrusted metadata):\n...\njson{...}\n[timestamp] <actual message>
 */
const WEBCHAT_ENVELOPE_RE = /Conversation info \(untrusted metadata\):[\s\S]*?"sender":\s*"[^"]*"\s*\}\s*\n?(?:```\s*\n?)?(?:\n?\[[\w, ]+ \d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})? [^\]]*\]\s*)?/g;

/** Strip ANSI escape sequences (e.g. \x1b[33m) from terminal output. */
// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\x1b\[\d*(?:;\d+)*m/g, '');

const UPLOAD_MANIFEST_RE = /\s*<nerve-upload-manifest>([\s\S]*?)<\/nerve-upload-manifest>\s*$/;

function extractUploadAttachments(rawText: string): {
  cleanedText: string;
  uploadAttachments?: UploadAttachmentDescriptor[];
} {
  const match = rawText.match(UPLOAD_MANIFEST_RE);
  if (!match) return { cleanedText: rawText };

  const cleanedText = rawText.replace(UPLOAD_MANIFEST_RE, '').trimEnd();

  try {
    const parsed = JSON.parse(match[1]) as { attachments?: UploadAttachmentDescriptor[] };
    if (!Array.isArray(parsed.attachments) || parsed.attachments.length === 0) {
      return { cleanedText };
    }
    return {
      cleanedText,
      uploadAttachments: parsed.attachments,
    };
  } catch {
    return { cleanedText: rawText };
  }
}

/**
 * Split system event lines out of a user message text.
 * Consecutive non-system lines are joined back into a single user segment.
 */
function splitSystemEvents(text: string): Array<{ role: 'event' | 'user'; text: string }> {
  const segments: Array<{ role: 'event' | 'user'; text: string }> = [];
  let userBuffer: string[] = [];
  let sawSystemEvent = false;

  const flushUser = () => {
    const joined = userBuffer.join('\n').trim();
    if (joined) segments.push({ role: 'user', text: joined });
    userBuffer = [];
  };

  for (const line of text.split('\n')) {
    if (SYSTEM_EVENT_LINE.test(line)) {
      flushUser();
      segments.push({ role: 'event', text: stripAnsi(line) });
      sawSystemEvent = true;
    } else {
      const trimmed = line.trim();
      if (sawSystemEvent) {
        if (!trimmed || SYSTEM_EVENT_FOLLOWUP_LINE.test(trimmed)) {
          continue;
        }
        sawSystemEvent = false;
      }
      userBuffer.push(line);
    }
  }
  flushUser();
  return segments;
}

// ─── Tool blocks ───────────────────────────────────────────────────────────────

/** A message to another agent shows its words the way a reply does: charts and images as what they draw. */
function sentMessageParts(name: string, args: Record<string, unknown>): Partial<ChatMsg> {
  const agentMessage = sentAgentMessage(name, args);
  if (!agentMessage?.text) return {};
  const { cleaned: ttsStripped } = extractTTSMarkers(agentMessage.text);
  const { cleaned: chartCleaned, charts } = extractChartMarkers(ttsStripped);
  const { cleaned, images: extractedImages } = extractImages(chartCleaned);
  return {
    agentMessage: { ...agentMessage, text: cleaned },
    ...(charts.length > 0 ? { charts } : {}),
    ...(extractedImages.length > 0 ? { extractedImages } : {}),
  };
}

/** A call as a row's text: its name and its arguments, which the diffs and file views are read from. */
export function toolCallText(name: string, args: Record<string, unknown>): string {
  return `**tool:** \`${name}\`\n\`\`\`json\n${JSON.stringify(args, null, 2)}\n\`\`\``;
}

/** A tool call block as a tool row: what the call does, with its arguments kept for diffs and file views. */
function toolCallRow(block: ContentBlock, timestamp: Date): ChatMsg {
  const rawArgs = block.input || block.arguments || {};
  const args: Record<string, unknown> = typeof rawArgs === 'string'
    ? (() => { try { return JSON.parse(rawArgs); } catch { return { value: rawArgs }; } })()
    : rawArgs;
  const name = toolDisplayName(block.name || 'unknown');
  const desc = describeToolUse(name, args) || name;
  const callId = toolBlockId(block);
  return {
    ...sentMessageParts(name, args),
    role: 'tool',
    html: renderMarkdown(desc),
    rawText: toolCallText(name, args),
    timestamp,
    streaming: false,
    ...(callId ? { callId } : {}),
    ...(block.cameBack ? { toolCameBack: true } : {}),
  };
}

/** The row line for a result that has no call beside it: the tool, when known, and the start of the result. */
function resultRowDescription(block: ContentBlock, text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const preview = flat.length > 80 ? flat.slice(0, 80) + '\u2026' : flat;
  const toolName = toolResultName(block);
  const label = toolName ? `${toolName} result` : 'tool result';
  return preview ? `${label}: ${preview}` : label;
}

/**
 * Add a tool call or tool result block to one entry's rows. A result goes on
 * the call it answers: the call its toolCallId names, or else the call just
 * before it.
 *
 * A result with no call in the entry is a row of its own. Inside another entry
 * (a nested tool entry, a user turn, an assistant message) it carries the result
 * as toolResult, so it stays in the transcript and opens to its text like a
 * call's result. An entry that is itself a tool result (role toolResult or tool)
 * gives a raw result row with no toolResult, which groupToolMessages hides
 * unless it holds edits or writes, as it hides top-level toolResult entries.
 */
function appendToolBlock(
  rows: ChatMsg[],
  calls: Map<string, ChatMsg>,
  block: ContentBlock,
  timestamp: Date,
  options: { keepUnansweredResults: boolean; questions: QuestionHistory; source: ChatMessage },
): void {
  if (isToolCallBlock(block)) {
    const row = toolCallRow(options.questions.call(block, options.source, timestamp.getTime()), timestamp);
    const id = toolBlockId(block);
    if (id) {
      calls.set(id, row);
      if (questionTool(block.name)) options.questions.attachCallRow(id, row);
    }
    rows.push(row);
    return;
  }

  const summaries = options.questions.result(block, options.source, timestamp.getTime());
  if (summaries) {
    rows.push(...summaries);
    return;
  }
  const text = toolResultText(block);
  const failed = isToolErrorBlock(block);
  const previous = rows[rows.length - 1];
  const callId = toolBlockId(block);
  const named = callId ? calls.get(callId) : undefined;
  // Only a call row: a text run of a tool-role entry is a tool row too
  const previousCall = previous?.role === 'tool' && previous.rawText.startsWith('**tool:**') ? previous : undefined;
  const call = named ?? previousCall;
  if (call && call.toolResult === undefined) {
    call.toolResult = text;
    if (failed) call.toolError = true;
    if (call.agentMessage) call.agentMessage = withSendResult(call.agentMessage, text, failed);
    return;
  }
  if (options.keepUnansweredResults) {
    rows.push({
      role: 'toolResult',
      html: esc(resultRowDescription(block, text)),
      rawText: text,
      timestamp,
      streaming: false,
      toolResult: text,
      ...(failed ? { toolError: true } : {}),
    });
    return;
  }
  rows.push({ role: 'toolResult', html: renderMarkdown(text), rawText: text, timestamp, streaming: false });
}

/**
 * A finished subagent as the notification strip a finished subagent gets from its
 * announcement text: its label says what finished, and it opens to the run and session.
 */
function subagentCompletionRow(completion: SubagentCompletion | undefined, timestamp: Date): ChatMsg {
  const label = `Subagent completed: ${completion?.label?.trim() || 'subagent'}`;
  const details = [
    completion?.sessionKey ? `Session: ${completion.sessionKey}` : '',
    completion?.runId ? `Run: ${completion.runId}` : '',
  ].filter(Boolean);
  return {
    role: 'system',
    html: esc(label),
    rawText: [label, ...details].join('\n'),
    timestamp,
    streaming: false,
    isSystemNotification: true,
    systemLabel: label,
  };
}

export function splitToolCallMessage(m: ChatMessage, options: { sessionKey?: string; questions?: QuestionHistory } = {}): ChatMsg[] {
  const ts = m.timestamp || m.createdAt || m.ts || null;
  const parsedTimestamp = ts ? new Date(ts as string | number) : null;
  const hasPersistedTimestamp = Boolean(parsedTimestamp && Number.isFinite(parsedTimestamp.getTime()));
  const timestamp = hasPersistedTimestamp ? parsedTimestamp as Date : new Date();

  const questions = options.questions ?? new QuestionHistory(options.sessionKey);
  if (m.role === 'toolResult' || m.role === 'tool') {
    const summaries = questions.result({ ...m, type: 'toolResult' }, m, timestamp.getTime());
    if (summaries) return summaries;
  }

  // The entry that reports subagents done (`subagent_completion` blocks, the runs in
  // `subagentCompletions`) holds no text: each run is a notification strip, and
  // whatever else the entry holds is read as an entry of its own.
  if (m.role === 'assistant' && Array.isArray(m.content) && m.content.some((b) => b.type === 'subagent_completion')) {
    const completions = m.subagentCompletions?.length ? m.subagentCompletions : [undefined];
    const rest = m.content.filter((b) => b.type !== 'subagent_completion');
    return [
      ...completions.map((completion) => subagentCompletionRow(completion, timestamp)),
      ...(rest.some(isShownBlock) ? splitToolCallMessage({ ...m, content: rest }, options) : []),
    ];
  }

  // Interleave assistant messages with array content containing tool calls, results or thinking
  if (m.role === 'assistant' && Array.isArray(m.content)) {
    const hasTools = (m.content as ContentBlock[]).some(
      b => isToolCallBlock(b) || isToolResultBlock(b),
    );
    const hasThinking = (m.content as ContentBlock[]).some(
      b => b.type === 'thinking',
    );

    if (hasTools || hasThinking) {
      const result: ChatMsg[] = [];
      const calls = new Map<string, ChatMsg>();
      let textBuffer = '';
      const contentImages = extractImageBlocks(m.content as ContentBlock[]);

      const flushText = () => {
        if (!textBuffer.trim()) { textBuffer = ''; return; }
        const displayText = stripInternalRuntimeContext(textBuffer.trim());
        if (!displayText) { textBuffer = ''; return; }
        const { cleaned: ttsStripped } = extractTTSMarkers(displayText);
        const { cleaned: chartCleaned, charts } = extractChartMarkers(ttsStripped);
        const { cleaned, images: extractedImages } = extractImages(chartCleaned);
        if (cleaned.trim() || extractedImages.length > 0 || charts.length > 0) {
          result.push({
            role: 'assistant',
            html: renderMarkdown(cleaned),
            rawText: cleaned,
            timestamp,
            streaming: false,
            ...(charts.length > 0 ? { charts } : {}),
            ...(extractedImages.length > 0 ? { extractedImages } : {}),
          });
        }
        textBuffer = '';
      };

      for (const block of m.content as ContentBlock[]) {
        if (block.type === 'thinking') {
          flushText();
          const thinkingContent = (block as unknown as { thinking?: string }).thinking || block.text || '';
          if (thinkingContent.trim()) {
            result.push({
              role: 'assistant',
              html: renderMarkdown(thinkingContent),
              rawText: thinkingContent,
              timestamp,
              isThinking: true,
            });
          }
        } else if (block.type === 'text' && block.text) {
          textBuffer += (textBuffer ? '\n' : '') + block.text;
        } else if (isToolCallBlock(block) || isToolResultBlock(block)) {
          flushText();
          appendToolBlock(result, calls, block, timestamp, { keepUnansweredResults: true, questions, source: m });
        }
      }
      flushText();

      // Attach any image content blocks to the result: inline data as images; gateway-hosted media
      // (generated images) and images chat.history left out as extracted images, which load through
      // the media proxy and the session media route.
      const gatewayImages = extractBlockImages(m.content as ContentBlock[], {
        sessionKey: options.sessionKey,
        messageTimestampMs: hasPersistedTimestamp ? timestamp.getTime() : undefined,
      });
      if (contentImages.length > 0 || gatewayImages.length > 0) {
        // Find last assistant message to attach images to, or create one. A thinking row shows no
        // images, so one on it would never be seen.
        const lastAssistant = [...result].reverse().find(r => !r.isThinking && (r.role === 'assistant' || r.role === m.role as ChatMsgRole));
        if (lastAssistant) {
          if (contentImages.length > 0) {
            lastAssistant.images = dedupeMessageImages([...(lastAssistant.images || []), ...contentImages]);
          }
          if (gatewayImages.length > 0) {
            lastAssistant.extractedImages = dedupeExtractedImages([...(lastAssistant.extractedImages || []), ...gatewayImages]);
          }
        } else {
          result.push({
            role: m.role as ChatMsgRole,
            html: '',
            rawText: '',
            timestamp,
            ...(contentImages.length > 0 ? { images: dedupeMessageImages(contentImages) } : {}),
            ...(gatewayImages.length > 0 ? { extractedImages: dedupeExtractedImages(gatewayImages) } : {}),
          });
        }
      }

      return result;
    }
  }

  // Tool blocks in any other entry are tool rows as well: an OpenClaw nested tool
  // entry (role `custom`) holds a call and its result, and an Anthropic-style user
  // turn can carry results. The blocks are read in recorded order, as the assistant
  // path reads them: each run of other blocks between tool blocks is read as a
  // normal message of the entry's own role, and runs stay separate rows.
  if (m.role !== 'assistant' && Array.isArray(m.content)) {
    const blocks = m.content as ContentBlock[];
    const isToolBlock = (b: ContentBlock) => isToolCallBlock(b) || isToolResultBlock(b);
    if (blocks.some(isToolBlock)) {
      const rows: ChatMsg[] = [];
      const calls = new Map<string, ChatMsg>();
      const keepUnansweredResults = m.role !== 'toolResult' && m.role !== 'tool';
      let run: ContentBlock[] = [];
      const flushRun = () => {
        const shown = run.some((b) => (b.type === 'text' && Boolean(b.text?.trim())) || b.type === 'image' || attachmentImage(b) !== null);
        if (shown) rows.push(...splitToolCallMessage({ ...m, content: run }, options));
        run = [];
      };
      for (const block of blocks) {
        if (!isToolBlock(block)) {
          run.push(block);
          continue;
        }
        flushRun();
        appendToolBlock(rows, calls, block, timestamp, { keepUnansweredResults, questions, source: m });
      }
      flushRun();
      return rows;
    }
  }

  // Normal message (no tool blocks)
  let rawText = extractText(m);
  if (m.role === 'assistant') {
    rawText = stripInternalRuntimeContext(rawText);
  }

  // A prompt the Claude CLI session import wrote: what the CLI backend added is not what was typed
  if (m.role === 'user' && isClaudeCliImport(m)) {
    rawText = stripCliImportedPrompt(rawText);
  }

  // Strip gateway decorations from user messages
  let isVoice = false;
  if (m.role === 'user') {
    rawText = rawText.replace(TTS_SYSTEM_HINT_RE, '');
    rawText = rawText.replace(WEBCHAT_ENVELOPE_RE, '');
    // Detect voice messages before stripping the marker
    isVoice = /\[voice\]\s/.test(rawText);
    // Strip the [voice] prefix tag (internal marker for TTS hint injection)
    rawText = rawText.replace(/^\[voice\]\s*/, '');
    // After all decorations are removed, a voice-only message with no
    // transcription text becomes empty: drop it to avoid a ghost bubble
    // (a prompt of files alone has its chips to show, and one of images alone has its images).
    if (!rawText.trim() && !hasRecordedMedia(m) && !hasImageBlocks(m, options.sessionKey, hasPersistedTimestamp ? timestamp.getTime() : undefined)) return [];
  }

  const { cleanedText: uploadManifestStripped, uploadAttachments: manifestAttachments } = m.role === 'user'
    ? extractUploadAttachments(rawText)
    : { cleanedText: rawText, uploadAttachments: undefined };
  // Files that came as `chat.send` attachments are listed by the gateway beside the text, not in it.
  // An image is taken from that list only when no content block shows it.
  const recordedPictures = mediaPictures(m, contentPictures(m, {
    sessionKey: options.sessionKey,
    messageTimestampMs: hasPersistedTimestamp ? timestamp.getTime() : undefined,
  }));
  const attachmentChips = [...(manifestAttachments ?? []), ...mediaAttachmentChips(m), ...recordedPictures];
  const uploadAttachments = attachmentChips.length > 0 ? attachmentChips : undefined;

  rawText = uploadManifestStripped;

  // Split system events out of user messages into separate event bubbles
  if (m.role === 'user' && SYSTEM_EVENT_LINE.test(rawText)) {
    const segments = splitSystemEvents(rawText);
    if (segments.some(s => s.role === 'event')) {
      return segments.map(seg => {
        const { cleaned: ttsStripped } = extractTTSMarkers(seg.text);
        const { cleaned: chartCleaned, charts } = extractChartMarkers(ttsStripped);
        return {
          role: seg.role as ChatMsgRole,
          html: renderMarkdown(chartCleaned),
          rawText: chartCleaned,
          timestamp,
          streaming: false,
          ...(charts.length > 0 ? { charts } : {}),
          ...(isVoice && seg.role === 'user' ? { isVoice: true } : {}),
          ...(uploadAttachments && seg.role === 'user' ? { uploadAttachments } : {}),
          ...(seg.role === 'user' && isImportedPromptCopy(m) ? { importedPromptCopy: true } : {}),
        };
      });
    }
  }

  const { cleaned: ttsStripped } = extractTTSMarkers(rawText);
  const { cleaned: chartCleaned, charts } = extractChartMarkers(ttsStripped);
  const isAssistant = m.role === 'assistant';
  const { cleaned: text, images: extractedImages } = isAssistant
    ? extractImages(chartCleaned)
    : { cleaned: chartCleaned, images: [] };
  const legacyExtractedImages = extractLegacyMessageImages(m, {
    sessionKey: options.sessionKey,
    messageTimestampMs: hasPersistedTimestamp ? timestamp.getTime() : undefined,
  });
  const combinedExtractedImages = dedupeExtractedImages([...extractedImages, ...legacyExtractedImages]);

  // Extract image content blocks (base64 images from gateway)
  const contentImages = Array.isArray(m.content) ? extractImageBlocks(m.content as ContentBlock[]) : [];

  // An assistant entry with nothing to show (blocks no renderer knows, blank text) is no row,
  // the way a voice prompt with no words is none: an empty reply is not worth a header.
  if (isAssistant && !text.trim() && combinedExtractedImages.length === 0 && contentImages.length === 0 && charts.length === 0) {
    return [];
  }

  // Tag system notifications (subagent/cron completions) for collapsible strip rendering
  const sysNotif = m.role === 'user' ? detectSystemNotification(rawText) : { match: false, label: '' };

  return [{
    role: m.role as ChatMsgRole,
    html: renderMarkdown(text),
    rawText: text,
    timestamp,
    streaming: false,
    ...(charts.length > 0 ? { charts } : {}),
    ...(combinedExtractedImages.length > 0 ? { extractedImages: combinedExtractedImages } : {}),
    ...(contentImages.length > 0 ? { images: contentImages } : {}),
    ...(uploadAttachments ? { uploadAttachments } : {}),
    ...(isVoice ? { isVoice: true } : {}),
    // A copy that reached here had no gateway row in this read (see withoutImportedPromptTwins)
    ...(isImportedPromptCopy(m) ? { importedPromptCopy: true } : {}),
    ...(sysNotif.match ? { isSystemNotification: true, systemLabel: sysNotif.label } : {}),
  }];
}

// ─── Grouping ──────────────────────────────────────────────────────────────────

const hasShownImages = (row: ChatMsg) => Boolean(row.images?.length || row.extractedImages?.length);

/** Collapse consecutive tool messages into grouped bubbles. */
export function groupToolMessages(msgs: ChatMsg[]): ChatMsg[] {
  const grouped: ChatMsg[] = [];
  let toolBuffer: ChatMsg[] = [];
  // Images rescued from dropped tool results: attach to next assistant message
  let pendingImages: MessageImage[] = [];
  let pendingExtracted: Array<{ url: string; alt?: string }> = [];

  const flushTools = () => {
    if (toolBuffer.length === 0) return;

    // Filter out raw tool result messages that don't contain edit/write content.
    // Tool_use entries have rawText starting with "**tool:**"; a result that arrived inside
    // another entry carries toolResult (see appendToolBlock). Both stay. Everything else is a
    // raw result, kept only if it contains edit blocks (diffs) or write blocks (file views).
    const filtered: ChatMsg[] = [];
    for (const t of toolBuffer) {
      const isToolUse = t.rawText.startsWith('**tool:**');
      if (isToolUse || t.toolResult !== undefined) {
        filtered.push(t);
      } else {
        // Raw result: only keep if it has edit/write content worth displaying
        const hasEdits = extractEditBlocks(t.rawText).length > 0;
        const hasWrites = extractWriteBlocks(t.rawText).length > 0;
        if (hasEdits || hasWrites) {
          filtered.push(t);
        } else if (hasShownImages(t)) {
          // Rescue images from tool results that would otherwise be dropped (inline ones, and
          // gateway-hosted ones, which are extracted images). These get attached to the next
          // assistant message for display.
          if (t.images?.length) pendingImages.push(...t.images);
          if (t.extractedImages?.length) pendingExtracted.push(...t.extractedImages);
        }
      }
    }

    if (filtered.length === 1) {
      grouped.push(filtered[0]);
    } else if (filtered.length > 1) {
      const entries: ToolGroupEntry[] = filtered.map(t => {
        const plainPreview = decodeHtmlEntities(t.html.replace(/<[^>]*>/g, '').trim());
        return {
          html: t.html,
          rawText: t.rawText,
          preview: plainPreview || t.rawText.slice(0, 80),
          ...(t.toolResult !== undefined ? { result: t.toolResult } : {}),
          ...(t.toolError ? { error: true } : {}),
          ...(t.msgId ? { entryId: t.msgId } : {}),
          ...(t.callId ? { callId: t.callId } : {}),
          ...(t.toolCameBack ? { cameBack: true } : {}),
          at: t.timestamp.getTime(),
        };
      });
      grouped.push({
        role: 'tool',
        html: `Used ${entries.length} tools`,
        rawText: entries.map(e => e.preview).join('\n'),
        timestamp: toolBuffer[0].timestamp,
        toolGroup: entries,
        // The group is its first call grown longer: keeping that call's id means a group the
        // operator opened stays open as calls are added (and a single call opened becomes an open group).
        ...(filtered[0].msgId ? { msgId: filtered[0].msgId } : {}),
      });
    }
    toolBuffer = [];
  };

  for (const msg of msgs) {
    // A message to another agent is a plate of its own, not one of the tools around it
    if ((msg.role === 'tool' || msg.role === 'toolResult') && !msg.agentMessage) {
      toolBuffer.push(msg);
    } else {
      flushTools();
      // Attach any rescued images from preceding tool results to the next reply: a thinking row
      // shows no images, so one on it would never be seen
      if ((pendingImages.length > 0 || pendingExtracted.length > 0) && msg.role === 'assistant' && !msg.isThinking) {
        grouped.push({
          ...msg,
          ...(pendingImages.length > 0 ? { images: dedupeMessageImages([...(msg.images || []), ...pendingImages]) } : {}),
          ...(pendingExtracted.length > 0 ? { extractedImages: dedupeExtractedImages([...(msg.extractedImages || []), ...pendingExtracted]) } : {}),
        });
        pendingImages = [];
        pendingExtracted = [];
      } else {
        grouped.push(msg);
      }
    }
  }
  flushTools();

  // If images remain after the last flush (no following assistant message),
  // create a standalone message for them
  if (pendingImages.length > 0 || pendingExtracted.length > 0) {
    const lastTs = grouped.length > 0 ? grouped[grouped.length - 1].timestamp : new Date();
    grouped.push({
      role: 'assistant',
      html: '',
      rawText: '',
      timestamp: lastTs,
      ...(pendingImages.length > 0 ? { images: dedupeMessageImages(pendingImages) } : {}),
      ...(pendingExtracted.length > 0 ? { extractedImages: dedupeExtractedImages(pendingExtracted) } : {}),
    });
    pendingImages = [];
    pendingExtracted = [];
  }

  return grouped;
}

// ─── Intermediate tagging ──────────────────────────────────────────────────────

/**
 * A row that is a delivery in its own right, not narration between tool calls: the
 * reply that ended its run, a message that arrived on its own (a forwarded message, a
 * completion report, a cron result), or a row with a chart or an image (the narration
 * view shows text only, so the chart or image would vanish).
 */
function standsOnItsOwn(msg: ChatMsg): boolean {
  return Boolean(
    msg.terminalRunId
    || msg.delivered
    || msg.charts?.length
    || msg.images?.length
    || msg.extractedImages?.length,
  );
}

/**
 * Mark assistant messages that are "intermediate": narration between tool calls,
 * not the final answer.
 *
 * An assistant message is intermediate if it is followed by tool messages before
 * the next user message or the reply that ended its run (or end of input).
 * processChatMessages calls this once per turn, so turns whose prompt is hidden are
 * kept apart as well.
 */
export function tagIntermediateMessages(msgs: ChatMsg[]): ChatMsg[] {
  // Work on a shallow copy so we don't mutate the input
  const tagged = msgs.map(m => ({ ...m }));

  for (let i = 0; i < tagged.length; i++) {
    if (tagged[i].role !== 'assistant' || tagged[i].isThinking || standsOnItsOwn(tagged[i])) continue;
    let hasToolAfter = false;
    for (let j = i + 1; j < tagged.length; j++) {
      if (tagged[j].role === 'user' || tagged[j].terminalRunId) break;
      if (tagged[j].role === 'tool' || tagged[j].role === 'toolResult' || tagged[j].toolGroup) {
        hasToolAfter = true;
        break;
      }
    }
    if (hasToolAfter) {
      tagged[i].intermediate = true;
    }
  }

  return tagged;
}

// ─── Full pipeline ─────────────────────────────────────────────────────────────

/** The idempotency key prefix of a Claude CLI run's final reply: `cli-assistant:<runId>`. */
const CLI_REPLY_KEY_PREFIX = 'cli-assistant:';
/** The idempotency key suffix of an ACP harness run's final reply: `...:acp:assistant`. */
const ACP_ASSISTANT_KEY_SUFFIX = ':acp:assistant';
/** Model stop reasons that end a run rather than pausing for tool execution. */
const TERMINAL_STOP_REASONS = new Set([
  'stop',
  'end_turn',
  'length',
  'max_tokens',
  'error',
  'aborted',
  'cancelled',
  'canceled',
  'timeout',
  'timed_out',
]);

/** The run a reply ended, and whether that is only inferred from the model having stopped. */
interface RunEnding {
  runId: string;
  inferred: boolean;
}

/**
 * The run a reply ended, or undefined when the entry ended none.
 *
 * The gateway marks some final replies `runTerminal: true` (e.g. Codex app-server).
 * Other runtimes omit `runTerminal`:
 * - Claude CLI finals carry `cli-assistant:<runId>` (excluding `:interim:` narration);
 * - ACP (`acpx`) finals carry `...:acp:assistant` with a non-tool stop reason;
 * - Embedded pi-agent finals have no `mirrorOrigin`, no stream-fallback or async-delivery
 *   marker, no tool calls, and a terminal `stopReason`. Narration before a tool call can look
 *   the same, so this one is `inferred`: it holds only while nothing of the run follows it
 *   (see withoutPassedEndings), and it does not prove that the run is over.
 * Delivery mirrors (message tool posts) and self-arriving messages never end a run.
 */
function runEnding(message: ChatMessage): RunEnding | undefined {
  const meta = message.__openclaw;
  const runId = meta?.runId;
  if (message.role !== 'assistant' || !runId) return undefined;
  const stated = { runId, inferred: false };
  if (meta?.runTerminal === true) return stated;
  if (meta?.runTerminal === false) return undefined;
  if (isDeliveryMirror(message) || arrivesOnItsOwn(message)) return undefined;
  const key = message.idempotencyKey ?? meta?.idempotencyKey;
  if (key?.startsWith(CLI_REPLY_KEY_PREFIX) && key.includes(':interim:')) return undefined;
  const replyKey = `${CLI_REPLY_KEY_PREFIX}${runId}`;
  if (key === replyKey || key?.startsWith(`${replyKey}:`)) return stated;
  const stopReason = typeof message.stopReason === 'string' ? message.stopReason.toLowerCase() : undefined;
  const hasToolCalls = Array.isArray(message.content) && message.content.some(isToolCallBlock);
  if (key?.endsWith(ACP_ASSISTANT_KEY_SUFFIX)) {
    return stopReason === 'tooluse' || stopReason === 'tool_use' || hasToolCalls ? undefined : stated;
  }
  if (
    meta?.mirrorOrigin === undefined
    && !message.openclawStreamFallback
    && !message.openclawAsyncDelivery
    && !hasToolCalls
    && stopReason !== undefined
    && TERMINAL_STOP_REASONS.has(stopReason)
  ) {
    return { runId, inferred: true };
  }
  return undefined;
}

/**
 * Whether an entry is work of its run: a call, a result, or words of the agent. What the gateway mirrors
 * into the transcript beside a run (a post, a streamed segment, an async delivery) can follow its last reply.
 */
function isRunWork(message: ChatMessage): boolean {
  if (message.role === 'toolResult' || message.role === 'tool') return true;
  return message.role === 'assistant'
    && !isDeliveryMirror(message)
    && !arrivesOnItsOwn(message)
    && !message.openclawStreamFallback
    && !message.openclawAsyncDelivery;
}

/**
 * The entries with every inferred ending its run went past marked as not terminal. The model stops on the
 * words before a tool call the way it stops on its answer, so the stop reason says a run ended only for the
 * last work of the run, and not when another reply is marked as its end. The mark is on a copy of the entry,
 * so a turn read before its run went on is processed again (see sameTurn in historyPaging).
 */
function withoutPassedEndings(messages: ChatMessage[]): ChatMessage[] {
  const endings = messages.map(runEnding);
  if (!endings.some((ending) => ending?.inferred)) return messages;
  const wentOn = new Set<string>();
  for (const ending of endings) if (ending && !ending.inferred) wentOn.add(ending.runId);
  const result = [...messages];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    const runId = message.__openclaw?.runId;
    if (!runId) continue;
    if (endings[i]?.inferred && wentOn.has(runId)) {
      result[i] = { ...message, __openclaw: { ...message.__openclaw, runTerminal: false } };
    }
    if (isRunWork(message)) wentOn.add(runId);
  }
  return result;
}

/**
 * An entry nobody typed that tells the operator something: another agent's forwarded
 * message, a subagent completion report, an automation (cron) result. It is never
 * narration of the run that follows it.
 */
function arrivesOnItsOwn(message: ChatMessage): boolean {
  return message.provenance?.kind === 'inter_session'
    || Boolean(message.subagentCompletions?.length)
    || Boolean(message.openclawAutomation);
}

/**
 * A message the agent sent to the operator along the way (the message tool's post, a
 * generated image), which the gateway mirrors into the transcript as a delivery. It is
 * written to the operator, not narration, though the run goes on with tools after it.
 */
function isDeliveryMirror(message: ChatMessage): boolean {
  const key = message.idempotencyKey ?? message.__openclaw?.idempotencyKey;
  return Boolean(message.openclawDeliveryMirror)
    || message.model === 'delivery-mirror'
    || Boolean(key?.includes(':message-tool:'));
}

/** An entry that begins agent work on its own, with no prompt of the operator's in front of it. */
function startsWork(message: ChatMessage): boolean {
  return arrivesOnItsOwn(message) || Boolean(message.__openclaw?.continuation);
}

/**
 * A user entry the operator did not write: one with no text, no image (an image block, or an
 * attachment that is an image) and no recorded file, only tool results or nothing. The Claude CLI records
 * a run's tool results as user entries, and pairing a result with its call leaves the entry
 * behind empty. Such an entry is part of the run, so it does not start a turn.
 */
function carriesNoPrompt(message: ChatMessage): boolean {
  return message.role === 'user'
    && Array.isArray(message.content)
    && !hasRecordedMedia(message)
    && !message.content.some((block) => block.type === 'image' || attachmentImage(block) !== null
      || (block.type === 'text' && Boolean(block.text?.trim())));
}

/**
 * Split raw history into turns. A turn starts at a user message (including
 * prompts filterMessage hides, but not an entry that only carries tool results), at
 * the gateway's turnBoundary marker (left where it stripped a heartbeat prompt),
 * when the run changes (other prompts the gateway hides without a marker), at an
 * entry that begins agent work on its own (a forwarded message, a subagent
 * completion, a cron result, a wake), and at the first entry after a run's final
 * reply that is not part of that run.
 *
 * The last rule is for Claude CLI sessions: their imported narration and tool rows
 * carry no runId, so the run changes only at the next final. Rows that follow a final
 * with no runId, or another one, belong to a later run.
 */
export function splitIntoTurns(messages: ChatMessage[]): ChatMessage[][] {
  const turns: ChatMessage[][] = [];
  let previousRunId: string | undefined;
  // The run a final reply just ended: an entry after it belongs to another run unless it names this one
  let endedRun: string | undefined;

  for (const message of messages) {
    const runId = message.__openclaw?.runId;
    const startsTurn = (message.role === 'user' && !carriesNoPrompt(message))
      || message.__openclaw?.turnBoundary === true
      || Boolean(runId && previousRunId && runId !== previousRunId)
      || startsWork(message)
      || (endedRun !== undefined && runId !== endedRun);
    if (startsTurn || turns.length === 0) turns.push([]);
    turns[turns.length - 1].push(message);
    if (runId) previousRunId = runId;
    const ended = runEnding(message);
    if (ended) endedRun = ended.runId;
    else if (startsTurn) endedRun = undefined;
  }

  return turns;
}

/**
 * The turns of a raw history read, after the steps that look across entries: heartbeat
 * calls are taken out, an imported copy of a prompt is dropped, a tool result moves to
 * its call, a search call learns its query, a reply its run went past ends no run.
 *
 * Entries before a turn can change it: the CLI's copy of a prompt is dropped once an older
 * page brings the gateway's row of it, and a result moves to a call an older page holds. So
 * a read in pages gives the turns a read of the whole transcript gives only for the same set
 * of entries held, which is why historyPaging prepares all the entries it holds again with
 * every read and process again only the turns that came out different.
 */
export function prepareTurns(messages: ChatMessage[], onHeartbeat?: (at: number | null) => void): ChatMessage[][] {
  const stripped = stripHeartbeatToolCalls(messages, onHeartbeat);
  return splitIntoTurns(withoutPassedEndings(withPairedToolResults(withSearchQueries(withoutImportedPromptTwins(stripped)))));
}

/**
 * The rows of each prepared turn. Each turn is processed on its own: otherwise the tool
 * calls of a background turn with a hidden prompt (heartbeat, wake event) would tag the
 * previous turn's final answer as intermediate.
 */
export function processTurns(turns: ChatMessage[][], options: { sessionKey?: string } = {}): ChatMsg[][] {
  const rows = turns.map((turn) => {
    const splitOptions = { ...options, questions: new QuestionHistory(options.sessionKey) };
    const chatMsgs: ChatMsg[] = turn
      .filter(filterMessage)
      .flatMap((message) => withAgentMessage(withDelivered(withRunTerminal(withPromptSource(withSendKey(withSourceIds(withCutShort(splitToolCallMessage(message, splitOptions), message), message), message), message), message), message), message));
    return tagIntermediateMessages(groupToolMessages(chatMsgs));
  });

  // Messages the gateway gave no id (older gateways) still need one for React keys.
  for (const turnRows of rows) {
    for (const msg of turnRows) {
      if (!msg.msgId) msg.msgId = generateMsgId();
    }
  }
  return rows;
}

/**
 * Run an arbitrary ChatMessage[] through the same transcript processing pipeline
 * used by chat.history:
 *
 * turns → filter → split → group → tag
 */
export function processChatMessages(messages: ChatMessage[], options: { sessionKey?: string } = {}): ChatMsg[] {
  return processTurns(prepareTurns(messages), options).flat();
}

/** Whether a raw result holds an edit or a file itself; such a row is drawn as one. */
function holdsChanges(result: string): boolean {
  return extractEditBlocks(result).length > 0 || extractWriteBlocks(result).length > 0;
}

/**
 * Move each tool result to the entry that holds its call. Claude Code records a call
 * and its result as separate entries (a result is a `user` entry, or the next
 * `assistant` entry when the call stood alone), and parallel calls come before any
 * of their results. A result goes right after the nearest call before it that has its id,
 * so the call's row carries it, whichever entries the two came in and wherever a turn is
 * cut. The nearest one, because some providers number the calls of every reply from 0
 * again: then one id stands for many calls, and only the order tells whose result it is.
 *
 * The entry a result leaves stays in place (empty, so it is not shown) and keeps
 * its place among the turns. A result whose call is not in the read stays where
 * it is, and shows as a result row. An entry that is itself a tool result (role
 * `toolResult` or `tool`) gives its words to its call, and keeps its pictures, which the
 * next reply shows. A call that has its result takes no other one.
 */
function withPairedToolResults(messages: ChatMessage[]): ChatMessage[] {
  // The last call of each id that still waits for its result
  const waiting = new Map<string, { block: ContentBlock; index: number }>();
  // Null for a result that says nothing the call does not show: the call came back all the same
  const answers = new Map<ContentBlock, ContentBlock | null>();
  const callFor = (id: string | undefined) => (id ? waiting.get(id) : undefined);

  const result = messages.map((message, index) => {
    if (message.toolCallId && (message.role === 'toolResult' || message.role === 'tool')) {
      const { toolCallId } = message;
      const call = callFor(toolCallId);
      if (!call) return message;
      waiting.delete(toolCallId);
      const words = extractText(message);
      if ((saysOnlyThatItWorked(words.trim()) && !message.isError) || holdsChanges(words)) {
        answers.set(call.block, null);
        return message;
      }
      answers.set(call.block, { type: 'toolResult', toolCallId, content: words, isError: message.isError });
      const pictures = Array.isArray(message.content)
        ? message.content.filter((block) => block.type === 'image' || block.type === 'attachment')
        : [];
      return { ...message, content: pictures };
    }
    if ((message.role !== 'user' && message.role !== 'assistant') || !Array.isArray(message.content)) return message;
    const kept = message.content.filter((block) => {
      const id = toolBlockId(block);
      if (isToolCallBlock(block)) {
        if (!id || message.role !== 'assistant') return true;
        // A question ends at its result. Keep that entry's position, id and timestamp.
        if (questionTool(block.name)) waiting.delete(id);
        else waiting.set(id, { block, index });
        return true;
      }
      const call = isToolResultBlock(block) ? callFor(id) : undefined;
      if (!call) return true;
      waiting.delete(id!);
      // Beside its call already
      if (call.index === index) return true;
      answers.set(call.block, block);
      return false;
    });
    return kept.length === message.content.length ? message : { ...message, content: kept };
  });
  if (answers.size === 0) return messages;

  return result.map((message) => {
    if (message.role !== 'assistant' || !Array.isArray(message.content) || !message.content.some((block) => answers.has(block))) return message;
    const content = message.content.flatMap((block) => {
      const answer = answers.get(block);
      if (answer === undefined) return [block];
      return answer ? [block, answer] : [{ ...block, cameBack: true }];
    });
    return { ...message, content };
  });
}

/** What a web search result says it searched for or opened, or null when it says neither. */
function searchDetails(result: ChatMessage): Record<string, unknown> | null {
  const text = typeof result.content === 'string'
    ? result.content
    : result.content.map((block) => (block.type === 'text' ? block.text ?? '' : '')).join('');
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;
    const { query, queries, action, url, pattern } = parsed;
    if (!query && !queries && !url && !pattern) return null;
    return { query, queries, action, url, pattern };
  } catch {
    return null;
  }
}

/**
 * Codex records a web search call before it knows the query
 * (`{ queryUnavailable: true }`); the query arrives with the result. Copy it
 * onto the call so its row says what was searched.
 */
function withSearchQueries(messages: ChatMessage[]): ChatMessage[] {
  // An id can stand for several calls, one after the other: the result belongs to the last one before it
  const calls = new Map<string, ContentBlock>();
  const found = new Map<ContentBlock, Record<string, unknown>>();
  for (const message of messages) {
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      for (const block of message.content) if (block.id && isToolCallBlock(block)) calls.set(block.id, block);
    }
    if (message.role !== 'toolResult' || message.toolName !== 'web_search' || !message.toolCallId) continue;
    const call = calls.get(message.toolCallId);
    const details = call?.name === 'web_search' ? searchDetails(message) : null;
    if (call && details) found.set(call, details);
  }
  if (found.size === 0) return messages;

  return messages.map((message) => {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) return message;
    let changed = false;
    const content = message.content.map((block) => {
      const details = found.get(block);
      if (!details) return block;
      changed = true;
      const known: Record<string, unknown> = { ...(typeof block.arguments === 'object' && block.arguments ? block.arguments : {}) };
      delete known.queryUnavailable;
      return { ...block, arguments: { ...known, ...details } };
    });
    return changed ? { ...message, content } : message;
  });
}

const TRANSCRIPT_ID_PREFIX = 'h-';

/**
 * The marker chat.history ends a cut text field with, and the line break before it. Each text block
 * is cut on its own and a row joins consecutive blocks with a line break, so the marker ends the
 * row or a line inside it.
 */
const CUT_MARKER_RE = new RegExp(`\\n?${CUT_MARKER.replace(/[.()]/g, '\\$&')}[^\\S\\n]*(?=\\n|$)`, 'g');

/**
 * The rows of an entry whose words chat.history cut (see oversizedRows): a row holding a cut block
 * loses the gateway's marker and says it is cut short, so it shows "Show more".
 */
function withCutShort(parts: ChatMsg[], source: ChatMessage): ChatMsg[] {
  if (!isCutShort(source)) return parts;
  return parts.map((part) => {
    if (part.toolGroup || part.isThinking || part.role === 'tool' || part.role === 'toolResult') return part;
    const uncut = part.rawText.replace(CUT_MARKER_RE, '');
    if (uncut === part.rawText) return part;
    const rawText = uncut.trimEnd();
    return { ...part, rawText, html: renderMarkdown(rawText), cutShort: true };
  });
}

/**
 * Ids taken from the gateway's transcript entry, so a message is the same
 * message on every history read. History reloads after each tool call during
 * a run; with fresh ids every reload, whatever the operator had opened (a tool
 * group, a thinking block) folded shut again and the list remounted.
 */
function withSourceIds(parts: ChatMsg[], source: ChatMessage): ChatMsg[] {
  const sourceId = source.__openclaw?.id;
  if (!sourceId) return parts;
  // These rows are fresh. Preserve their identity so a later question result
  // can flag its call as failed without attaching the private result text.
  parts.forEach((part, k) => {
    if (!part.msgId || part.questionSummary) part.msgId = `${TRANSCRIPT_ID_PREFIX}${sourceId}-${k}`;
  });
  return parts;
}

/**
 * A prompt keeps the key the gateway recorded it under, so a prompt sent from
 * this browser can recognise its recorded copy exactly (see recordsPrompt).
 */
function withSendKey(parts: ChatMsg[], source: ChatMessage): ChatMsg[] {
  const key = source.idempotencyKey ?? source.__openclaw?.idempotencyKey;
  if (source.role !== 'user' || !key) return parts;
  return parts.map((part) => (part.role === 'user' ? { ...part, idempotencyKey: key } : part));
}

/**
 * A prompt that did not come from the operator's chat field: a channel's mirror or another
 * system's send carries who sent it (`provenance`), and its words are not a chat's to send
 * again (see sendAgainFromHistory).
 */
function withPromptSource(parts: ChatMsg[], source: ChatMessage): ChatMsg[] {
  const kind = source.provenance?.kind;
  if (source.role !== 'user' || !kind) return parts;
  return parts.map((part) => (part.role === 'user' ? { ...part, fromElsewhere: kind } : part));
}

/**
 * The reply that ended its run keeps the run's id, so the run's live final can
 * tell it is this reply (mergeFinalMessages). One reply per run is marked: the one the
 * gateway or its key names as the final, or else the last one read of the run (see runEnding).
 */
function withRunTerminal(parts: ChatMsg[], source: ChatMessage): ChatMsg[] {
  const ending = runEnding(source);
  if (!ending) return parts;
  const mark = { terminalRunId: ending.runId, ...(ending.inferred ? { terminalInferred: true as const } : {}) };
  const answers = parts.filter(part => part.role === 'assistant' && !part.isThinking);
  const final = answers.at(-1);
  return parts.map((part, index) => {
    if (part.role !== 'assistant' || part.isThinking) return part;
    return part === final
      ? { ...part, ...mark, ...(source.stopReason === 'error' ? { terminalError: true as const } : {}) }
      : { ...part, ...mark, terminalPart: index };
  });
}

/**
 * A forwarded message, a completion report, a cron result or an agent's post to the
 * operator is never narration, whatever tool rows follow it. Only the first kind starts
 * a turn (see startsWork): a post comes in the middle of its run.
 */
function withDelivered(parts: ChatMsg[], source: ChatMessage): ChatMsg[] {
  if (source.role !== 'assistant' || !(arrivesOnItsOwn(source) || isDeliveryMirror(source))) return parts;
  const delivery = deliveryOf(source);
  return parts.map((part) => (part.role === 'assistant' && !part.isThinking ? { ...part, delivered: true, delivery } : part));
}

/** Where a delivered entry came from. A post of this chat's own agent is one it made on the way. */
function deliveryOf(source: ChatMessage): NonNullable<ChatMsg['delivery']> {
  if (source.subagentCompletions?.length) {
    const [{ sessionKey, label }] = source.subagentCompletions;
    return { from: 'subagent', ...(sessionKey ? { sessionKey } : {}), ...(label?.trim() ? { name: label.trim() } : {}) };
  }
  if (source.openclawAutomation) return { from: 'cron' };
  if (source.provenance?.kind !== 'inter_session') return { from: 'post' };
  const sessionKey = source.senderSession?.sessionKey ?? source.provenance.sourceSessionKey;
  const name = source.senderSession?.label?.trim();
  return { from: 'agent', ...(sessionKey ? { sessionKey } : {}), ...(name ? { name } : {}) };
}

/** Gateways before 2026.7 keep another agent's message as a prompt, with their note to the agent in front. */
const FORWARDED_NOTE_RE = /^\[Inter-session message\][^\n]*\n(?:This content was routed by OpenClaw[^\n]*\n*)?/;

/** The rows of a message another agent sent say who sent it, and are the same from every gateway. */
function withAgentMessage(parts: ChatMsg[], source: ChatMessage): ChatMsg[] {
  const agentMessage = receivedAgentMessage(source);
  if (!agentMessage) return parts;
  return parts.map((part) => {
    if (part.role === 'assistant') return part.isThinking ? part : { ...part, agentMessage };
    if (part.role !== 'user') return part;
    const rawText = part.rawText.replace(FORWARDED_NOTE_RE, '');
    return { ...part, role: 'assistant', delivered: true, agentMessage, rawText, html: renderMarkdown(rawText) };
  });
}

/**
 * The id a row took from its gateway transcript entry, or null when it has none:
 * rows from live events (a chat final carries no transcript id) and rows from
 * gateways that send no ids get a generated id that means nothing across reads.
 */
export function transcriptRowId(msg: ChatMsg): string | null {
  return msg.msgId?.startsWith(TRANSCRIPT_ID_PREFIX) ? msg.msgId : null;
}
