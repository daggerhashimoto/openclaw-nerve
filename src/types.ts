import type { Session } from './session';
export type { Session } from './session';

/** Possible high-level states an agent session can be in. */
export type AgentStatusKind = 'IDLE' | 'THINKING' | 'STREAMING' | 'DONE' | 'ERROR';

/** Fine-grained agent state including current tool activity. */
/** The gateway waits before it asks a failing model provider again. */
export interface RunRetry {
  /** The gateway's sentence, as it was when the wait began. */
  message: string;
  /** When it tries again, by the gateway's clock. */
  retryAt?: number;
  /** Put together here from the numbers of a chat frame, not the gateway's own words. */
  rebuilt?: true;
}

export interface GranularAgentState {
  status: AgentStatusKind;
  /** The run is waiting to ask its model again, until the next real frame. */
  retry?: RunRetry;
  toolName?: string;
  toolDescription?: string;
  /**
   * Tool calls started in the current run: counts up on every tool start (also a second call to the
   * same tool) and starts over with the run. It tells two calls of one tool apart.
   */
  toolSeq?: number;
  since: number;
}

/** Extract the canonical key from a Session object (handles API inconsistency). */
export function getSessionKey(s: Session): string {
  return s.sessionKey || s.key || s.id || '';
}

export interface Memory {
  type: 'section' | 'item' | 'daily';
  text: string;
  date?: string;
  /** Temporary ID for optimistic updates */
  tempId?: string;
  /** True while the operation is pending confirmation */
  pending?: boolean;
  /** True if the operation failed (for error display before removal) */
  failed?: boolean;
  /** True if this memory is being deleted (fade out animation) */
  deleting?: boolean;
}

/** Memory category types for storing new memories */
export type MemoryCategory = 'preference' | 'fact' | 'decision' | 'entity' | 'other';

/** API response for memory operations */
export interface MemoryApiResponse {
  ok: boolean;
  error?: string;
  result?: unknown;
}

/** The date ranges the usage panel offers. Each ends today. */
export type TokenRange = 'today' | '7d' | '30d';

/** Token usage and spend for one date range, from the gateway's `sessions.usage`. */
export interface TokenData {
  entries?: TokenEntry[];
  /** Spend billed per token, in dollars (OpenClaw's estimate). The top bar shows this. */
  totalCost?: number;
  /** What subscription providers would cost at API prices. Not billed. */
  subscriptionEstimate?: number;
  totalInput?: number;
  totalOutput?: number;
  totalCacheRead?: number;
  totalMessages?: number;
  /** Errors across all providers; the gateway keeps no per-provider count. */
  totalErrors?: number;
  /** `files` is the transcript scan of a gateway without `sessions.usage`, which has no date range. */
  source?: 'gateway' | 'files';
  range?: TokenRange | 'all';
  startDate?: string;
  endDate?: string;
  /** The totals may be short: OpenClaw is still refreshing, or some messages have no price. */
  incomplete?: boolean;
  /** OpenClaw's cache state: `fresh`, `refreshing`, `partial` or `stale`. */
  cacheStatus?: string;
  /** Messages with no price among the providers billed per token. */
  missingCostEntries?: number;
  /** Why usage could not be read; the numbers are the last good ones, or empty. */
  error?: string;
  stale?: boolean;
  /** `gateway_unsupported`: the connected gateway offers no usage report (the route answered 501). */
  code?: string;
  updatedAt?: number;
}

/** Per-provider breakdown of token usage and cost. */
export interface TokenEntry {
  source: string;
  /** OpenClaw's cost estimate. Billed only when `billing` is `per-token`. */
  cost: number;
  messageCount?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  errorCount?: number;
  /** `subscription` for a provider on a plan: tokens count, the estimate is not spend. */
  billing?: 'per-token' | 'subscription';
  missingCostEntries?: number;
}

/**
 * Possible roles for chat messages. `custom` is an entry an OpenClaw extension
 * recorded (see `customType`), such as `openclaw.nested-tool.v1`: one tool a
 * code-mode exec script ran, its call and result as content blocks.
 */
export type ChatMessageRole = 'user' | 'assistant' | 'tool' | 'toolResult' | 'system' | 'custom';

/**
 * Discriminated content block types. OpenClaw reads tool call and result types
 * case-insensitively (`toolcall`, `tool_call`, `tooluse` and `toolresult` as well),
 * and a Claude CLI transcript records `toolcall`, `tool_result`, `tool_reference`
 * (what ToolSearch loaded) and `subagent_completion` blocks.
 */
export type ContentBlockType =
  | 'text' | 'tool_use' | 'toolCall' | 'tool_result' | 'toolResult' | 'image' | 'thinking'
  | 'toolcall' | 'tool_call' | 'tooluse' | 'toolresult' | 'tool_reference' | 'subagent_completion' | 'attachment';

/** A subagent a session started, as the entry that reports it finished names it. */
export interface SubagentCompletion {
  runId?: string;
  sessionKey?: string;
  label?: string;
}

/** A file recorded with a prompt (`__openclaw.media`): `url` is `media://inbound/<id>`. */
export interface TranscriptMedia {
  url?: string;
  path?: string;
  contentType?: string;
  /** `image`, `audio`, `video` or `document`. */
  kind?: string;
  fileName?: string;
  origin?: string;
  sizeBytes?: number;
}

/** A single chat message (user, assistant, tool, or system). */
export interface ChatMessage {
  role: ChatMessageRole;
  content: string | ContentBlock[];
  /** On a `custom` entry: what recorded it, e.g. `openclaw.nested-tool.v1`. */
  customType?: string;
  /** On a tool result: the tool that produced it. */
  toolName?: string;
  /** On a tool result: the id of the call it answers. */
  toolCallId?: string;
  /** On a tool result: whether the tool failed. */
  isError?: boolean;
  /** On an entry that reports subagents done (its content holds a `subagent_completion` block). */
  subagentCompletions?: SubagentCompletion[];
  text?: string;
  timestamp?: string | number;
  createdAt?: string | number;
  ts?: string | number;
  MediaPath?: string;
  MediaPaths?: string[];
  MediaType?: string;
  MediaTypes?: string[];
  MediaUrl?: string;
  MediaUrls?: string[];
  /**
   * On a prompt in chat.history: the key the gateway recorded it under. For a
   * chat.send prompt a 2026.9 gateway records `<chat.send idempotencyKey>:user`.
   */
  idempotencyKey?: string;
  /** How the model ended the entry's turn (`stop`, `tool_use`, ...). */
  stopReason?: string;
  /** On an entry the gateway recorded as input from elsewhere: what sent it. */
  provenance?: {
    /** `external_user`, `inter_session` (another agent's sessions_send) or `internal_system`. */
    kind?: string;
    sourceSessionKey?: string;
    sourceTool?: string;
    /** The sender's own short preview of a sessions_send message. */
    sourceSummary?: string;
  };
  /** On a message from another session: that session. `label` is set when it is an automation. */
  senderSession?: { sessionKey?: string; agentId?: string; label?: string };
  /** On a cron or other automation result mirrored into the session. */
  openclawAutomation?: { kind?: string; jobId?: string; runId?: string };
  /** On a message the gateway mirrored into the transcript as a delivery (a message tool post). */
  openclawDeliveryMirror?: { kind?: string; final?: boolean };
  /** The model that wrote the entry; `delivery-mirror` on a delivery the gateway recorded. */
  model?: string;
  /** Gateway transcript metadata (chat.history). */
  __openclaw?: {
    /** The same key as the message's own idempotencyKey, when the gateway copies it here. */
    idempotencyKey?: string;
    /** Agent run that produced the message; changes when a new turn starts. */
    runId?: string;
    /** Set on the reply that ended its run: the one the run's live final delivered. */
    runTerminal?: boolean;
    /** Set on the first visible message after the gateway hid a turn's prompt (heartbeat polls). */
    turnBoundary?: boolean;
    /** The transcript entry's own id; the same on every chat.history read. */
    id?: string;
    /** The entry was written by a CLI session import (`claude-cli`), not by the gateway when it took the message. */
    importedFrom?: string;
    /**
     * On a prompt: the files that came with it as `chat.send` attachments (the text stays the
     * words alone). Each is a reference into the gateway's media store, not bytes.
     */
    media?: TranscriptMedia[];
    /** On an imported prompt that came with images: the key of the turn they belong to. */
    cliImageTurnKey?: string;
    /** The entry's position in the session transcript. */
    seq?: number;
    /** On the first entry of a run the gateway woke itself (a subagent, an async exec). */
    continuation?: { source?: string };
    /**
     * Set where the gateway cut a row short, with the reason. Long tool rows carry it with `display-cap`
     * and are otherwise ordinary; a long reply or prompt carries it with `display-cap` and no
     * `truncatedField`, and is read whole; an oversized row is replaced with a placeholder (see oversizedRows).
     */
    truncated?: boolean;
    reason?: string;
    /** Which part of a `display-cap` row was cut: `activity` (tool calls and results) or `details`. None when its words were. */
    truncatedField?: string;
  };
}

/** A content block within a multi-part message (text, tool call, image, etc.). */
export interface ContentBlock {
  type: ContentBlockType;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
  id?: string;
  /** On a tool result block: the id of the call it answers. Which key holds it depends on the writer (see toolBlockId). */
  toolCallId?: string;
  tool_call_id?: string;
  tool_use_id?: string;
  toolUseId?: string;
  /** On a tool result block: whether the tool failed (`is_error` is the Anthropic spelling). */
  isError?: boolean;
  is_error?: boolean;
  /** On a tool result block: the tool that produced it (OpenClaw nested tool entries say so). */
  toolName?: string;
  /** On a `tool_reference` part of a ToolSearch result: the tool it loaded. */
  tool_name?: string;
  arguments?: string | Record<string, unknown>;
  content?: string | ContentBlock[];
  /** On an `attachment` block: a file the agent attached to a message (a message tool post). */
  attachment?: {
    /** `artifact_managed_media_*` for a file, `artifact_managed_image_*` for an image */
    artifactId?: string;
    /** Gateway path such as `/api/chat/media/outgoing/<sessionKey>/<id>/full` */
    url?: string;
    openUrl?: string;
    /** `document`, `image`, ... */
    kind?: string;
    label?: string;
    mimeType?: string;
    sizeBytes?: number;
  };
  /** Image content block fields (from gateway) */
  data?: string;
  mimeType?: string;
  omitted?: boolean;
  bytes?: number;
  /** On an omitted image from current OpenClaw: the id artifacts.download returns its bytes by. */
  artifactId?: string;
  /** Anthropic-style image source */
  source?: { type?: string; media_type?: string; data?: string };
  /** Gateway-hosted image (an agent's delivered attachment): a gateway path such as
   *  `/api/chat/media/outgoing/<sessionKey>/<id>/full`, loaded through Nerve's /api/chat-media. */
  url?: string;
  openUrl?: string;
  alt?: string;
}

/** Gateway message types */
export interface GatewayEvent {
  type: 'event';
  event: string;
  payload?: unknown;
  seq?: number;
  stateVersion?: { presence: number; health: number };
}

export interface GatewayRequest {
  type: 'req';
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface GatewayResponse {
  type: 'res';
  id: string;
  ok: boolean;
  payload?: unknown;
  error?: { message: string; code?: string; details?: unknown; retryable?: boolean; retryAfterMs?: number };
}

export type GatewayMessage = GatewayEvent | GatewayRequest | GatewayResponse;

/** Generic event payload for gateway events */
export interface EventPayload {
  sessionKey?: string;
  state?: string;
  agentState?: string;
  runId?: string;
  seq?: number;
  message?: ChatMessage | string;
  messages?: ChatMessage[];
  content?: ContentBlock[];
  name?: string;
  error?: string;
  errorMessage?: string;
  stopReason?: string;
}

// ─── Typed event payloads ────────────────────────────────────────────

/** Payload for 'chat' events */
export interface ChatEventPayload {
  sessionKey?: string;
  state?: string;
  runId?: string;
  seq?: number;
  message?: ChatMessage | string;
  messages?: ChatMessage[];
  content?: ContentBlock[];
  /** Protocol v4: text appended by this delta (or the whole text when `replace` is set) */
  deltaText?: string;
  /** Protocol v4: `deltaText` replaces the current text instead of appending */
  replace?: boolean;
  /** Protocol v4: progress phase on `status` frames */
  phase?: string;
  /** On a `status` frame: the model provider failed, and the gateway will ask it again. */
  retry?: { attempt?: number; maxAttempts?: number; reason?: string; retryAt?: number };
  error?: string;
  errorMessage?: string;
  stopReason?: string;
}

/** Payload for 'agent' events (state changes + tool streaming) */
export interface AgentEventPayload {
  sessionKey?: string;
  state?: string;
  agentState?: string;
  /** Present when stream === 'tool' */
  stream?: string;
  /** Tool stream data (present when stream === 'tool') */
  data?: AgentToolStreamData;
  totalTokens?: number;
  contextTokens?: number;
}

/** Data within an agent tool-stream event */
export interface AgentToolStreamData {
  phase: 'start' | 'result';
  toolCallId?: string;
  /** The call that made this one: a script the agent wrote calls tools of its own. */
  parentToolCallId?: string;
  name?: string;
  args?: Record<string, unknown>;
  /** On a result: what the tool reported, e.g. a web search's `query` (Codex knows it only then). */
  result?: unknown;
  /** On a result: whether the tool failed. */
  isError?: boolean;
}

/** Payload for 'cron' events */
export interface CronEventPayload {
  name?: string;
}

/** Payload for error events */
export interface ErrorEventPayload {
  message?: string;
  error?: string;
}

/** Sessions list RPC response */
export interface SessionsListResponse {
  sessions?: Session[];
  count?: number;
  totalCount?: number;
  hasMore?: boolean;
  nextOffset?: number | null;
}

/** Chat history RPC response */
export interface ChatHistoryResponse {
  messages?: ChatMessage[];
  /**
   * The stored session the page was read from; `chat.message.get` takes it for a retained session. A
   * different one from an earlier read means the conversation was reset.
   */
  sessionId?: string;
  /** The session as the gateway saw it when it read the transcript (OpenClaw 2026.9+). */
  sessionInfo?: { hasActiveRun?: boolean; activeRunIds?: string[] };
  /** A run still in flight at that moment, when there is one. */
  inFlightRun?: unknown;
  /** Whether older messages exist beyond this read (OpenClaw 2026.9+). Cursor pages do not set it. */
  hasMore?: boolean;
  /**
   * An opaque cursor to the page of entries right before this one. Passed back as
   * `cursor`, it reads that page. Present while older entries exist; its absence on
   * a cursor page is the only sign the start of the conversation was reached.
   */
  olderCursor?: string;
  /** The cursor to the page right after this one (cursor pages only). */
  newerCursor?: string;
  /** Entries in the whole conversation, as of a tail read. */
  totalMessages?: number;
  /** Where a tail read ends in the conversation's entries, as the gateway counts them. */
  nextOffset?: number;
  /** The conversation changed under a cursor read (a reset, a compaction, another branch): `messages` is a new tail. */
  windowReset?: boolean;
}

/** What the gateway says of one submission: waiting, withdrawn, or taken into the transcript. */
export interface InputReceipt {
  runId: string;
  state?: string;
  consumedByEventId?: string;
  queued?: boolean;
  cancelled?: boolean;
}

/** One input of `chat.history`'s `pendingInputs`, as sent. */
export interface PendingInputRow {
  id?: string; runId?: string; state?: string; queued?: boolean; endCause?: string;
  steerNow?: { status?: string; tools?: unknown }; steerOutcome?: { status?: string; reason?: string };
  message?: {
    role?: string; display?: boolean; content?: unknown;
    __openclaw?: {
      requesterOrigin?: { operatorProfileId?: string }; senderIdentity?: { type?: string; id?: string };
      media?: unknown[];
    };
  };
}

/** The parts of `chat.history` and `chat.pendingInputs.own` that the intervention controls read. */
export interface InterventionRead {
  sessionId?: string;
  sessionKey?: string;
  sessionInfo?: Session;
  inFlightRun?: { runId?: string };
  pendingInputs?: { items?: PendingInputRow[]; nextBefore?: number; total?: number };
  inputReceipts?: InputReceipt[];
  inputConsumptions?: InputReceipt[];
}
