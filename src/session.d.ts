// Both builds use these types. Keep the declaration free of browser runtime imports.
// Bump the prefix when a new client needs a field that an older relay would omit.
export type SessionListPrefix = 'nerve.sessions.v3:';

/** A gateway session (main agent or sub-agent). Fields are optional due to API version variance. */
export interface Session {
  sessionKey?: string;
  key?: string;
  id?: string;
  /** Incarnation, not the stable session key. */
  sessionId?: string;
  /** Complete exact set when supplied. [] means idle; absent means unknown. */
  activeRunIds?: string[];
  invitedAccess?: 'read' | 'suggest' | 'send';
  sendDisabledReason?: string | null;
  sharingRole?: string;
  agentStatus?: {
    note: string;
    expiresAt?: number;
    attention?: 'hand' | 'key' | 'alert' | 'flag' | 'lock' | 'hourglass';
  };
  label?: string;
  identityName?: string;
  state?: string;
  agentState?: string;
  busy?: boolean;
  processing?: boolean;
  status?: string;
  lastActivity?: string | number;
  updatedAt?: number;
  abortedLastRun?: boolean;
  /** The gateway asks not to show that the last run failed. */
  suppressErrorNotice?: boolean;
  model?: string;
  thinking?: string;
  thinkingLevel?: string;
  /** Levels the session's current model supports, as reported by sessions.list. */
  thinkingLevels?: { id: string; label?: string }[];
  /** Flat form of thinkingLevels (ids only), kept for older gateway payloads. */
  thinkingOptions?: string[];
  /** The level the gateway says an unset thinkingLevel resolves to for this session. */
  thinkingDefault?: string;
  /** The provider of `model`, which sessions.list reports as a bare id. */
  modelProvider?: string;
  /** The next run uses the configured default, even when the transcript names a model. */
  modelInherited?: boolean;
  /** The harness that runs the session, as sessions.list reports it. */
  agentRuntime?: { id: string; source?: string };
  /** The gateway fixed this session's model (a harness-owned session): no model change is accepted. */
  modelSelectionLocked?: boolean;
  /** The gateway fixed this session's harness (an ACP session, say). */
  runtimeSelectionLocked?: boolean;
  totalTokens?: number;
  contextTokens?: number;
  parentSessionKey?: string;
  parentId?: string;
  inputTokens?: number;
  outputTokens?: number;
  channel?: string;
  kind?: string;
  displayName?: string;
  /** Run lifecycle from sessions.list: the latest run's start and end, and whether one is active. */
  startedAt?: number;
  endedAt?: number;
  hasActiveRun?: boolean;
  lastRunError?: string;
  lastActivityAt?: number;
  /** The session that spawned this one (subagents). */
  spawnedBy?: string;
  createdVia?: string;
  lastChannel?: string;
  participants?: { identity?: { type?: string; pluginId?: string | null; id?: string } }[];
}
