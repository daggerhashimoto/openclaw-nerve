/* eslint-disable react-refresh/only-export-components -- hook intentionally co-located with provider */
import { createContext, useContext, useCallback, useRef, useEffect, useLayoutEffect, useState, useMemo, type ReactNode } from 'react';
import { hasSeqGap, updateHighestSeq } from '@/features/chat/operations/realtimeState';
import { useGateway } from './GatewayContext';
import { useSettings } from './SettingsContext';
import { getSessionKey, type Session, type GatewayEvent, type EventPayload, type AgentEventPayload, type ChatEventPayload, type SessionsListResponse, type ChatHistoryResponse, type GranularAgentState } from '@/types';
import { playPing } from '@/features/voice/audio-feedback';
import { explainToolUse } from '@/utils/explainToolUse';
import { describeToolUse, extractText } from '@/utils/helpers';
import { HeartbeatRuns } from '@/features/chat/operations/heartbeatRuns';
import { activeSessionStartedAt, extractLifecycleStartedAt } from '@/features/chat/operations/runClock';
import { ReplyTurns, type ReplyMarker, type ReplySource, type ReplyTiming } from '@/features/sessions/replyMarkers';

const sameIds = (a: readonly string[] | undefined, b: readonly string[]) =>
  a?.length === b.length && a.every(id => b.includes(id));
import { buildSessionTree } from '@/features/sessions/sessionTree';
import { lastUsed } from '@/features/sessions/oldSubagents';
import { getSessionDeleteRefusal, noteDeletedChats } from '@/features/sessions/sessionDeletion';
import { SESSIONS_STALE_MESSAGE, withoutViewerFields } from '@/features/sessions/staleSessions';
import { unpinSessions, unpinSessionsMatching } from '@/features/sessions/pinnedSessions';
import { changesAccess } from '@/lib/interventionAccess';
import { nextGranularState } from '@/features/sessions/statusUtils';
import { seededRunStatus } from '@/features/sessions/runStatusSeed';
import { QUIET_RUN_POLL_MS } from '@/features/chat/operations/inFlightRun';
import { isGranularLive, isSessionLive } from '@/lib/paneState';
import {
  AgentIdentityProvider,
  readAgentIdentityIcons,
  sameIdentityIcons,
  type AgentIdentityIcon,
  type AgentIdentityIcons,
} from '@/features/identity/agentIdentity';
import { readOnlineStatus, subscribeToOnlineStatus } from '@/pwa/online';
import { fetchGatewayRoute, workspaceFilesRouteKey } from '@/lib/gatewayMethods';
import { carriesNoText, readRunRetry } from '@/lib/runRetry';
import { gatewayLacks } from '@/lib/gatewayPolicy';
import { isGatewayBusy, isGatewayRefusal } from '@/lib/gatewayRequestError';
import { timeoutSignal } from '@/features/auth/connectDefaults';
import {
  buildAgentRootSessionKey,
  extractIdentityName,
  getAgentRegistrationName,
  getRootAgentSessionKey,
  getTopLevelAgentSessions,
  isSubagentSessionKey,
  isTopLevelAgentSessionKey,
  pickDefaultSessionKey,
  getRootAgentId,
  getSessionAgentId,
  isPlaceholderIdentityName,
  isCronSessionKey,
  isCronRunSessionKey,
  isFrameOfRoom,
} from '@/features/sessions/sessionKeys';

const BUSY_STATES = new Set(['running', 'thinking', 'tool_use', 'delta', 'started']);
const IDLE_STATES = new Set(['idle', 'done', 'error', 'final', 'aborted', 'completed']);
const TERMINAL_PING_DEDUP_MS = 5_000;
/** About four characters of prose to a token: how the text of a stream stands in for its token count. */
const CHARS_PER_TOKEN = 4;

// Use the full session list for the sidebar so older root chats stay visible.
const FULL_SESSIONS_LIMIT = 1000;
// Enough recent rows to confirm a common opening room before the full list.
const RECENT_SESSIONS_LIMIT = 16;
// Keep discovery moving if the preview is missing. Once a room is confirmed,
// a slow history reply can otherwise sit behind the much larger full list.
const PREVIEW_TIMEOUT_MS = 500;
const OPENING_HISTORY_TIMEOUT_MS = 1000;
const MAIN_SESSION_KEY = 'agent:main:main';
/**
 * The chat open in this browser tab, so a reload reopens it. Per tab (sessionStorage), so two tabs
 * can sit in different chats. It is only a preference: the first list decides whether it still exists.
 */
const OPEN_SESSION_STORAGE_KEY = 'nerve:openSession';

/**
 * The chat to have open after a list: the preferred one while the list has it, else the first
 * agent's main chat. With no agent's main chat listed (a new gateway lists none until the first
 * message), the default agent's main chat: a message sent there creates it.
 */
function openableSessionKey(sessions: Session[], preferredKey?: string): string | null {
  const listed = Boolean(preferredKey) && sessions.some((session) => getSessionKey(session) === preferredKey);
  if (!listed && getTopLevelAgentSessions(sessions).length === 0) return null;
  return pickDefaultSessionKey(sessions, preferredKey);
}

function readStoredOpenSession(): string {
  try {
    return sessionStorage.getItem(OPEN_SESSION_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}
const SESSIONS_SPAWNED_LIMIT = 500;


// A complete page of roots alone doesn't prove the gateway lists children.
// Only the primary page can prove completeness. Include hidden cron rows
// when checking whether anything from the sidebar would disappear.
function coversKnownSessions(
  page: SessionsListResponse, merged: Session[], known: Session[], preferred: string,
): boolean {
  const rows = page.sessions;
  if (!rows || page.hasMore !== false || page.nextOffset != null
    || page.count !== rows.length || page.totalCount !== rows.length
    || !rows.some(row => typeof row.spawnedBy === 'string' && row.spawnedBy.length > 0)) return false;

  const keys = new Set(merged.map(getSessionKey));
  return !keys.has('') && keys.size === merged.length
    && (!preferred || keys.has(preferred))
    && known.every(row => keys.has(getSessionKey(row)));
}

/** How long a reported missing sessions.json holds before the hidden cron list is asked again. */
const HIDDEN_STORE_RECHECK_MS = 5 * 60_000;
/** How often agent identities are re-read, so a rename reaches labels without a reload. */
const IDENTITY_REFRESH_MS = 60_000;
const ROSTER_WAIT_MS = 2500;
/** A workspace identity file stays fresh this long before it is read again. */
const IDENTITY_FILE_TTL_MS = 5 * 60_000;
/** A file with no usable Name is retried this often, in case it is filled in later. */
const IDENTITY_FILE_RETRY_MS = 60_000;

// A refresh keeps a row's old object unless one of these differs, so every field the agents
// column, the fleet pane and the session info panel read has to be here (run state included).
const DIFFED_SESSION_FIELDS = [
  'sessionId', 'sharingRole', 'invitedAccess', 'sendDisabledReason', 'state', 'agentState', 'status', 'busy', 'processing', 'hasActiveRun', 'startedAt', 'updatedAt',
  'totalTokens', 'inputTokens', 'outputTokens', 'contextTokens', 'model', 'modelProvider', 'modelInherited', 'thinking', 'thinkingLevel', 'thinkingDefault',
  'label', 'displayName', 'channel', 'parentSessionKey', 'parentId', 'endedAt',
] as const satisfies readonly (keyof Session)[];

/** `sessions.list` rebuilds these arrays every poll; compare their contents, not references. */
function sameThinkingLevels(
  a: Session['thinkingLevels'],
  b: Session['thinkingLevels'],
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((level, i) => level.id === b[i]?.id && level.label === b[i]?.label);
}

function sameStrings(a?: string[], b?: string[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((level, i) => level === b[i]);
}

export type SubagentCleanupMode = 'keep' | 'delete';

export interface SpawnSessionOpts {
  kind: 'root' | 'subagent';
  task: string;
  model?: string;
  thinking?: string;
  label?: string;
  cleanup?: SubagentCleanupMode;
  agentName?: string;
  parentSessionKey?: string;
}

/** How an agent leaves OpenClaw: with its files kept on disk, or with them moved to the Trash. */
export interface DeleteSessionsOpts {
  /** How many have been dealt with, deleted or not. */
  onProgress?: (done: number) => void;
  /** Aborted, it ends after the chat it is at. */
  signal?: AbortSignal;
}

export interface DeleteSessionsResult {
  deleted: number;
  /** What stayed, and why. */
  failed: { key: string; reason: string }[];
  /** The connection was lost on the way, so the rest was not tried. */
  isCut: boolean;
}

export interface RemoveAgentOpts {
  deleteFiles: boolean;
}

/**
 * What the remove dialog says about an agent, from agents.list: where its workspace is, another
 * agent whose workspace overlaps it, and whether it is the only configured agent. agents.delete
 * never moves a workspace to the Trash when it overlaps a remaining agent's (it sits inside it,
 * holds it, or is the same folder), and refuses to remove the only agent.
 */
export interface AgentRemovalInfo {
  path: string;
  overlap?: { agentId: string; relation: 'inside' | 'contains' | 'same' };
  isOnlyAgent: boolean;
}

const trimTrailingSlashes = (path: string): string => path.replace(/\/+$/, '') || '/';

/** The agent's workspace in an agents.list answer, or null when the answer does not list it. */
export function findAgentRemovalInfo(answer: unknown, agentId: string): AgentRemovalInfo | null {
  const agents = (answer as { agents?: unknown } | null)?.agents;
  if (!Array.isArray(agents)) return null;
  const isOnlyAgent = agents.filter((agent) => typeof agent?.id === 'string').length === 1;
  const workspaces = agents
    .filter((agent): agent is { id: string; workspace: string } => (
      typeof agent?.id === 'string' && typeof agent?.workspace === 'string' && agent.workspace !== ''
    ))
    .map((agent) => ({ id: agent.id, path: trimTrailingSlashes(agent.workspace) }));
  const own = workspaces.find((agent) => agent.id === agentId);
  if (!own) return null;
  const others = workspaces.filter((agent) => agent.id !== agentId);
  const isInside = (inner: string, outer: string) => outer === '/' || inner.startsWith(`${outer}/`);
  const same = others.find((agent) => agent.path === own.path);
  if (same) return { path: own.path, overlap: { agentId: same.id, relation: 'same' }, isOnlyAgent };
  const holder = others.find((agent) => isInside(own.path, agent.path));
  if (holder) return { path: own.path, overlap: { agentId: holder.id, relation: 'inside' }, isOnlyAgent };
  const held = others.find((agent) => isInside(agent.path, own.path));
  if (held) return { path: own.path, overlap: { agentId: held.id, relation: 'contains' }, isOnlyAgent };
  return { path: own.path, isOnlyAgent };
}

function readDefaultSessionKey(answer: unknown): string | null {
  const { defaultId, mainKey = 'main' } = (answer ?? {}) as { defaultId?: unknown; mainKey?: unknown };
  if (typeof defaultId !== 'string' || !/^[^:\s]+$/.test(defaultId)) return null;
  if (typeof mainKey !== 'string' || !/^[^:\s]+$/.test(mainKey)) return null;
  return `agent:${defaultId}:${mainKey}`;
}

/** Agent identity names from an agents.list answer, dropping empty and template stand-ins. */
export function readAgentIdentityNames(answer: unknown): Record<string, string> {
  const agents = (answer as { agents?: unknown } | null)?.agents;
  if (!Array.isArray(agents)) return {};
  const names: Record<string, string> = {};
  for (const agent of agents) {
    const record = agent as { id?: unknown; identity?: { name?: unknown } } | null;
    const id = typeof record?.id === 'string' ? record.id.trim() : '';
    const rawName = typeof record?.identity?.name === 'string' ? record.identity.name.trim() : '';
    if (id && rawName && !isPlaceholderIdentityName(rawName)) names[id] = rawName;
  }
  return names;
}

function sameIdentityNames(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

/**
 * Which list read last vouched for a session's access fields. Chat events patch rows too, but they
 * are not roster evidence, so only a list read that lands moves `readAt`.
 */
export interface RosterEvidence {
  /** The id of the latest list read begun so far. */
  started(): number;
  /** The id of the latest list read that landed with this session in it, or 0. */
  readAt(sessionKey: string): number;
  /** Called after every list read that lands. */
  subscribe(listener: () => void): () => void;
}

interface SessionContextValue {
  sessions: Session[];
  /**
   * The rows are from before the line dropped, and the new connection has not listed the sessions yet.
   * They may be shown and opened. Nothing may be done to one: stop, delete, reset, rename and spawn
   * wait for the new list. A message does not: it takes nothing from a row, and the gateway checks it.
   */
  sessionsStale?: boolean;
  roster: RosterEvidence;
  sessionsLoading: boolean;
  /**
   * True once a refresh has landed an authoritative list from the gateway. Unlike
   * sessionsLoading, a refresh that gets no answer leaves it false, so a caller waiting
   * for a specific session can tell "not in the list" from "the list never came".
   */
  sessionsReady: boolean;
  /** A failed list refresh leaves the last known rows in place. */
  sessionsError?: string | null;
  /** What that refresh ran into, as the gateway or the connection said it. */
  sessionsErrorReason?: string | null;
  /** How old the rows are when they are not current: the last good list when a refresh failed, else the drop of the line. */
  sessionsUpdatedAt?: number | null;
  currentSession: string;
  /** Release the full list as soon as the first conversation has loaded or failed. */
  finishOpeningHistory: () => void;
  setCurrentSession: (key: string) => void;
  busyState: Record<string, boolean>;
  agentStatus: Record<string, GranularAgentState>;
  /**
   * Tokens a session has written in its current run, estimated from the text of its chat frames and
   * reported about twice a second. The gateway's own total moves only when a turn ends, so the row's
   * count and the writing pill's stretch add this to it while the agent writes.
   */
  streamedTokens: Record<string, number>;
  unreadSessions: Record<string, boolean>;
  /** `discarded`: the conversation was reset, so its replies are forgotten and none comes back. */
  markSessionRead: (key: string, expected?: ReplyMarker, options?: { discarded?: boolean }) => void;
  replyMarkers?: ReadonlyMap<string, ReplyMarker | undefined>;
  /** Both event subscribers must reject frames of a successfully reset run. */
  resetRunsRef?: { current: Map<string, string> };
  noteReply?: (key: string, runId?: string, preview?: string, replyAt?: number) => void;
  refreshSessions: () => Promise<void>;
  deleteSession: (sessionKey: string) => Promise<void>;
  /**
   * Deletes many chats, one after the other, in the given order. One that was used again since it was listed, or
   * that the gateway refuses, stays and is named with the reason; the others go on. Rejects when nothing was tried.
   */
  deleteSessions: (sessionKeys: readonly string[], opts?: DeleteSessionsOpts) => Promise<DeleteSessionsResult>;
  /** Removes a top-level agent through agents.delete; rejects with the gateway's refusal and changes nothing then. */
  removeAgent: (agentId: string, opts: RemoveAgentOpts) => Promise<void>;
  /** The agent's workspace from agents.list, or null when the gateway does not answer with it. */
  getAgentRemovalInfo: (agentId: string) => Promise<AgentRemovalInfo | null>;
  spawnSession: (opts: SpawnSessionOpts) => Promise<void>;
  renameSession: (sessionKey: string, label: string) => Promise<void>;
  updateSession: (sessionKey: string, updates: Partial<Session>) => void;
  agentName: string;
  /** The names agents go by, by agent id, for a chat the list has no row for. */
  identityNames?: Readonly<Record<string, string>>;
  /** The emoji and avatars agents go by, by agent id, from the same agents.list answer. */
  identityIcons: AgentIdentityIcons;
  /** From agents.list, never inferred from the active chat. */
  defaultSessionKey: string | null | undefined;
}

const SessionContext = createContext<SessionContextValue | null>(null);

function newRosterConnection(subscribePending = false) {
  return {
    subscribePending,
    seq: null as number | null,
    dirty: false,
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
  };
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const { connectionState, connectionEpoch, viewerEpoch = 0, interventionAccess, rpc, subscribe, reportSessions, isPollDeferred, methods } = useGateway();
  const { soundEnabled } = useSettings();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const hadConnectAttemptRef = useRef(false);
  const [sessionsReady, setSessionsReady] = useState(false);
  // The last list of this connection, and the one the rows on screen came from.
  const lastGoodSessionsAt = useRef<number | null>(null);
  const rowsListedAt = useRef<number | null>(null);
  const [sessionsFailure, setSessionsFailure] = useState<{ updatedAt: number | null; reason: string } | null>(null);
  // The rows outlive a dropped line, so the screen does not come apart with it. A new connection can
  // still be another viewer's: rows it has not listed are marked stale until its first list replaces
  // them, and they go at once when the operator connects or disconnects, when the gateway refuses the
  // connection, or when it comes back with other rights. Set while rendering, so no frame shows them.
  const [staleSince, setStaleSince] = useState<number | null>(null);
  const sessionsStale = staleSince !== null;
  const sessionsStaleRef = useRef(false);
  const viewer = connectionState === 'connected' || connectionState === 'reconnecting' ? viewerEpoch : null;
  const connected = connectionState === 'connected' ? connectionEpoch ?? 0 : null;
  // Statuses held over a dropped line that no frame has confirmed since. The first list decides on them.
  const heldStatusesRef = useRef(new Set<string>());
  const [agentStatus, setAgentStatus] = useState<Record<string, GranularAgentState>>({});
  const [rowsOf, setRowsOf] = useState({ viewer, connected });
  if (rowsOf.viewer !== viewer || rowsOf.connected !== connected) {
    setRowsOf({ viewer, connected });
    setSessionsReady(false);
    setSessionsFailure(null);
    if (rowsOf.viewer !== viewer) {
      setStaleSince(null);
      if (sessions.length) setSessions([]);
      if (Object.keys(agentStatus).length) setAgentStatus({});
    } else if (sessions.length && !sessionsStale) {
      setStaleSince(Date.now());
      setSessions(sessions.map(withoutViewerFields));
    }
  }
  useLayoutEffect(() => { sessionsStaleRef.current = sessionsStale; }, [sessionsStale]);
  useEffect(() => {
    rowsListedAt.current = null;
    heldStatusesRef.current = new Set();
  }, [viewer]);
  const requireListedSessions = useCallback(() => {
    if (sessionsStaleRef.current) throw new Error(SESSIONS_STALE_MESSAGE);
  }, []);
  // A listed chat opens immediately. Only the synthetic first chat (null) needs the roster.
  // Legacy gateways without a roster retain the chat fallback, not a workspace assignment.
  const [selectedSession, setCurrentSessionRaw] = useState<string | null>('');
  const [defaultSessionKey, setDefaultSessionKey] = useState<string | null>();
  const currentSession = selectedSession ?? (defaultSessionKey === undefined ? '' : defaultSessionKey ?? MAIN_SESSION_KEY);
  const agentStatusRef = useRef(agentStatus);
  const [streamedTokens, setStreamedTokens] = useState<Record<string, number>>({});
  // Per session, from its chat frames: the reply's length so far, and the characters not yet reported.
  const streamedTextRef = useRef<Record<string, { chars: number; pending: number; reportedAt: number }>>({});
  const [agentName, setAgentName] = useState('Agent');
  const [defaultAgentWorkspaceRoot, setDefaultAgentWorkspaceRoot] = useState<string | null>(null);
  const [rootIdentityNames, setRootIdentityNames] = useState<Record<string, string>>({});
  const [rootIdentityMisses, setRootIdentityMisses] = useState<Record<string, true>>({});
  // What agents.list reports, by agent id: the gateway's own view outranks a workspace file.
  const [gatewayIdentityNames, setGatewayIdentityNames] = useState<Record<string, string>>({});
  const [gatewayIdentityIcons, setGatewayIdentityIcons] = useState<Record<string, AgentIdentityIcon>>({});
  const identityAttemptedAtRef = useRef<Record<string, number>>({});
  const identityRetryAfter = useRef(0);
  const [rosterReady, setRosterReady] = useState<number | null>(null);
  // Bumped by the poll and by a refresh, so identities are re-read without waiting for a reload.
  const [identityRevision, setIdentityRevision] = useState(0);
  const [unreadSessionKeys, setUnreadSessionKeys] = useState<Map<string, ReplyMarker | undefined>>(new Map());
  const unreadSessionKeysRef = useRef(unreadSessionKeys);
  // A gateway can name the same turn differently in agent and chat events.
  const replyTurns = useRef(new Map<string, ReplyTurns>());
  const turnsFor = useCallback((key: string) => {
    let turns = replyTurns.current.get(key);
    if (!turns) {
      turns = new ReplyTurns();
      replyTurns.current.set(key, turns);
    }
    return turns;
  }, []);
  const resetRunsRef = useRef(new Map<string, string>());
  const soundEnabledRef = useRef(soundEnabled);
  const terminalPingSeenRef = useRef<Map<string, number>>(new Map());
  const doneTimeoutsRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const delayedRefreshTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const turnEndRefreshTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const missingSessionRefreshTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  // Refreshes overlap (events, the poll, spawn and delete all start one). Each takes a number when it
  // starts; one that answers after a later refresh has landed is an older snapshot and is dropped, and
  // one that started before a delete landed leaves the deleted rows out (key -> refreshes started by then).
  const deletedBeforeRefreshRef = useRef(new Map<string, number>());
  // What the operator changed on a row (its name, model, effort), with the refreshes started by then: a list
  // that was asked for before the change still has the old value, and takes the new one along.
  const changedBeforeRefreshRef = useRef(new Map<string, { startedBy: number; updates: Partial<Session> }>());
  // Sessions whose access changed, by the last refresh begun before the change ('*' when unkeyed).
  // The list read that last landed with each session, and who wants to hear of one.
  const rosterReadRef = useRef(new Map<string, number>());
  const rosterListenersRef = useRef(new Set<() => void>());
  const accessChangedBeforeRefreshRef = useRef(new Map<string, number>());
  // Removed agents, by id: a refresh that started before a removal drops every session of that agent.
  const removedAgentsBeforeRefreshRef = useRef(new Map<string, number>());
  const refreshStartedRef = useRef(0);
  const refreshLandedRef = useRef(0);
  // Each pending list remembers the old totals for turns that ended during its read.
  const refreshingRef = useRef(new Map<number, Map<string, number | undefined>>());
  const eventRefreshDue = useRef(false);
  const supportsRoster = Boolean(methods?.has('sessions.subscribe') && methods.has('sessions.list'));
  // The connection, not a gateway URL or a session key, owns this bootstrap.
  const roster = useRef(newRosterConnection());
  const currentEpoch = useRef(connectionEpoch);
  useEffect(() => { currentEpoch.current = connectionEpoch; }, [connectionEpoch]);
  // A failed read needs discovery at the next opportunity, but must never
  // trigger the immediate follow-up reserved for an event during a refresh.
  const retryDiscovery = useRef(false);
  // Resolve only after the new room has committed and its children have run
  // their effects. A zero-delay timer can fire before React mounts the chat.
  const initialRoomCommit = useRef<((committed: boolean) => void) | null>(null);
  const requestedRecent = useRef(false);
  const resumeList = useRef<(() => void) | null>(null);
  const finishOpeningHistory = useCallback(() => {
    resumeList.current?.();
    resumeList.current = null;
  }, []);
  useEffect(() => {
    if (!currentSession) return;
    initialRoomCommit.current?.(true);
    initialRoomCommit.current = null;
  }, [currentSession]);
  const invalidateRefreshes = useCallback(() => {
    finishOpeningHistory();
    initialRoomCommit.current?.(false);
    initialRoomCommit.current = null;
    refreshLandedRef.current = ++refreshStartedRef.current;
    if (eventRefreshDue.current || refreshingRef.current.size) retryDiscovery.current = true;
    refreshingRef.current.clear();
    eventRefreshDue.current = false;
    lastGoodSessionsAt.current = null;
  }, [finishOpeningHistory]);
  const [heartbeatRuns] = useState(() => new HeartbeatRuns());
  // Statuses read from a run's snapshot rather than brought by a frame (see the seeding effect),
  // and the sessions read for the run they have going, each with the token of its read and what the
  // list said of the run then: an answer whose token is no longer the session's belongs to a run that
  // ended, a connection that dropped, or a list that has moved on (a queued run that started).
  const seededKeysRef = useRef(new Set<string>());
  const seedAskedRef = useRef(new Map<string, { token: number; listed: string }>());
  const seedRetryTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const seedTokenRef = useRef(0);
  const clearAllSeedRetryTimers = useCallback(() => {
    for (const timer of seedRetryTimersRef.current.values()) {
      clearTimeout(timer);
    }
    seedRetryTimersRef.current.clear();
  }, []);
  // Bumped when a failed seed read may be asked again, so the seeding effect runs for it.
  const [seedRetries, setSeedRetries] = useState(0);

  // Derive busyState from agentStatus for backward compatibility. A failed run is over, not busy.
  const busyState = useMemo(() => {
    const result: Record<string, boolean> = {};
    for (const [key, state] of Object.entries(agentStatus)) {
      result[key] = state.status !== 'IDLE' && state.status !== 'DONE' && state.status !== 'ERROR';
    }
    return result;
  }, [agentStatus]);
  
  // Derive unreadSessions as a stable Record<string, boolean> for consumers
  const unreadSessions = useMemo(() => {
    const result: Record<string, boolean> = {};
    for (const key of unreadSessionKeys.keys()) {
      result[key] = true;
    }
    return result;
  }, [unreadSessionKeys]);

  useEffect(() => {
    agentStatusRef.current = agentStatus;
  }, [agentStatus]);

  // Clear cached excerpts at the same gateway boundary as the transcript cache.
  useEffect(() => {
    if (connectionState === 'connected' || connectionState === 'reconnecting') return;
    replyTurns.current.clear();
    if (![...unreadSessionKeysRef.current.values()].some(Boolean)) return;
    const next = new Map<string, undefined>();
    unreadSessionKeysRef.current = next;
    setUnreadSessionKeys(next);
  }, [connectionState]);

  useEffect(() => {
    soundEnabledRef.current = soundEnabled;
  }, [soundEnabled]);

  const markSessionRead = useCallback((key: string, expected?: ReplyMarker, options?: { discarded?: boolean }) => {
    if (options?.discarded) {
      replyTurns.current.delete(key);
      if (!expected) return;
    }
    if (!unreadSessionKeysRef.current.has(key)) return;
    const marker = unreadSessionKeysRef.current.get(key);
    if (expected && marker !== expected) return;
    // A replay can carry the full final as well as the completion notice. Retain no chat text.
    const turns = replyTurns.current.get(key);
    if (marker?.runId) turns?.read(marker.runId);
    const next = new Map(unreadSessionKeysRef.current);
    next.delete(key);
    // A newer reply that arrived as an empty notice while this one kept the marker is still unseen.
    const owed = options?.discarded ? undefined : turns?.takeOwed();
    if (owed) {
      next.set(key, {
        runId: owed.runIds[0], runIds: owed.runIds, received: Date.now(), preview: '', surfaced: true,
        replyAt: owed.replyAt, earliestReplyAt: owed.earliestReplyAt, endedAt: owed.endedAt,
      });
    }
    unreadSessionKeysRef.current = next;
    setUnreadSessionKeys(next);
  }, []);

  const setCurrentSession = useCallback((key: string) => {
    currentSessionRef.current = key;
    setCurrentSessionRaw(key);
    if (!unreadSessionKeysRef.current.get(key)) markSessionRead(key);
    if (key) {
      try { sessionStorage.setItem(OPEN_SESSION_STORAGE_KEY, key); } catch {
        /* ignore storage errors */
      }
    }
  }, [markSessionRead]);

  // Cron sessions read from the gateway's sessions.json, for older gateways that leave them out
  // of sessions.list. Current OpenClaw writes no such file and lists cron sessions itself; when
  // the server reports the file missing and this page has never found it, it asks again only
  // every few minutes, in case an older gateway creates the file later. A file it has read
  // before is only briefly missing (an older gateway rewriting it), so that keeps being asked
  // on every refresh.
  const hiddenStoreMissingAtRef = useRef<number | null>(null);
  const hiddenStoreSeenRef = useRef(false);
  // Only the newest answer may start or end the pause: an older "missing" landing after a newer
  // "found" must not hide the file's cron sessions for five minutes.
  const hiddenRequestSeqRef = useRef(0);
  const fetchHiddenCronSessions = useCallback(async (activeMinutes: number, limit: number): Promise<Session[]> => {
    // Once any answer has found the file, nothing pauses: that answer may have landed after a
    // newer "missing" one had already started the pause.
    const missingAt = hiddenStoreMissingAtRef.current;
    // A monotonic clock, so a system clock change cannot stretch the pause
    if (!hiddenStoreSeenRef.current && missingAt !== null && performance.now() - missingAt < HIDDEN_STORE_RECHECK_MS) return [];
    const seq = ++hiddenRequestSeqRef.current;
    const timeout = timeoutSignal(5_000);
    try {
      const params = new URLSearchParams({
        activeMinutes: String(activeMinutes),
        limit: String(limit),
      });
      const res = await fetch(`/api/sessions/hidden?${params.toString()}`, { signal: timeout.signal });
      if (!res.ok) return [];
      const data = await res.json() as { ok?: boolean; sessions?: Session[]; storeMissing?: boolean };
      if (!data.storeMissing) hiddenStoreSeenRef.current = true;
      if (seq === hiddenRequestSeqRef.current) {
        hiddenStoreMissingAtRef.current = data.storeMissing && !hiddenStoreSeenRef.current ? performance.now() : null;
      }
      return Array.isArray(data.sessions) ? data.sessions : [];
    } catch {
      return [];
    } finally {
      timeout.clear();
    }
  }, []);

  const mergeSessionLists = useCallback((primary: Session[], supplemental: Session[]): Session[] => {
    if (supplemental.length === 0) return primary;
    const merged = [...primary];
    const seen = new Set(primary.map(getSessionKey));
    for (const session of supplemental) {
      const key = getSessionKey(session);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(session);
    }
    return merged;
  }, []);

  // Fetch agent name from server-info on mount
  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch('/api/server-info', { signal: controller.signal });
        if (!res.ok) return;
        const data = await res.json() as { agentName?: string; defaultAgentWorkspaceRoot?: string | null };
        if (data.agentName) {
          setAgentName(data.agentName);
        }
        setDefaultAgentWorkspaceRoot(
          typeof data.defaultAgentWorkspaceRoot === 'string' && data.defaultAgentWorkspaceRoot.trim()
            ? data.defaultAgentWorkspaceRoot
            : null,
        );
      } catch (err) {
        if (err instanceof Error && err.name !== 'AbortError') {
          // silent fail - use default
        }
      }
    })();
    return () => controller.abort();
  }, []);
  const sessionsRef = useRef(sessions);
  
  // Identities are re-read on a timer: a rename in config or in IDENTITY.md must not need a reload.
  useEffect(() => {
    if (connectionState !== 'connected') return;
    const iv = setInterval(() => {
      if (!isPollDeferred?.()) setIdentityRevision((value) => value + 1);
    }, IDENTITY_REFRESH_MS);
    return () => clearInterval(iv);
  }, [connectionState, isPollDeferred]);

  // Gateway-scoped identity and default-room state must not leak from one gateway into the next.
  const resetIdentities = useCallback((defaultKey: null | undefined) => {
    setDefaultSessionKey(defaultKey);
    setGatewayIdentityIcons({});
    setGatewayIdentityNames({});
    setRootIdentityNames({});
    setRootIdentityMisses({});
    identityAttemptedAtRef.current = {};
    identityRetryAfter.current = 0;
  }, []);
  useEffect(() => {
    if (connectionState !== 'disconnected') return;
    resetIdentities(undefined);
    setRosterReady(null);
  }, [connectionState, resetIdentities]);
  // The connection the identities were read on. A new one is most often the same gateway coming
  // back, so they stand until it answers: without a default agent the open file and tree close.
  const identityEpochRef = useRef(connectionEpoch);

  // agents.list reports the identity the gateway itself holds. It outranks a workspace file and
  // reaches the labels without that file being fetched again.
  useEffect(() => {
    if (connectionState !== 'connected') {
      setRosterReady(null);
      return;
    }
    let cancelled = false;
    // Let missing names fall back to files even if agents.list hangs.
    const fallback = setTimeout(() => setRosterReady(identityRevision), ROSTER_WAIT_MS);
    void (async () => {
      try {
        const answer = await rpc('agents.list', {});
        const names = readAgentIdentityNames(answer);
        const icons = readAgentIdentityIcons(answer);
        if (!cancelled) {
          const reconnected = identityEpochRef.current !== connectionEpoch;
          if (reconnected) {
            identityEpochRef.current = connectionEpoch;
            // Names from workspace files may be another gateway's: read them again.
            identityAttemptedAtRef.current = {};
            identityRetryAfter.current = 0;
          }
          setDefaultSessionKey(readDefaultSessionKey(answer));
          setGatewayIdentityNames((prev) => (sameIdentityNames(prev, names) ? prev : names));
          // A new line brings new icons even when they read the same, so a picture that failed is tried again
          setGatewayIdentityIcons((prev) => (!reconnected && sameIdentityIcons(prev, icons) ? prev : icons));
        }
      } catch (err) {
        // Only the gateway's own refusal says these names are not its own. A line that dropped again
        // or a timeout says nothing, and they stand until an answer comes.
        if (!cancelled && identityEpochRef.current !== connectionEpoch && isGatewayRefusal(err)) {
          identityEpochRef.current = connectionEpoch;
          resetIdentities(null);
        } else if (!cancelled) {
          // Keep the names from the last answer; the workspace fallback still covers unknown agents.
          setDefaultSessionKey(previous => previous ?? null);
        }
      } finally {
        clearTimeout(fallback);
        if (!cancelled) setRosterReady(identityRevision);
      }
    })();
    return () => { cancelled = true; clearTimeout(fallback); };
  }, [connectionState, connectionEpoch, identityRevision, resetIdentities, rpc]);

  // Token updates and a reordered sidebar should not abort and restart file
  // requests. A root id is one colon-delimited segment of the session key.
  const identityRoots = useMemo(() => {
    const roots = new Set<string>();
    for (const row of sessions) {
      const key = getSessionKey(row);
      if (!isTopLevelAgentSessionKey(key)) continue;
      const id = getRootAgentId(key);
      if (id && id !== 'main') roots.add(id);
    }
    return [...roots].sort().join(':');
  }, [sessions]);

  // Workspace identity files are the fallback for agents the gateway does not register. A read
  // stays fresh for a while and a missing Name is retried on a bounded interval, so a placeholder
  // or an old name is never kept forever. Neither source may store template text.
  useEffect(() => {
    if (connectionState !== 'connected' || rosterReady !== identityRevision || !identityRoots) return;
    if (!sessionsReady && !sessionsFailure) return;
    const now = Date.now();
    if (now < identityRetryAfter.current) return;
    const rootAgentIds = identityRoots.split(':').filter((rootId) => {
      if (gatewayIdentityNames[rootId]) return false;
      const attemptedAt = identityAttemptedAtRef.current[rootId] ?? 0;
      const freshFor = rootIdentityNames[rootId] ? IDENTITY_FILE_TTL_MS : IDENTITY_FILE_RETRY_MS;
      return now - attemptedAt >= freshFor;
    });

    if (rootAgentIds.length === 0) return;

    const controller = new AbortController();
    void Promise.all(rootAgentIds.map(async (rootId) => {
      try {
        const params = new URLSearchParams({ agentId: rootId });
        const res = await fetchGatewayRoute(`/api/workspace/identity?${params.toString()}`, { signal: controller.signal }, workspaceFilesRouteKey(rootId));
        // The server shares this read budget across agents. Keep existing
        // labels and let the regular identity poll retry after the cooldown.
        if (res.status === 429 && !controller.signal.aborted) {
          const seconds = Number(res.headers?.get('Retry-After'));
          const wait = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : IDENTITY_FILE_RETRY_MS;
          identityRetryAfter.current = Math.max(identityRetryAfter.current, Date.now() + wait);
          return null;
        }
        // No way to read the agent's files on this gateway answers 200 with a typed body and no
        // content, which reads below as a miss, as a missing file does here.
        if (res.status === 404) {
          // A deleted identity file must clear the old label, not look like a read
          // that can be retried forever without ever becoming a miss.
          return { rootId, kind: 'miss' as const };
        }
        if (!res.ok) return null;
        const data = await res.json() as { ok?: boolean; content?: string };
        const identityName = typeof data.content === 'string' ? extractIdentityName(data.content) : null;
        if (identityName && !isPlaceholderIdentityName(identityName)) {
          return { rootId, identityName, kind: 'hit' as const };
        }
        return { rootId, kind: 'miss' as const };
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return null;
        return null;
      }
    })).then((results) => {
      if (controller.signal.aborted) return;
      const resolved = results.filter((result): result is NonNullable<typeof result> => Boolean(result));
      if (resolved.length === 0) return;
      // Only an applied read starts its retry window. A batch aborted because
      // another root was still pending must not leave discarded roots stamped.
      const attemptedAt = Date.now();
      for (const result of resolved) identityAttemptedAtRef.current[result.rootId] = attemptedAt;

      setRootIdentityMisses((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const result of resolved) {
          if (result.kind === 'hit') {
            if (!next[result.rootId]) continue;
            delete next[result.rootId];
            changed = true;
            continue;
          }
          if (next[result.rootId]) continue;
          next[result.rootId] = true;
          changed = true;
        }
        return changed ? next : prev;
      });

      setRootIdentityNames((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const result of resolved) {
          if (result.kind === 'hit') {
            if (next[result.rootId] === result.identityName) continue;
            next[result.rootId] = result.identityName;
            changed = true;
            continue;
          }
          // A file that lost its name must not leave the old label behind.
          if (next[result.rootId] === undefined) continue;
          delete next[result.rootId];
          changed = true;
        }
        return changed ? next : prev;
      });
    });

    return () => controller.abort();
  }, [connectionState, gatewayIdentityNames, identityRevision, identityRoots, rosterReady, rootIdentityMisses, rootIdentityNames, sessionsFailure, sessionsReady]);

  // A gateway name outranks a workspace file; either is dropped when it is only template text.
  const resolvedIdentityNames = useMemo(() => {
    const names = { ...rootIdentityNames };
    for (const [rootId, name] of Object.entries(gatewayIdentityNames)) {
      if (!isPlaceholderIdentityName(name)) names[rootId] = name;
    }
    return names;
  }, [gatewayIdentityNames, rootIdentityNames]);

  const displaySessions = useMemo(() => sessions.map((session) => {
    const sessionKey = getSessionKey(session);
    if (!isTopLevelAgentSessionKey(sessionKey)) return session;

    const rootId = getRootAgentId(sessionKey);
    if (!rootId) return session;

    const candidate = resolvedIdentityNames[rootId]
      ?? (rootId === 'main' ? agentName : undefined);
    const identityName = candidate && !isPlaceholderIdentityName(candidate) ? candidate : undefined;
    if (rootId !== 'main' && !identityName) {
      if (!session.identityName) return session;
      const rest = { ...session };
      delete rest.identityName;
      return rest;
    }
    if (!identityName || session.identityName === identityName) return session;
    return { ...session, identityName };
  }), [agentName, resolvedIdentityNames, sessions]);

  // Before paint, so a click on a row the screen shows never meets an older list.
  useLayoutEffect(() => {
    sessionsRef.current = displaySessions;
  }, [displaySessions]);
  
  const currentSessionRef = useRef(currentSession);
  useEffect(() => {
    currentSessionRef.current = currentSession;
  }, [currentSession]);

  const startReplyTurn = useCallback((key: string, runId: string | undefined, source: ReplySource, startedAt?: number | null) => {
    if (!runId || !isTopLevelAgentSessionKey(key)) return;
    const session = sessionsRef.current.find(row => getSessionKey(row) === key);
    const activity = Math.max(session?.updatedAt ?? 0, session?.lastActivityAt ?? 0, session?.endedAt ?? 0);
    const rowStart = source === 'chat' && session?.activeRunIds?.includes(runId) ? activeSessionStartedAt(session) : null;
    turnsFor(key).start(runId, activity, startedAt ?? rowStart ?? undefined);
  }, [turnsFor]);

  const markSessionUnread = useCallback((
    sessionKey: string, runId?: string, preview?: string, replyAt?: number,
    frame: ReplyTiming & { source: ReplySource } = { source: 'chat', replyAt },
  ) => {
    if (!sessionKey) return;
    const marks = unreadSessionKeysRef.current;
    const existing = marks.get(sessionKey);
    const now = Date.now();
    let runIds: readonly string[] | undefined;
    let earliestReplyAt: number | undefined;
    let marker: ReplyMarker | undefined;
    if (runId && isTopLevelAgentSessionKey(sessionKey)) {
      const { turn, repeated } = turnsFor(sessionKey).complete(runId, frame.source, frame, existing?.runId);
      const owns = !!existing?.runId && turn.runIds.includes(existing.runId);
      // The operator has seen this reply: a replay of it, under either of its ids, changes nothing.
      if (turn.read) {
        if (owns) markSessionRead(sessionKey, existing);
        return;
      }
      runIds = turn.runIds;
      earliestReplyAt = turn.earliestReplyAt;
      // A second notice may add a transcript id, even while the room is open.
      // Preserve the original answer and never recreate a dismissed marker.
      if (repeated && preview === undefined) {
        if (!owns || sameIds(existing!.runIds, runIds)) return;
        marker = { ...existing!, runIds };
      }
      // A late notice of an older run leaves a newer reply's marker in place. Only like is compared
      // with like on the gateway's clock: a run writes its reply before it ends, so a reply time says
      // nothing against an end time. The older reply is owed a marker of its own.
      if (!marker && existing?.runId && !owns) {
        const shown = turnsFor(sessionKey).times(existing.runId);
        const replyAt = shown.replyAt ?? existing.replyAt;
        if ((frame.replyAt !== undefined && replyAt !== undefined && frame.replyAt < replyAt)
          || (frame.endedAt !== undefined && shown.endedAt !== undefined && frame.endedAt < shown.endedAt)) {
          turnsFor(sessionKey).owe(runId);
          return;
        }
      }
    }
    if (!marker) {
      if (currentSessionRef.current === sessionKey) return;
      if (existing && !preview && (!runId || existing.runId === runId)) return;
      // An empty notice never erases the words of a reply that is still unread. It is owed a marker
      // of its own once that one is read.
      if (existing?.preview && !preview) {
        if (runId && isTopLevelAgentSessionKey(sessionKey)) turnsFor(sessionKey).owe(runId);
        return;
      }
      // A reply whose marker gives way to another, still unread, is owed one of its own.
      if (existing?.runId && existing.runId !== runId && isTopLevelAgentSessionKey(sessionKey)) {
        turnsFor(sessionKey).owe(existing.runId);
      }
      // Errors are unread notices too, but have no answer to wait for.
      if (runId || preview !== undefined) {
        marker = {
          runId, runIds, received: now, preview: preview ?? '', replyAt, earliestReplyAt,
        };
      }
    }
    const next = new Map(marks);
    next.set(sessionKey, marker);
    unreadSessionKeysRef.current = next;
    setUnreadSessionKeys(next);
  }, [markSessionRead, turnsFor]);

  const linkReplyRuns = useCallback((key: string, a: string, b: string) => {
    const turn = turnsFor(key).link(a, b);
    const existing = unreadSessionKeysRef.current.get(key);
    if (!turn || !existing?.runId || !turn.runIds.includes(existing.runId)) return;
    // Two notices counted apart were one reply: if either was read, so is it.
    if (turn.read) return markSessionRead(key, existing);
    if (sameIds(existing.runIds, turn.runIds) && existing.earliestReplyAt === turn.earliestReplyAt) return;
    const next = new Map(unreadSessionKeysRef.current);
    next.set(key, { ...existing, runIds: turn.runIds, earliestReplyAt: turn.earliestReplyAt ?? existing.earliestReplyAt });
    unreadSessionKeysRef.current = next;
    setUnreadSessionKeys(next);
  }, [markSessionRead, turnsFor]);

  const pingSession = useCallback((sessionKey: string, runId?: string) => {
    if (!sessionKey || currentSessionRef.current === sessionKey || !soundEnabledRef.current) return;
    const now = Date.now();
    const dedupeKey = runId ? `${sessionKey}:${runId}` : sessionKey;
    const lastPingAt = terminalPingSeenRef.current.get(dedupeKey);
    if (lastPingAt && now - lastPingAt < TERMINAL_PING_DEDUP_MS) return;
    terminalPingSeenRef.current.set(dedupeKey, now);
    playPing();
  }, []);

  const findDescendantSessionKeys = useCallback((sessionKey: string, sourceSessions: Session[] = sessionsRef.current) => {
    const roots = buildSessionTree(sourceSessions);
    const queue = [...roots];
    let targetNode: (typeof roots)[number] | null = null;

    while (queue.length > 0) {
      const node = queue.shift()!;
      if (node.key === sessionKey) {
        targetNode = node;
        break;
      }
      queue.push(...node.children);
    }

    if (!targetNode) return [] as string[];

    const descendants: string[] = [];
    const collectPostOrder = (node: (typeof roots)[number]) => {
      for (const child of node.children) collectPostOrder(child);
      descendants.push(node.key);
    };
    for (const child of targetNode.children) collectPostOrder(child);

    return descendants;
  }, []);

  // The gateway answered this connection, and not with a list: nothing says the rows kept are its own.
  // A line that dropped again, a timeout or a gateway that is busy says nothing, and they stand.
  const forgetStaleSessions = useCallback(() => {
    if (!sessionsStaleRef.current) return;
    rowsListedAt.current = null;
    setStaleSince(null);
    setSessions([]);
    // What a chat was doing goes with its row: a task card reads it without one.
    heldStatusesRef.current = new Set();
    setAgentStatus({});
    reportSessions?.([]);
  }, [reportSessions]);

  // Null when the gateway could not be asked, so a refresh can tell a failure from an answer.
  const fetchAuthoritativeSessions = useCallback(async (
    openListedRoom?: (rows: Session[]) => Promise<boolean> | undefined,
    trigger?: 'poll',
    bootstrap = false,
  ): Promise<{ rows: Session[]; discoveryFailed: boolean } | null> => {
    if (connectionState !== 'connected') return null;
    const connection = roster.current;
    try {
      const hidden = fetchHiddenCronSessions(24 * 60, FULL_SESSIONS_LIMIT);
      const params = { limit: FULL_SESSIONS_LIMIT };
      let res: SessionsListResponse | undefined;
      if (bootstrap) {
        // The listener is already installed. Empty params would only acknowledge.
        try {
          // Strict older gateways reject this opt-out. Fall back to list,
          // never retry the subscription with legacy full-body defaults.
          const reply = await rpc('sessions.subscribe', {
            ...params, includeMessageBodies: false,
          }) as { subscribed?: boolean; list?: SessionsListResponse };
          if (reply?.subscribed === true && Array.isArray(reply.list?.sessions)) res = reply.list;
        } catch {
          // Partial gateways may advertise the method but reject list parameters.
        }
        if (connection !== roster.current) return null;
      }
      res ??= await rpc('sessions.list', params) as SessionsListResponse;
      if (connection !== roster.current) return null;
      if (!Array.isArray(res?.sessions)) {
        forgetStaleSessions();
        return null;
      }
      const commit = openListedRoom?.(res.sessions);
      if (commit && !await commit) return null;
      const baseSessions = mergeSessionLists(res.sessions, await hidden);
      if (connection !== roster.current) return null;
      // Writes, missing-session events and explicit refreshes still discover
      // children independently, even when the gateway reports a complete page.
      // Rows of an earlier connection prove nothing about what this one should list.
      if (trigger === 'poll' && coversKnownSessions(
        res, baseSessions, sessionsStaleRef.current ? [] : sessionsRef.current, currentSessionRef.current || readStoredOpenSession(),
      )) return { rows: baseSessions, discoveryFailed: false };

      const spawnedByRoots = new Set<string>();
      for (const rootSession of getTopLevelAgentSessions(baseSessions)) {
        spawnedByRoots.add(getSessionKey(rootSession));
      }
      // A fresh OpenClaw gateway may have no rows yet. A gateway that lists
      // its own roots (e.g. Hermes) need not have an agent named main.
      if (spawnedByRoots.size === 0) spawnedByRoots.add(MAIN_SESSION_KEY);

      // Keep active child sessions visible even when the full sessions.list
      // result lags behind the recent spawn/discovery flow.
      const spawnedSessionLists = await Promise.all(
        [...spawnedByRoots].map(async (rootSessionKey) => {
          try {
            const spawnedRes = await rpc('sessions.list', { spawnedBy: rootSessionKey, limit: SESSIONS_SPAWNED_LIMIT }) as SessionsListResponse;
            return Array.isArray(spawnedRes?.sessions) ? spawnedRes.sessions : null;
          } catch (err) {
            console.debug('[SessionContext] Failed to fetch spawned sessions for root:', rootSessionKey, err);
            return null;
          }
        }),
      );

      return {
        rows: spawnedSessionLists.reduce<Session[]>(
          (acc, children) => children ? mergeSessionLists(acc, children) : acc,
          baseSessions,
        ),
        discoveryFailed: spawnedSessionLists.includes(null),
      };
    } catch (err) {
      console.debug('[SessionContext] Failed to fetch authoritative session list:', err);
      if (connection === roster.current && isGatewayRefusal(err) && !isGatewayBusy(err)) forgetStaleSessions();
      return null;
    }
  }, [connectionState, fetchHiddenCronSessions, forgetStaleSessions, mergeSessionLists, rpc]);

  // Spawn and delete fall back to the list on screen when the gateway cannot be asked.
  const listAuthoritativeSessions = useCallback(
    async () => (await fetchAuthoritativeSessions())?.rows ?? sessionsRef.current,
    [fetchAuthoritativeSessions],
  );

  // runStart: this event opens a run, so the session's tool-call count starts over.
  const setGranularStatus = useCallback((sessionKey: string, state: GranularAgentState, runStart = false) => {
    if (!sessionKey) return;
    // A frame outranks the snapshot a status was seeded from, and one held over a dropped line.
    seededKeysRef.current.delete(sessionKey);
    heldStatusesRef.current.delete(sessionKey);
    // What a run streamed counts for that run only: a run start or the end of the work starts the count
    // of its text over. The estimate itself outlives a run's end: it stands in for the total the gateway
    // has not reported yet, so it goes when a list read lands (refreshSessions), not before.
    if (runStart || !isGranularLive(state)) {
      if (!runStart && streamedTextRef.current[sessionKey] && refreshingRef.current.size) {
        // The opening list can already be on screen while child discovery is pending.
        const total = sessionsRef.current.find(row => getSessionKey(row) === sessionKey)?.totalTokens;
        for (const ended of refreshingRef.current.values()) ended.set(sessionKey, total);
      }
      delete streamedTextRef.current[sessionKey];
    }
    if (runStart) {
      setStreamedTokens(prev => {
        if (!(sessionKey in prev)) return prev;
        const next = { ...prev };
        delete next[sessionKey];
        return next;
      });
    }
    // Cancel any pending DONE→IDLE timeout for this session
    if (doneTimeoutsRef.current[sessionKey]) {
      clearTimeout(doneTimeoutsRef.current[sessionKey]);
      delete doneTimeoutsRef.current[sessionKey];
    }
    // If transitioning to DONE, schedule auto-transition to IDLE after 3s
    if (state.status === 'DONE') {
      // Mark subagent sessions as unread when they complete (unless currently viewing)
      if (isSubagentSessionKey(sessionKey)) {
        markSessionUnread(sessionKey);
      }
      doneTimeoutsRef.current[sessionKey] = setTimeout(() => {
        setAgentStatus(prev => {
          const current = prev[sessionKey];
          // Only transition if still in DONE state
          if (!current || current.status !== 'DONE') return prev;
          return { ...prev, [sessionKey]: { status: 'IDLE', since: Date.now() } };
        });
        delete doneTimeoutsRef.current[sessionKey];
      }, 3000);
    }
    setAgentStatus(prev => {
      // Skip the update when nothing the row shows changed. A tool start always changes the call
      // count, so a second call to the same tool, and its description, still reaches the row.
      const next = nextGranularState(prev[sessionKey], state, runStart);
      return next ? { ...prev, [sessionKey]: next } : prev;
    });
  }, [markSessionUnread]);

  // The gateway moves a session's token total only when a turn ends, so a writing agent's count would
  // stand still. Its text is the other measure: each chat delta's growth in characters, at about four to
  // a token, is added up and reported at most every STREAM_REPORT_MS (the pill reads a rate off reports
  // that far apart, and one state change per frame would re-render the app that often).
  const countStreamedText = useCallback((sessionKey: string, payload: ChatEventPayload) => {
    const now = Date.now();
    const seen = streamedTextRef.current[sessionKey] ?? { chars: 0, pending: 0, reportedAt: now };
    const chars = replyLength(payload, seen.chars);
    if (chars === null) return;
    seen.pending += Math.max(0, chars - seen.chars);
    seen.chars = chars;
    streamedTextRef.current[sessionKey] = seen;
    const tokens = Math.floor(seen.pending / CHARS_PER_TOKEN);
    if (tokens === 0 || now - seen.reportedAt < STREAM_REPORT_MS) return;
    seen.pending -= tokens * CHARS_PER_TOKEN;
    seen.reportedAt = now;
    setStreamedTokens(prev => ({ ...prev, [sessionKey]: (prev[sessionKey] ?? 0) + tokens }));
  }, []);

  const refreshSessions = useCallback(async (trigger?: 'poll'): Promise<void> => {
    if (!mountedRef.current || connectionState !== 'connected') return;
    eventRefreshDue.current = false;
    roster.current.dirty = false;
    clearTimeout(roster.current.timer);
    roster.current.timer = undefined;
    const refreshId = ++refreshStartedRef.current;
    const endedDuringRead = new Map<string, number | undefined>();
    refreshingRef.current.set(refreshId, endedDuringRead);
    try {
      const initial = () => mountedRef.current && refreshId === refreshStartedRef.current
        && lastGoodSessionsAt.current === null && !deletedBeforeRefreshRef.current.size
        && !removedAgentsBeforeRefreshRef.current.size;
      let fullListArrived = false;
      let opening: Promise<boolean> | undefined;
      const openRoom = (rows: Session[], recent: boolean) => {
        if (!initial() || currentSessionRef.current) return;
        const preferred = readStoredOpenSession();
        const key = openableSessionKey(rows, preferred);
        // Only a confirmed preference or the highest-priority main room can win
        // from a partial list. Another root could sort ahead of any other choice.
        if (!key || (preferred && key !== preferred) || (recent && !preferred && key !== MAIN_SESSION_KEY)) return;
        opening = new Promise<boolean>(resolve => {
          initialRoomCommit.current = resolve;
          setSessions(rows);
          setCurrentSession(key);
        });
      };

      // The full list can overtake history even when sent second. Give the
      // opening chat a bounded head start. Only the full list decides readiness.
      const bootstrap = roster.current.subscribePending;
      roster.current.subscribePending = false;
      if (!supportsRoster && !requestedRecent.current && methods?.has('sessions.list') && !currentSessionRef.current && initial()) {
        requestedRecent.current = true;
        let deadline: ReturnType<typeof setTimeout> | undefined;
        const startDeadline = (timeoutMs: number) => {
          clearTimeout(deadline);
          deadline = setTimeout(finishOpeningHistory, timeoutMs);
        };
        void rpc('sessions.list', { limit: RECENT_SESSIONS_LIMIT }).then((result) => {
          const page = result as SessionsListResponse | null;
          const rows = page?.sessions;
          if (!fullListArrived && refreshingRef.current.has(refreshId) && Array.isArray(rows)) openRoom(rows, true);
          // No confirmed room, or the whole list fits in the preview.
          if (!opening || page?.hasMore === false) finishOpeningHistory();
          // A slow preview can use almost the entire first timeout. Give
          // history a fresh window only if the full list is still waiting.
          else if (resumeList.current) startDeadline(OPENING_HISTORY_TIMEOUT_MS);
        }).catch(finishOpeningHistory);
        if (methods.has('chat.history')) {
          await new Promise<void>(resolve => {
            startDeadline(PREVIEW_TIMEOUT_MS);
            resumeList.current = () => { clearTimeout(deadline); resolve(); };
          });
          if (!mountedRef.current || refreshId !== refreshStartedRef.current) return;
        }
      }
      const answer = await fetchAuthoritativeSessions(rows => {
        fullListArrived = true;
        if (opening && initial()) setSessions(rows);
        else openRoom(rows, false);
        return opening;
      }, trigger, bootstrap);
      if (!mountedRef.current || refreshId <= refreshLandedRef.current) return;
      if (refreshId === refreshStartedRef.current) retryDiscovery.current = !answer || answer.discoveryFailed;
      if (!answer) {
        if (refreshId === refreshStartedRef.current) setSessionsFailure({ updatedAt: rowsListedAt.current, reason: '' });
        return;
      }
      refreshLandedRef.current = refreshId;
      lastGoodSessionsAt.current = rowsListedAt.current = Date.now();
      setSessionsFailure(null);
      setSessionsReady(true);
      // The first list after a drop is the new connection's word on every row: none of an earlier one
      // stays, not even a field the comparison below does not look at.
      const replacesStale = sessionsStaleRef.current;
      setStaleSince(null);
      // Runs may have ended, started or failed while the line was down. A status only the old connection
      // vouched for goes with its rows, and the new row (or a read of its run) says what is going on.
      const held = heldStatusesRef.current;
      heldStatusesRef.current = new Set();
      const statuses = { ...agentStatusRef.current };
      for (const key of held) delete statuses[key];
      if (held.size) {
        setAgentStatus(prev => {
          const next = { ...prev };
          for (const key of held) delete next[key];
          return next;
        });
      }
      const deletedBefore = deletedBeforeRefreshRef.current;
      const removedAgentsBefore = removedAgentsBeforeRefreshRef.current;
      const changedBefore = changedBeforeRefreshRef.current;
      // Rows read after an access change are new evidence, even when no listed field moved: hand them
      // out as new objects, so guards voided by the change (useIntervention) see a newer row.
      const accessChanged = accessChangedBeforeRefreshRef.current;
      const renewed = new Set([...accessChanged].filter(([, startedBy]) => startedBy < refreshId).map(([key]) => key));
      for (const key of renewed) accessChanged.delete(key);
      const newSessions = answer.rows.filter((session) => {
        const key = getSessionKey(session);
        const agentId = getSessionAgentId(key);
        return refreshId > (deletedBefore.get(key) ?? 0)
          && refreshId > ((agentId && removedAgentsBefore.get(agentId)) || 0);
      }).map((session) => {
        const change = changedBefore.get(getSessionKey(session));
        return change && refreshId <= change.startedBy ? { ...session, ...change.updates } : session;
      });
      reportSessions?.(newSessions);
      for (const row of newSessions) rosterReadRef.current.set(getSessionKey(row), refreshId);
      for (const [key, startedBy] of deletedBefore) {
        if (startedBy <= refreshId) deletedBefore.delete(key);
      }
      for (const [agentId, startedBy] of removedAgentsBefore) {
        if (startedBy <= refreshId) removedAgentsBefore.delete(agentId);
      }
      for (const [key, { startedBy }] of changedBefore) {
        if (startedBy <= refreshId) changedBefore.delete(key);
      }
      // Until a chat is open, the one this tab had open before a reload is preferred, if the list has it.
      const preferredSession = currentSessionRef.current || readStoredOpenSession();
      const nextCurrentSession = openableSessionKey(newSessions, preferredSession);

      // This answer carries the totals an estimate stood in for, so a session that is not writing drops
      // its estimate (after a reconnect too, where no last frame came). One still writing keeps it.
      setStreamedTokens(prev => {
        let next = prev;
        for (const key of Object.keys(prev)) {
          const row = newSessions.find((session) => getSessionKey(session) === key);
          if (row && isSessionLive(row, undefined, statuses)) continue;
          // An older snapshot still showing the pre-turn total cannot replace the estimate.
          if (row && endedDuringRead.has(key) && row.totalTokens === endedDuringRead.get(key)) continue;
          if (next === prev) next = { ...prev };
          delete next[key];
        }
        return next;
      });

      // Smart diffing: preserve object references for unchanged sessions.
      // This prevents unnecessary re-renders in child components.
      setSessions(prev => {
        // Fast path: if lengths differ, structure changed
        if (replacesStale || prev.length !== newSessions.length) return newSessions;
        
        // Create lookup for efficient comparison
        const prevMap = new Map(prev.map(s => [getSessionKey(s), s]));
        
        let hasChanges = false;
        const merged = newSessions.map(newSession => {
          const key = getSessionKey(newSession);
          const existing = prevMap.get(key);
          
          // If session doesn't exist in prev, it's new
          if (!existing) {
            hasChanges = true;
            return newSession;
          }
          
          const changed = DIFFED_SESSION_FIELDS.some((field) => existing[field] !== newSession[field])
            || !sameStrings(existing.activeRunIds, newSession.activeRunIds)
            || existing.agentStatus?.note !== newSession.agentStatus?.note
            || existing.agentStatus?.attention !== newSession.agentStatus?.attention
            || existing.agentStatus?.expiresAt !== newSession.agentStatus?.expiresAt
            || !sameThinkingLevels(existing.thinkingLevels, newSession.thinkingLevels)
            || !sameStrings(existing.thinkingOptions, newSession.thinkingOptions);
          
          if (changed || renewed.has(key) || renewed.has('*')) {
            hasChanges = true;
            return newSession;
          }
          
          // No change - keep the existing reference
          return existing;
        });
        
        // If nothing changed, return the same array reference
        return hasChanges ? merged : prev;
      });
      if (nextCurrentSession === null) setCurrentSessionRaw(null);
      else setCurrentSession(nextCurrentSession);
      for (const listener of [...rosterListenersRef.current]) listener();
    } catch (err) {
      console.debug('[SessionContext] Failed to refresh sessions:', err);
      if (mountedRef.current && refreshId === refreshStartedRef.current) {
        setSessionsFailure({ updatedAt: rowsListedAt.current, reason: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      refreshingRef.current.delete(refreshId);
      if (mountedRef.current && refreshId >= refreshLandedRef.current) {
        setSessionsLoading(false);
      }
      if ((eventRefreshDue.current || roster.current.dirty) && refreshingRef.current.size === 0) {
        void refreshSessionsRef.current('poll');
      }
    }
  }, [connectionState, fetchAuthoritativeSessions, finishOpeningHistory, methods, reportSessions, rpc, setCurrentSession, supportsRoster]);

  const refreshSessionsRef = useRef(refreshSessions);
  // Coalesce scheduled reads only. A manual refresh after a write must be
  // allowed to take a newer snapshot even if an earlier read is in flight.
  refreshSessionsRef.current = async (trigger) => {
    if (refreshingRef.current.size > 0 || isPollDeferred?.()) return;
    if ((typeof document !== 'undefined' && document.visibilityState === 'hidden') || !readOnlineStatus()) return;
    // Only an accepted refresh clears the pending event. The first poll
    // after gateway backoff must still look for children independently.
    await refreshSessions(eventRefreshDue.current || retryDiscovery.current ? undefined : trigger);
  };

  // A snapshot already in flight can predate a new child or a turn's final
  // totals. Keep one follow-up for these events without queuing ordinary polls.
  const refreshAfterEvent = useCallback(() => {
    eventRefreshDue.current = true;
    void refreshSessionsRef.current();
  }, []);

  // Update session in list from WebSocket event data
  const updateSessionFromEvent = useCallback((sessionKey: string, updates: Partial<Session>) => {
    setSessions(prev => {
      const idx = prev.findIndex(s => getSessionKey(s) === sessionKey);
      if (idx === -1) {
        // New session appeared that we don't have - schedule a refresh
        // Use setTimeout to avoid calling during render
        if (missingSessionRefreshTimeoutRef.current === null) {
          missingSessionRefreshTimeoutRef.current = setTimeout(() => {
            missingSessionRefreshTimeoutRef.current = null;
            refreshAfterEvent();
          }, 100);
        }
        return prev;
      }
      
      // Check if the update actually changes anything
      const existing = prev[idx];
      const hasChanges = Object.entries(updates).some(
        ([key, value]) => existing[key as keyof Session] !== value
      );
      
      // If nothing changed, return the same array reference
      if (!hasChanges) return prev;
      
      // Update only the changed session, preserving other references
      return prev.map((s, i) => {
        if (i !== idx) return s;
        return { ...s, ...updates, lastActivity: Date.now() };
      });
    });
  }, [refreshAfterEvent]);

  /** A change the operator made and the gateway took. */
  const updateSession = useCallback((sessionKey: string, updates: Partial<Session>) => {
    const before = changedBeforeRefreshRef.current.get(sessionKey)?.updates;
    changedBeforeRefreshRef.current.set(sessionKey, { startedBy: refreshStartedRef.current, updates: { ...before, ...updates } });
    updateSessionFromEvent(sessionKey, updates);
  }, [updateSessionFromEvent]);

  // Extract session updates (state + token data) from a typed agent event payload
  const extractSessionUpdates = useCallback((state: string | undefined, payload: AgentEventPayload | ChatEventPayload): Partial<Session> => {
    const updates: Partial<Session> = {};
    if (state) updates.state = state;
    if ('totalTokens' in payload && typeof payload.totalTokens === 'number') updates.totalTokens = payload.totalTokens;
    if ('contextTokens' in payload && typeof payload.contextTokens === 'number') updates.contextTokens = payload.contextTokens;
    return updates;
  }, []);

  const scheduleDelayedRefresh = useCallback(() => {
    if (delayedRefreshTimeoutRef.current) {
      clearTimeout(delayedRefreshTimeoutRef.current);
    }
    delayedRefreshTimeoutRef.current = setTimeout(() => {
      delayedRefreshTimeoutRef.current = null;
      refreshAfterEvent();
    }, 1500);
  }, [refreshAfterEvent]);

  // A turn's lifecycle end and its chat final land together, and agents often finish close together:
  // one read for all of them a moment later, then the delayed one for token totals that come late.
  const scheduleTurnEndRefresh = useCallback(() => {
    if (turnEndRefreshTimeoutRef.current === null) {
      turnEndRefreshTimeoutRef.current = setTimeout(() => {
        turnEndRefreshTimeoutRef.current = null;
        void refreshSessionsRef.current();
      }, TURN_END_REFRESH_MS);
    }
    scheduleDelayedRefresh();
  }, [scheduleDelayedRefresh]);

  // Subscribe to gateway events for granular status tracking + session state sync
  useEffect(() => {
    const unsub = subscribe((msg: GatewayEvent) => {
      const evt = msg.event;
      const p = (msg.payload || {}) as EventPayload;

      if (evt === 'sessions.changed' && changesAccess(msg.payload)) {
        const changed = (msg.payload as { sessionKey?: unknown } | undefined)?.sessionKey;
        accessChangedBeforeRefreshRef.current.set(typeof changed === 'string' && changed ? changed : '*', refreshStartedRef.current);
      }

      // A heartbeat is not work to show: it leaves the session dark.
      const beat = heartbeatRuns.observe(msg);
      if (beat) {
        // A page opened mid-heartbeat cannot tell it from the snapshot, so a status seeded on the
        // session was the heartbeat's: it goes with the first frame that says so.
        const key = beat.sessionKey;
        if (key && seededKeysRef.current.delete(key)) {
          setAgentStatus((prev) => {
            if (!(key in prev)) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
        }
        return;
      }

      // The gateway names one run in its chat events (the client's run id) and in its agent events
      // (its own) and links them in its lifecycle snapshots. That link is the only proof that two
      // completions are one reply.
      if (evt === 'sessions.changed') {
        const change = msg.payload as { sessionKey?: unknown; runId?: unknown; clientRunId?: unknown } | undefined;
        const key = change?.sessionKey;
        if (typeof key === 'string' && isTopLevelAgentSessionKey(key) && typeof change?.runId === 'string' && change.runId
          && typeof change.clientRunId === 'string' && change.clientRunId && change.runId !== change.clientRunId) {
          linkReplyRuns(key, change.runId, change.clientRunId);
        }
      }

      // Session granular status tracking + state sync from agent/chat events
      if ((evt === 'agent' || evt === 'chat') && p.sessionKey) {
        const sk = p.sessionKey;
        const runId = eventRunId(p);
        const resetRoom = runId && resetRunsRef.current.get(runId);
        if (resetRoom && isFrameOfRoom(sk, resetRoom)) return;
        const typedPayload = evt === 'agent'
          ? (msg.payload || {}) as AgentEventPayload
          : (msg.payload || {}) as ChatEventPayload;

        // A failing model provider: the run waits, and the row says so until its next real frame. The
        // gateway clears its preview with an empty text frame before it asks again, which is no writing.
        const retry = readRunRetry(msg);
        const noText = carriesNoText(msg);
        if (retry) {
          setGranularStatus(sk, { status: 'THINKING', retry, since: Date.now() });
        } else if (!noText) {
          setAgentStatus(prev => {
            if (!prev[sk]?.retry) return prev;
            const rest = { ...prev[sk] };
            delete rest.retry;
            return { ...prev, [sk]: rest };
          });
        }

        // Handle lifecycle events from CLI agents (Codex, Claude Code CLI)
        if (evt === 'agent') {
          const ap = typedPayload as AgentEventPayload;

          if (ap.stream === 'lifecycle') {
            const phase = (ap.data as Record<string, unknown> | undefined)?.phase;
            if (phase === 'start') {
              startReplyTurn(sk, runId, 'lifecycle', extractLifecycleStartedAt(ap.data));
              setGranularStatus(sk, { status: 'THINKING', since: Date.now() }, true);
            } else if (phase === 'end') {
              setGranularStatus(sk, { status: 'DONE', since: Date.now() });
              if (isTopLevelAgentSessionKey(sk)) {
                const endedAt = (ap.data as Record<string, unknown> | undefined)?.endedAt;
                markSessionUnread(sk, runId, undefined, undefined, {
                  source: 'lifecycle',
                  startedAt: extractLifecycleStartedAt(ap.data) ?? undefined,
                  endedAt: typeof endedAt === 'number' && Number.isFinite(endedAt) ? endedAt : undefined,
                });
                pingSession(sk, eventRunId(ap));
              }
              scheduleTurnEndRefresh();
            } else if (phase === 'error') {
              replyTurns.current.get(sk)?.cancel(runId);
              setGranularStatus(sk, { status: 'ERROR', since: Date.now() });
              if (isTopLevelAgentSessionKey(sk)) {
                markSessionUnread(sk);
                pingSession(sk, eventRunId(ap));
              }
              scheduleTurnEndRefresh();
            }
          } else if (ap.stream === 'tool' && ap.data) {
            if (ap.data.phase === 'start' && ap.data.name) {
              setGranularStatus(sk, {
                status: 'THINKING',
                toolName: ap.data.name,
                // The words the open chat's live line uses, so the list, the Desk and the chat agree
                toolDescription: explainToolUse(ap.data.name, ap.data.args),
                toolCall: describeToolUse(ap.data.name, ap.data.args ?? {}) ?? undefined,
                since: Date.now(),
              });
            } else if (ap.data.phase === 'result') {
              setGranularStatus(sk, { status: 'THINKING', since: Date.now() });
            }
          } else if (ap.stream === 'assistant' && !noText) {
            setGranularStatus(sk, { status: 'STREAMING', since: Date.now() });
          }
        }

        // Handle chat events
        if (evt === 'chat') {
          const cp = typedPayload as ChatEventPayload;
          const state = cp.state || '';

          if (state === 'started' || state === 'status') startReplyTurn(sk, runId, 'chat', extractLifecycleStartedAt(cp));
          if (state === 'aborted' || state === 'error') replyTurns.current.get(sk)?.cancel(runId);
          if (state === 'started') {
            setGranularStatus(sk, { status: 'THINKING', since: Date.now() }, true);
          } else if (state === 'delta' && !noText) {
            setGranularStatus(sk, { status: 'STREAMING', since: Date.now() });
            countStreamedText(sk, cp);
          } else if (state === 'final') {
            setGranularStatus(sk, { status: 'DONE', since: Date.now() });
            if (isTopLevelAgentSessionKey(sk)) {
              const message = typeof cp.message === 'object' ? cp.message : cp.messages?.at(-1);
              const timestamp = message?.timestamp ?? message?.createdAt ?? message?.ts;
              markSessionUnread(sk, runId, undefined, undefined, {
                source: 'chat',
                replyAt: timestamp ? new Date(timestamp).getTime() : undefined,
              });
              pingSession(sk, eventRunId(cp));
            }
            scheduleTurnEndRefresh();
          } else if (state === 'error') {
            setGranularStatus(sk, { status: 'ERROR', since: Date.now() });
            if (isTopLevelAgentSessionKey(sk)) {
              markSessionUnread(sk);
              pingSession(sk, eventRunId(cp));
            }
          } else if (state === 'aborted') {
            setGranularStatus(sk, { status: 'IDLE', since: Date.now() });
          }
        }

        // Also handle legacy state strings for backward compatibility
        const state = evt === 'agent'
          ? ((typedPayload as AgentEventPayload).state || (typedPayload as AgentEventPayload).agentState || '')
          : ((typedPayload as ChatEventPayload).state || '');

        // Map legacy state strings to granular status (only if not already handled above)
        if (evt === 'agent' && !(typedPayload as AgentEventPayload).stream) {
          if (BUSY_STATES.has(state)) {
            setGranularStatus(sk, { status: 'THINKING', since: Date.now() });
          } else if (IDLE_STATES.has(state)) {
            if (state === 'error') {
              setGranularStatus(sk, { status: 'ERROR', since: Date.now() });
            } else if (state === 'aborted') {
              setGranularStatus(sk, { status: 'IDLE', since: Date.now() });
            } else {
              setGranularStatus(sk, { status: 'DONE', since: Date.now() });
            }
            if (state === 'final' || state === 'done' || state === 'completed') {
              scheduleTurnEndRefresh();
            }
          }
        }

        const updates = extractSessionUpdates(state || undefined, typedPayload);
        if (Object.keys(updates).length > 0) {
          updateSessionFromEvent(sk, updates);
        }
      }
    });

    return () => {
      unsub();
    };
  }, [subscribe, setGranularStatus, countStreamedText, markSessionUnread, startReplyTurn, linkReplyRuns, pingSession, updateSessionFromEvent, extractSessionUpdates, scheduleTurnEndRefresh, heartbeatRuns]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const key of Object.keys(doneTimeoutsRef.current)) {
        clearTimeout(doneTimeoutsRef.current[key]);
      }
      doneTimeoutsRef.current = {};
      clearAllSeedRetryTimers();
      if (delayedRefreshTimeoutRef.current) {
        clearTimeout(delayedRefreshTimeoutRef.current);
        delayedRefreshTimeoutRef.current = null;
      }
      if (missingSessionRefreshTimeoutRef.current) {
        clearTimeout(missingSessionRefreshTimeoutRef.current);
        missingSessionRefreshTimeoutRef.current = null;
      }
      if (turnEndRefreshTimeoutRef.current) {
        clearTimeout(turnEndRefreshTimeoutRef.current);
        turnEndRefreshTimeoutRef.current = null;
      }
    };
  }, [clearAllSeedRetryTimers]);

  // A reconnect may have missed lifecycle events, so the granular statuses held across the gap
  // are suspect: a retained DONE could hide a run that started while we were away, and a retained
  // THINKING could keep a pane lit for a run that ended. They stand with the rows they belong to, as
  // the last thing known, until the new connection's first list drops every one no frame has set again.
  const wasConnectedRef = useRef(false);
  useEffect(() => {
    // A seed read answering after the statuses are dropped would bring back the state they had.
    seedAskedRef.current.clear();
    seededKeysRef.current.clear();
    clearAllSeedRetryTimers();
    if (connectionState !== 'connected') return;
    if (wasConnectedRef.current) {
      heldStatusesRef.current = new Set(Object.keys(agentStatusRef.current));
      // A heartbeat whose end was lost in the gap would read as under way and keep its session
      // from being seeded; the frames that follow say again what is running.
      heartbeatRuns.settle();
    }
    wasConnectedRef.current = true;
  }, [connectionState, heartbeatRuns, clearAllSeedRetryTimers]);

  // A session the gateway lists as running but no frame has reached since the page loaded or the
  // connection came back has no status, so its pane cannot say whether it thinks, writes or runs a
  // tool until the next frame: a long call or a long think would sit still. Read its run once and
  // start from the snapshot; any frame replaces that. Crons keep the plain live pane (their frames
  // come under the run's own key), so they are not read.
  useEffect(() => {
    if (connectionState !== 'connected' || !sessionsReady) return;
    // Each running session with what the list says of its run: it is read again when that changes.
    const running = new Map<string, string>();
    for (const session of sessions) {
      const key = getSessionKey(session);
      if (key && !isCronSessionKey(key) && !isCronRunSessionKey(key) && isSessionLive(session)) {
        running.set(key, `${session.status ?? ''}|${session.startedAt ?? ''}`);
      }
    }
    for (const key of seedAskedRef.current.keys()) {
      if (!running.has(key)) {
        seedAskedRef.current.delete(key);
        const timer = seedRetryTimersRef.current.get(key);
        if (timer) {
          clearTimeout(timer);
          seedRetryTimersRef.current.delete(key);
        }
      }
    }
    // A seeded status whose run the gateway no longer lists as going: no frame came to end it.
    const ended = [...seededKeysRef.current].filter((key) => !running.has(key));
    if (ended.length > 0) {
      for (const key of ended) seededKeysRef.current.delete(key);
      setAgentStatus((prev) => {
        if (!ended.some((key) => key in prev)) return prev;
        const next = { ...prev };
        for (const key of ended) delete next[key];
        return next;
      });
    }
    if (gatewayLacks(methods, 'chat.history')) return;
    if ((typeof document !== 'undefined' && document.visibilityState === 'hidden') || !readOnlineStatus() || isPollDeferred?.()) {
      return;
    }
    for (const [key, listed] of running) {
      if (agentStatus[key] || seedAskedRef.current.get(key)?.listed === listed) continue;
      const existingTimer = seedRetryTimersRef.current.get(key);
      if (existingTimer) {
        clearTimeout(existingTimer);
        seedRetryTimersRef.current.delete(key);
      }
      const token = ++seedTokenRef.current;
      seedAskedRef.current.set(key, { token, listed });
      const current = () => mountedRef.current && seedAskedRef.current.get(key)?.token === token;
      // Only the run snapshot is used here. Do not download ten tool outputs per busy room.
      rpc('chat.history', { sessionKey: key, limit: 1 })
        .then((res) => {
          if (!current()) return;
          const seed = seededRunStatus(res as ChatHistoryResponse);
          if (!seed || (seed.runId && heartbeatRuns.isHeartbeat(seed.runId)) || heartbeatRuns.running(key)) return;
          setAgentStatus((prev) => {
            if (prev[key]) return prev;
            seededKeysRef.current.add(key);
            return { ...prev, [key]: seed.status };
          });
        })
        .catch((err) => {
          if (!current()) return;
          if (gatewayLacks(methods, 'chat.history')) return;
          if (isGatewayRefusal(err) && !isGatewayBusy(err)) return;
          const delay = isGatewayBusy(err) && err.retryAfterMs !== undefined
            ? Math.max(QUIET_RUN_POLL_MS, err.retryAfterMs)
            : QUIET_RUN_POLL_MS;
          const prevTimer = seedRetryTimersRef.current.get(key);
          if (prevTimer) clearTimeout(prevTimer);
          // A transient failure (busy gateway, lost request) is asked again a little later, not on
          // every frame: a long call or think would otherwise stay still to its end.
          const timer = setTimeout(() => {
            seedRetryTimersRef.current.delete(key);
            if (!current()) return;
            seedAskedRef.current.delete(key);
            if ((typeof document !== 'undefined' && document.visibilityState === 'hidden') || !readOnlineStatus() || isPollDeferred?.()) {
              return;
            }
            setSeedRetries((count) => count + 1);
          }, delay);
          seedRetryTimersRef.current.set(key, timer);
        });
    }
  }, [agentStatus, connectionState, heartbeatRuns, isPollDeferred, methods, rpc, seedRetries, sessions, sessionsReady]);

  // Clear initial loading state if the initial WS connect fails so consumers do not spin forever.
  useEffect(() => {
    if (connectionState === 'connecting' || connectionState === 'connected') {
      hadConnectAttemptRef.current = true;
      return;
    }
    if (hadConnectAttemptRef.current && (connectionState === 'disconnected' || connectionState === 'reconnecting')) {
      setSessionsLoading(false);
    }
  }, [connectionState]);

  const subscribeRoster = supportsRoster ? subscribe : null;
  // Poll sessions when connected, visible and online (reduced to 30s - WebSocket events provide real-time updates)
  useEffect(() => {
    if (connectionState !== 'connected') return;
    const connection = newRosterConnection(supportsRoster);
    roster.current = connection;
    // Register before bootstrap: the gateway enables events before it reads
    // the snapshot. Ignore late deliveries from a superseded socket.
    const unsubscribeRoster = subscribeRoster?.((msg: GatewayEvent) => {
      if (connection !== roster.current) return;
      const gap = hasSeqGap(connection.seq, msg.seq);
      connection.seq = updateHighestSeq(connection.seq, msg.seq);
      if (!gap && msg.event !== 'sessions.changed') return;
      // Deltas can be keyless or for an older incarnation. Only replace facts
      // from a snapshot. In-flight reads drain one dirty bit in finally.
      connection.dirty = true;
      if (refreshingRef.current.size || connection.timer !== undefined) return;
      connection.timer = setTimeout(() => {
        connection.timer = undefined;
        if (connection === roster.current) void refreshSessionsRef.current('poll');
      }, 75);
    });
    let iv: ReturnType<typeof setInterval> | null = null;
    let paused = false;

    const isVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';
    const canPoll = () => isVisible() && readOnlineStatus();

    const stop = () => {
      if (iv !== null) {
        clearInterval(iv);
        iv = null;
      }
      paused = true;
    };

    const start = () => {
      if (iv !== null) return;
      if (paused && refreshingRef.current.size) connection.dirty = true;
      paused = false;
      void refreshSessionsRef.current('poll');
      // Polling is now just a fallback for catching missed updates
      iv = setInterval(() => {
        void refreshSessionsRef.current('poll');
      }, 30000);
    };

    if (!canPoll()) paused = true;
    else if (supportsRoster) {
      // Let the listener fan-out mount and StrictMode discard its trial effect
      // before sending a connection-scoped RPC that cannot be cancelled.
      void Promise.resolve().then(() => {
        if (connection === roster.current && canPoll()) start();
      });
    } else start();

    const onVisibility = () => {
      if (!isVisible()) {
        stop();
      } else if (paused && canPoll()) {
        start();
      }
    };
    const unsubscribeOnline = subscribeToOnlineStatus((online) => {
      if (!online) {
        stop();
      } else if (paused && canPoll()) {
        start();
      }
    });
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      unsubscribeOnline();
      unsubscribeRoster?.();
      if (iv !== null) clearInterval(iv);
      // A read from the previous gateway must never populate this connection.
      clearTimeout(connection.timer);
      roster.current = newRosterConnection();
      invalidateRefreshes();
    };
  }, [connectionState, connectionEpoch, supportsRoster, subscribeRoster, invalidateRefreshes]);

  // Drops sessions the gateway no longer has: their rows, pins and unread marks, and the current
  // session when it was one of them.
  const forgetDeletedSessions = useCallback((deletedKeys: string[]) => {
    if (deletedKeys.length === 0) return;
    noteDeletedChats(deletedKeys);
    // A refresh still in flight may hold a snapshot from before these deletes and would bring the rows back.
    for (const key of deletedKeys) deletedBeforeRefreshRef.current.set(key, refreshStartedRef.current);
    const shouldReplaceCurrent = deletedKeys.includes(currentSessionRef.current);
    const remaining = sessionsRef.current.filter(s => !deletedKeys.includes(getSessionKey(s)));
    setSessions(prev => prev.filter(s => !deletedKeys.includes(getSessionKey(s))));
    // A deleted session's status goes too: a key can come back (an agent re-created with the same
    // id) and must not show the old run.
    for (const key of deletedKeys) {
      if (doneTimeoutsRef.current[key]) {
        clearTimeout(doneTimeoutsRef.current[key]);
        delete doneTimeoutsRef.current[key];
      }
    }
    setAgentStatus(prev => {
      if (!deletedKeys.some((key) => key in prev)) return prev;
      const next = { ...prev };
      for (const key of deletedKeys) delete next[key];
      return next;
    });
    // A deleted session's pin goes with it; pins of sessions merely missing from a refresh stay.
    unpinSessions(deletedKeys);
    for (const key of deletedKeys) replyTurns.current.delete(key);
    if (unreadSessionKeysRef.current.size > 0) {
      const next = new Map(unreadSessionKeysRef.current);
      for (const key of deletedKeys) next.delete(key);
      unreadSessionKeysRef.current = next;
      setUnreadSessionKeys(next);
    }
    if (shouldReplaceCurrent) {
      // Stay on a chat that is still listed (the same agent's, when it has one), so the open
      // workspace and its unsaved files do not switch agents without the switch guard. An empty
      // list falls back to the default agent's main chat, so a message there creates it, unless
      // that chat is among the deleted (the main agent removed with its chats): then nothing is
      // open until the next list picks a chat, never a chat that was just deleted.
      const currentAgent = getRootAgentId(currentSessionRef.current);
      const sameAgent = currentAgent
        ? remaining.filter(session => getRootAgentId(getSessionKey(session)) === currentAgent)
        : [];
      const fallback = pickDefaultSessionKey(sameAgent) || pickDefaultSessionKey(remaining) || (defaultSessionKey ?? MAIN_SESSION_KEY);
      setCurrentSession(deletedKeys.includes(fallback) ? pickDefaultSessionKey(remaining) : fallback);
    }
  }, [defaultSessionKey, setCurrentSession]);

  const deleteSession = useCallback(async (sessionKey: string) => {
    requireListedSessions();
    const connection = roster.current;
    if (currentEpoch.current !== connectionEpoch) throw new Error('Connection changed. Confirm deletion again.');
    const guarded = (interventionAccess?.guarded ?? sessions.some(row => Boolean(row.sessionId))) ||
      sessions.some(row => Array.isArray(row.activeRunIds));
    const snapshot = guarded ? await fetchAuthoritativeSessions() : null;
    const stale = () => new Error('Conversation changed. Refresh and confirm deletion again.');
    if (guarded && (!snapshot || snapshot.discoveryFailed || connection !== roster.current)) throw stale();
    const authoritativeSessions = snapshot?.rows ?? await listAuthoritativeSessions();
    const descendants = findDescendantSessionKeys(sessionKey, authoritativeSessions);
    const keysToDelete = [...descendants, sessionKey];
    // The target is deleted last, so a gateway refusal would only arrive after every child is gone.
    const refusal = getSessionDeleteRefusal(keysToDelete);
    if (refusal) throw new Error(refusal);

    // Validate the entire confirmation before removing the first child.
    const observed = new Map(sessions.map(row => [getSessionKey(row), row.sessionId]));
    if (guarded) {
      const expected = [...findDescendantSessionKeys(sessionKey, sessions), sessionKey];
      if (expected.length !== keysToDelete.length || keysToDelete.some(key =>
        !expected.includes(key) || !observed.get(key)?.trim() ||
        authoritativeSessions.find(row => getSessionKey(row) === key)?.sessionId !== observed.get(key))) throw stale();
    }
    const deletedKeys: string[] = [];
    try {
      for (const key of keysToDelete) {
        if (connection !== roster.current || (guarded && sessionsRef.current.find(row =>
          getSessionKey(row) === key)?.sessionId !== observed.get(key))) throw stale();
        await rpc('sessions.delete', { key, deleteTranscript: true,
          ...(guarded ? { expectedSessionId: observed.get(key) } : {}) });
        deletedKeys.push(key);
      }
    } finally {
      // Mirror what the gateway actually deleted, also when a later delete in the tree failed.
      // A row with another ID is a replacement and stays; a row a refresh already removed is cleaned up too.
      if (connection === roster.current) forgetDeletedSessions(deletedKeys.filter(key => {
        const row = sessionsRef.current.find(item => getSessionKey(item) === key);
        return !guarded || !row || row.sessionId === observed.get(key);
      }));
    }
  }, [findDescendantSessionKeys, forgetDeletedSessions, listAuthoritativeSessions, fetchAuthoritativeSessions,
    interventionAccess?.guarded, sessions, rpc, connectionEpoch, requireListedSessions]);

  const deleteSessions = useCallback(async (sessionKeys: readonly string[], { onProgress, signal }: DeleteSessionsOpts = {}): Promise<DeleteSessionsResult> => {
    requireListedSessions();
    const connection = roster.current;
    if (currentEpoch.current !== connectionEpoch) throw new Error('Connection changed. Confirm deletion again.');
    const refusal = getSessionDeleteRefusal(sessionKeys);
    if (refusal) throw new Error(refusal);
    const guarded = (interventionAccess?.guarded ?? sessions.some(row => Boolean(row.sessionId))) ||
      sessions.some(row => Array.isArray(row.activeRunIds));
    const seen = new Map(sessions.map(row => [getSessionKey(row), row]));
    const snapshot = await fetchAuthoritativeSessions();
    if (!snapshot || snapshot.discoveryFailed || connection !== roster.current) throw new Error('The gateway did not say what is there now. Nothing was deleted.');
    const rows = new Map(snapshot.rows.map(row => [getSessionKey(row), row]));

    const failed: DeleteSessionsResult['failed'] = [];
    const gone = new Set<string>();
    let deleted = 0;
    /** The list on screen follows the gateway while this goes on, which can take minutes. */
    const rowNow = (key: string) => sessionsRef.current.find(item => getSessionKey(item) === key);
    for (const [at, key] of sessionKeys.entries()) {
      if (signal?.aborted || connection !== roster.current) break;
      const row = rows.get(key);
      const before = seen.get(key);
      // Without a row somebody else deleted it: the next list says so
      if (row) {
        const isUsed = [row, rowNow(key)].some(item => item && (item.sessionId !== before?.sessionId
          || isSessionLive(item, undefined, agentStatusRef.current) || (lastUsed(item) ?? 0) > (before && lastUsed(before) || 0)));
        const hasInside = [snapshot.rows, sessionsRef.current].some(all => findDescendantSessionKeys(key, all).some(child => !gone.has(child)));
        if (isUsed || (guarded && !row.sessionId)) failed.push({ key, reason: 'It was used again.' });
        else if (hasInside) failed.push({ key, reason: 'A chat inside it stays.' });
        else {
          try {
            const reply = await rpc('sessions.delete', { key, deleteTranscript: true, ...(guarded ? { expectedSessionId: row.sessionId } : {}) }) as { deleted?: boolean } | undefined;
            gone.add(key);
            // Somebody else was faster
            if (reply?.deleted !== false) deleted += 1;
            // A row with another ID is a replacement and stays
            const shown = rowNow(key);
            if (connection === roster.current && (!guarded || !shown || shown.sessionId === row.sessionId)) forgetDeletedSessions([key]);
          } catch (err) {
            if (connection !== roster.current) break;
            failed.push({ key, reason: err instanceof Error ? err.message : String(err) });
          }
        }
      }
      onProgress?.(at + 1);
    }
    return { deleted, failed, isCut: connection !== roster.current };
  }, [connectionEpoch, fetchAuthoritativeSessions, findDescendantSessionKeys, forgetDeletedSessions, interventionAccess?.guarded, requireListedSessions, rpc, sessions]);

  const removeAgent = useCallback(async (agentId: string, opts: RemoveAgentOpts) => {
    requireListedSessions();
    // agents.delete takes the agent's sessions, crons and (with deleteFiles) its files with it.
    await rpc('agents.delete', { agentId, deleteFiles: opts.deleteFiles });
    const isTheAgents = (key: string) => getSessionAgentId(key) === agentId;
    // A refresh already in flight may hold sessions of this agent, also ones the list never showed.
    removedAgentsBeforeRefreshRef.current.set(agentId, refreshStartedRef.current);
    forgetDeletedSessions(sessionsRef.current.map(getSessionKey).filter(isTheAgents));
    // Its pins, unread marks and statuses go too, also those of sessions the list was not showing.
    unpinSessionsMatching(isTheAgents);
    for (const key of replyTurns.current.keys()) if (isTheAgents(key)) replyTurns.current.delete(key);
    if ([...unreadSessionKeysRef.current.keys()].some(isTheAgents)) {
      const next = new Map([...unreadSessionKeysRef.current].filter(([key]) => !isTheAgents(key)));
      unreadSessionKeysRef.current = next;
      setUnreadSessionKeys(next);
    }
    for (const key of Object.keys(doneTimeoutsRef.current)) {
      if (!isTheAgents(key)) continue;
      clearTimeout(doneTimeoutsRef.current[key]);
      delete doneTimeoutsRef.current[key];
    }
    setAgentStatus(prev => {
      const keys = Object.keys(prev).filter(isTheAgents);
      if (keys.length === 0) return prev;
      const next = { ...prev };
      for (const key of keys) delete next[key];
      return next;
    });
    // An agent re-created with this id reads its identity afresh.
    const withoutAgent = <T,>(prev: Record<string, T>): Record<string, T> => {
      if (!(agentId in prev)) return prev;
      const next = { ...prev };
      delete next[agentId];
      return next;
    };
    setRootIdentityNames(withoutAgent);
    setRootIdentityMisses(withoutAgent);
    setGatewayIdentityNames(withoutAgent);
    delete identityAttemptedAtRef.current[agentId];
    setIdentityRevision((value) => value + 1);
    await refreshSessions();
  }, [forgetDeletedSessions, refreshSessions, requireListedSessions, rpc]);

  const getAgentRemovalInfo = useCallback(async (agentId: string) => {
    try {
      return findAgentRemovalInfo(await rpc('agents.list', {}), agentId);
    } catch (err) {
      console.debug('[SessionContext] Failed to look up the agent workspace:', err);
      return null;
    }
  }, [rpc]);

  const spawnSession = useCallback(async (opts: SpawnSessionOpts) => {
    requireListedSessions();
    const authoritativeSessions = await listAuthoritativeSessions();

    if (opts.kind === 'root') {
      const rootName = opts.agentName?.trim();
      if (!rootName) throw new Error('Agent name is required');

      // The id Nerve derives from the name (OpenClaw's rule) is only a preview: it picks the
      // registration name and the workspace folder. The session key comes from the id
      // agents.create answers with. A name that is already an agent is refused, so the new
      // agent's label and task never land on the one that exists.
      const previewKey = buildAgentRootSessionKey(
        rootName,
        authoritativeSessions.map(getSessionKey),
      );
      const previewId = getRootAgentId(previewKey);
      const registrationName = getAgentRegistrationName(rootName, previewKey);
      const workspacePath = defaultAgentWorkspaceRoot
        ? `${defaultAgentWorkspaceRoot.replace(/\/+$/, '')}/${previewId}`
        : `~/.openclaw/workspace-${previewId}`;
      const created = await rpc('agents.create', { name: registrationName, workspace: workspacePath }) as { agentId?: unknown } | null;
      const sessionKey = typeof created?.agentId === 'string' && created.agentId
        ? `agent:${created.agentId}:main`
        : previewKey;
      const createdAgentId = getRootAgentId(sessionKey);
      if (createdAgentId) {
        delete identityAttemptedAtRef.current[createdAgentId];
      }
      setIdentityRevision((value) => value + 1);
      const thinkingLevel = opts.thinking ?? null;

      await rpc('sessions.patch', {
        key: sessionKey,
        label: rootName,
        model: opts.model,
        thinkingLevel,
      });

      const idempotencyKey = `spawn-root-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await rpc('chat.send', {
        sessionKey,
        message: opts.task,
        deliver: false,
        idempotencyKey,
      });

      await refreshSessions();
      setCurrentSession(sessionKey);
      return;
    }

    const fallbackRootSession = getTopLevelAgentSessions(sessionsRef.current)[0];
    const parentSessionKey = opts.parentSessionKey
      || getRootAgentSessionKey(currentSessionRef.current)
      || (fallbackRootSession ? getSessionKey(fallbackRootSession) : '');
    if (!parentSessionKey) {
      throw new Error('Create a top-level agent before launching a subagent');
    }

    const res = await fetch('/api/sessions/spawn-subagent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        parentSessionKey,
        task: opts.task,
        label: opts.label,
        model: opts.model,
        thinking: opts.thinking,
        cleanup: opts.cleanup ?? 'keep',
      }),
    });

    const data = await res.json().catch(() => null) as { ok?: boolean; sessionKey?: string; error?: string } | null;
    if (!res.ok || !data?.ok || !data.sessionKey) {
      throw new Error(data?.error ?? 'Failed to spawn subagent');
    }

    await refreshSessions();
    setCurrentSession(data.sessionKey);
  }, [defaultAgentWorkspaceRoot, listAuthoritativeSessions, rpc, refreshSessions, requireListedSessions, setCurrentSession]);

  const renameSession = useCallback(async (sessionKey: string, label: string) => {
    requireListedSessions();
    await rpc('sessions.patch', { key: sessionKey, label });
    updateSession(sessionKey, { label });
  }, [requireListedSessions, rpc, updateSession]);

  const rosterEvidence = useMemo<RosterEvidence>(() => ({
    started: () => refreshStartedRef.current,
    readAt: key => rosterReadRef.current.get(key) ?? 0,
    subscribe: listener => {
      rosterListenersRef.current.add(listener);
      return () => { rosterListenersRef.current.delete(listener); };
    },
  }), []);

  const value = useMemo<SessionContextValue>(() => ({
    sessions: displaySessions,
    sessionsStale,
    roster: rosterEvidence,
    sessionsLoading,
    sessionsReady,
    sessionsError: sessionsFailure ? 'Can’t load agents' : null,
    sessionsErrorReason: sessionsFailure?.reason ?? null,
    sessionsUpdatedAt: sessionsFailure ? sessionsFailure.updatedAt : staleSince,
    currentSession,
    finishOpeningHistory,
    setCurrentSession,
    busyState,
    agentStatus,
    streamedTokens,
    unreadSessions,
    replyMarkers: unreadSessionKeys,
    resetRunsRef,
    noteReply: markSessionUnread,
    markSessionRead,
    refreshSessions,
    deleteSession,
    deleteSessions,
    removeAgent,
    getAgentRemovalInfo,
    spawnSession,
    renameSession,
    updateSession,
    agentName,
    identityNames: resolvedIdentityNames,
    identityIcons: gatewayIdentityIcons,
    defaultSessionKey,
  }), [
    displaySessions, sessionsStale, staleSince, rosterEvidence, sessionsLoading, sessionsReady, sessionsFailure, currentSession, finishOpeningHistory, setCurrentSession, busyState, agentStatus, streamedTokens,
    unreadSessions, markSessionRead, unreadSessionKeys, markSessionUnread,
    refreshSessions, deleteSession, deleteSessions, removeAgent, getAgentRemovalInfo, spawnSession, renameSession,
    updateSession, agentName, resolvedIdentityNames, gatewayIdentityIcons, defaultSessionKey,
  ]);

  return (
    <AgentIdentityProvider value={gatewayIdentityIcons}>
      <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
    </AgentIdentityProvider>
  );
}

export function useSessionContext() {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSessionContext must be used within SessionProvider');
  return ctx;
}

/** How long a turn end waits for its other end frame, and for other agents ending, before the list is read. */
const TURN_END_REFRESH_MS = 250;

/** How often a streaming session's text is reported as tokens. */
const STREAM_REPORT_MS = 500;

/**
 * The length of a run's reply once this chat delta has landed, read as the chat view reads it: a
 * message carries the whole text, a `replace` frame carries it as `deltaText`, any other `deltaText`
 * is appended to `before`. Null when the frame carries no text.
 */
function replyLength(payload: ChatEventPayload, before: number): number | null {
  if (payload.message && typeof payload.message !== 'string') return extractText(payload.message).length;
  if (typeof payload.deltaText !== 'string') return null;
  return payload.replace ? payload.deltaText.length : before + payload.deltaText.length;
}

function eventRunId(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const record = payload as Record<string, unknown>;
  const direct = stringValue(record.runId) ?? stringValue(record.id);
  if (direct) return direct;
  const data = record.data;
  if (!data || typeof data !== 'object') return undefined;
  const dataRecord = data as Record<string, unknown>;
  return stringValue(dataRecord.runId) ?? stringValue(dataRecord.id);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
