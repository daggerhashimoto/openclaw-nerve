/**
 * useModelEffort: Manages model and effort (thinking level) selection state.
 *
 * Handles:
 * - Gateway model catalog fetching, scoped to the open room's agent
 * - Per-session model/effort resolution from sessions list
 * - Optimistic updates via sessions.patch RPC
 * - Native-agent models (Antigravity): waiting while the gateway finds them for the room's agent,
 *   the native-permissions question, a new chat when the room cannot switch, and no effort control
 *   when the agent chooses its own effort
 * - localStorage caching for effort per session
 */

import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { useSessionContext } from '@/contexts/SessionContext';
import { SESSIONS_STALE_MESSAGE } from '@/features/sessions/staleSessions';
import { getSessionKey } from '@/types';
import { getSessionType } from '@/features/sessions/sessionTree';
import { getSessionAgentId } from '@/features/sessions/sessionKeys';
import { isGatewayBusy, isGatewayRefusal } from '@/lib/gatewayRequestError';
import { fetchGatewayRoute, useGatewayLacks, useGatewayRouteUnsupported } from '@/lib/gatewayMethods';

/** The model catalog; its "not available" answer holds for every agent on one connection. */
const MODELS_URL = '/api/gateway/models';

/** The HTTP fallback for a model change; it answers "not available" when the gateway has no way to change it. */
const SESSION_PATCH_URL = '/api/gateway/session-patch';
import { isGatewayUnsupported } from '@/lib/gatewayPolicy';
import { inheritedModelLabels } from '@/lib/inheritedModel';
import { learnModels } from '@/lib/knownModels';
import { modelDisplay, modelOptionLabels, type ModelLabelSource } from '@/lib/modelLabels';
import {
  canUseNativePermissions,
  isNativeAgentModel,
  nativeAgentChoosesEffort,
  nativeEffortText,
  nativePermissionsPatch,
  NATIVE_EFFORT_LABEL,
  providerOfModelRef,
  readRuntimeRestriction,
  runtimeRestrictionText,
  unknownProviderOf,
  withNativeModelDiscovery,
  type RuntimeRestriction,
} from '@/lib/nativeModelSelection';
import {
  normalizeThinkingLevel,
  thinkingLevelsForSession,
  type GatewayThinkingLevel,
  type ThinkingLevel,
} from '@/lib/thinkingLevels';

/**
 * Duration (ms) after an optimistic model/effort change during which we ignore
 * sync-back updates from polling.  This prevents stale poll data from reverting
 * the dropdown before the gateway has applied the sessions.patch RPC.
 */
const OPTIMISTIC_LOCK_MS = 15_000;

/**
 * Delay (ms) before we poll the gateway to confirm a model change actually
 * took effect.  Gives the gateway time to apply the sessions.patch.
 */
const CONFIRM_POLL_DELAY_MS = 3_000;

/**
 * When to ask for an agent's catalog again after the first time this page asks for it. The gateway
 * answers that first request before it has found the agent's native-agent models (Antigravity's,
 * say), and finds them in the background, so they show up in a later answer.
 */
const CATALOG_FOLLOW_UP_DELAYS_MS = [3_000, 10_000] as const;

/** What the native-permissions question tells the operator, after why the agent cannot run as things are. */
const NATIVE_PERMISSIONS_CONSEQUENCES = (runtime: string) =>
  `${runtime} will run on the Gateway device under its own permissions. OpenClaw’s optional native tool and sandbox restrictions, including workspace-only restrictions, won’t be enforced for it. Only this chat is changed; other chats and the global configuration stay as they are. OpenClaw-managed tools keep their own policy checks.`;

const MODEL_KEY = 'oc-statusbar-model';
function getEffortKey(sessionKey?: string | null) {
  return sessionKey ? `oc-effort-${sessionKey}` : 'oc-effort-default';
}

const INHERITED_MODEL_VALUE = 'primary';
const INHERITED_EFFORT_VALUE = 'thinkingDefault';
/** What the inherited effort reads as when the gateway has not said which level the default resolves to. */
const INHERITED_EFFORT_FALLBACK_LABEL = 'Default';
/** The effort control's only value while a native agent chooses the effort. Never sent. */
const NATIVE_EFFORT_VALUE = 'native';

type EffortLevel = ThinkingLevel;
type EffortSelection = typeof INHERITED_EFFORT_VALUE | EffortLevel;
/**
 * A catalog row. `label` is what session models are matched against (the alias, else the name);
 * what the pickers show is built from `name`, `alias` and `runtime` by `modelDisplay`.
 */
export type GatewayModelInfo = ModelLabelSource & {
  provider: string;
  role?: 'primary' | 'fallback' | 'allowed';
  /** The levels the gateway publishes for this model (`models.list`); absent when it publishes none. */
  thinkingLevels?: GatewayThinkingLevel[];
  thinkingDefault?: string;
};

type GatewayModelsResponse = {
  models: GatewayModelInfo[];
  error: string | null;
  /** The gateway has no catalog to give (a typed 501): follow-ups would only ask again. */
  unsupported?: boolean;
};

/** Extract the base model name from a "provider/model" ref. */
function baseModelName(ref: string): string {
  const idx = ref.indexOf('/');
  return idx >= 0 ? ref.slice(idx + 1) : ref;
}

/** Resolve a raw model string to a canonical ID from the options list. */
function resolveModelId(raw: string, options: GatewayModelInfo[]): string {
  const exact = options.find(m => m.id === raw);
  if (exact) return exact.id;
  const byLabel = options.find(m => m.label === raw);
  if (byLabel) return byLabel.id;
  const rawBase = baseModelName(raw);
  const byBaseName = options.find(m => baseModelName(m.id) === rawBase);
  if (byBaseName) return byBaseName.id;
  const bySuffix = options.find(m => m.id.endsWith('/' + raw) || raw.endsWith('/' + m.label));
  if (bySuffix) return bySuffix.id;
  return raw;
}

/**
 * The model a session names. sessions.list reports a bare id with its provider beside it
 * (`model: 'claude-haiku-5-5', modelProvider: 'opencode-go'`); the two together pick the catalog
 * row, so a model offered on two harnesses reads as the one the session runs on. A model the
 * catalog has as it is, or a pair it does not have, stays as reported and is matched as before.
 */
function sessionModelRef(
  model: string | undefined,
  provider: string | undefined,
  catalog: GatewayModelInfo[] | null,
): string | undefined {
  if (!model || !provider || !catalog || catalog.some((m) => m.id === model)) return model;
  const ref = `${provider}/${model}`;
  return catalog.some((m) => m.id === ref) ? ref : model;
}

function modelRefsMatch(a: string | null | undefined, b: string | null | undefined, options: GatewayModelInfo[]): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const resolvedA = resolveModelId(a, options);
  const resolvedB = resolveModelId(b, options);
  if (resolvedA === resolvedB) return true;
  // Two catalog rows that share a bare id are two models on two harnesses (Claude Haiku 5.5 on
  // Claude Code and on OpenCode Go), not one model under two spellings.
  if (options.some((m) => m.id === resolvedA) && options.some((m) => m.id === resolvedB)) return false;
  return baseModelName(resolvedA) === baseModelName(resolvedB);
}

export function buildSelectableModelList(
  gatewayModels: GatewayModelInfo[] | null,
  currentModel: string | null | undefined,
): GatewayModelInfo[] {
  const list = [...(gatewayModels || [])];

  if (currentModel && currentModel !== '--' && !list.some((m) => m.id === currentModel || m.label === currentModel)) {
    const base = baseModelName(currentModel);
    const hasSameBase = list.some((m) => baseModelName(m.id) === base);
    if (!hasSameBase) {
      list.push({
        id: currentModel,
        label: baseModelName(currentModel),
        provider: currentModel.includes('/') ? currentModel.split('/', 1)[0] : 'unknown',
      });
    }
  }

  const byId = new Map<string, GatewayModelInfo>();
  for (const m of list) byId.set(m.id, m);
  return Array.from(byId.values());
}

const CATALOG_LOAD_FAILED_MESSAGE = 'Could not load configured models';

export function buildModelCatalogUiError(models: GatewayModelInfo[] | null, error: string | null | undefined): string | null {
  if ((models?.length || 0) > 0) return null;
  return error || null;
}

/** A model change the gateway refused in a way the picker answers itself, not with a fallback. */
class PickRefused extends Error {
  readonly refusal: unknown;

  constructor(refusal: unknown) {
    super(refusal instanceof Error ? refusal.message : String(refusal));
    this.name = 'PickRefused';
    this.refusal = refusal;
  }
}

/** The catalog URL, scoped to one agent when there is one. */
export function gatewayModelsUrl(agentId?: string | null): string {
  return agentId ? `/api/gateway/models?agentId=${encodeURIComponent(agentId)}` : '/api/gateway/models';
}

function sameCatalog(a: GatewayModelInfo[] | null, b: GatewayModelInfo[]): boolean {
  if (!a || a.length !== b.length) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function newChildSessionId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

async function fetchGatewayModels(agentId?: string | null): Promise<GatewayModelsResponse | null> {
  try {
    // One answer for every agent: "not available" holds for all of them until the next connection
    const res = await fetchGatewayRoute(gatewayModelsUrl(agentId));
    if (!res.ok) return null;
    const data = (await res.json()) as { models?: GatewayModelInfo[]; error?: string | null };
    // No catalog on this gateway, and no OpenClaw config to read one from: the picker shows the
    // session's model alone, with no error under it.
    if (isGatewayUnsupported(data)) return { models: [], error: null, unsupported: true };
    return {
      models: Array.isArray(data.models) ? data.models : [],
      error: typeof data.error === 'string' ? data.error : null,
    };
  } catch {
    return null;
  }
}

async function fetchGatewaySessionInfo(sessionKey?: string): Promise<{ model?: string; modelProvider?: string; thinking?: string } | null> {
  try {
    const params = sessionKey ? `?sessionKey=${encodeURIComponent(sessionKey)}` : '';
    const res = await fetch(`/api/gateway/session-info${params}`);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export interface UseModelEffortReturn {
  modelOptions: { value: string; label: string; source?: ModelLabelSource }[];
  selectedModelProvider?: string;
  effortOptions: { value: string; label: string }[];
  selectedModel: string;
  /**
   * What the model button shows: `<Harness> - <Model>`. The inherited option reads as the primary
   * model's own text.
   */
  selectedModelLabel: string;
  /** The same text in two parts, so a narrow header can show the model without the harness. */
  selectedModelParts: { harness: string | null; name: string };
  /** The selected option's whole list text, with its alias: the button's tooltip. */
  selectedModelTitle: string;
  selectedEffort: string;
  selectedEffortLabel: string;
  /**
   * Why the effort control is unavailable for the shown model, for its tooltip: a native agent
   * (Antigravity) that chooses its own effort. Null when the control works.
   */
  effortUnavailableReason: string | null;
  handleModelChange: (next: string) => Promise<void>;
  handleEffortChange: (next: string) => Promise<void>;
  controlsDisabled: boolean;
  /** The gateway takes no model change: no sessions.patch, and its HTTP fallback answered "not available". */
  modelChangeUnavailable?: boolean;
  /** The gateway takes no effort change: it listed its methods without sessions.patch. */
  effortChangeUnavailable?: boolean;
  uiError: string | null;
  /**
   * A native agent cannot run under this chat's permissions and the gateway lets the operator move
   * this one chat to the agent's own: the question to ask. Null when there is nothing to ask.
   */
  nativePermissionsPrompt: NativePermissionsPrompt | null;
  /** Pick the model with the agent's native permissions for this chat. */
  confirmNativePermissions: () => Promise<void>;
  /** Keep the chat's permissions; the pick is dropped. */
  declineNativePermissions: () => void;
  /** This chat cannot switch to a model: the model a new chat could start on. Null otherwise. */
  newChatOffer: NewChatOffer | null;
  /** Start a chat with the room's agent on the offered model and open it. */
  startNewChatOnModel: () => Promise<void>;
}

export interface NativePermissionsPrompt {
  title: string;
  message: string;
  confirmLabel: string;
}

export interface NewChatOffer {
  /** The `provider/model` ref the new chat starts on. */
  model: string;
  /** The model's name, for the button. */
  name: string;
}

interface PendingNativePermissions {
  sessionKey: string;
  model: string;
  restriction: RuntimeRestriction;
}

/** Hook to manage the model reasoning effort level selection. */
export function useModelEffort(): UseModelEffortReturn {
  const { rpc, connectionState, model, thinking } = useGateway();
  const { currentSession, sessions, sessionsStale, updateSession, refreshSessions, setCurrentSession } = useSessionContext();

  const [gatewayModels, setGatewayModels] = useState<GatewayModelInfo[] | null>(null);
  const [uiError, setUiError] = useState<string | null>(null);
  // Why the model catalog is missing, apart from the answer to the operator's last pick: a later catalog
  // request that succeeds clears it, and must not clear a refusal of a pick.
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [pendingNativePermissions, setPendingNativePermissions] = useState<PendingNativePermissions | null>(null);
  const [newChatOffer, setNewChatOffer] = useState<NewChatOffer | null>(null);

  // The catalog is the open room's agent's, as in the Control UI: native-agent models are found
  // per agent, and the default agent's list can offer one the room's agent does not have yet.
  const catalogAgentId = currentSession ? getSessionAgentId(currentSession) : null;
  // Agents whose catalog this page has asked for, so the follow-up requests happen once per agent.
  const requestedCatalogAgentsRef = useRef(new Set<string>());
  // Set while the catalog answered "not available" on this connection. The load below runs again
  // when it clears (a new connection), so a catalog that came back is read; on a gateway that has
  // one this never changes.
  const catalogUnsupported = useGatewayRouteUnsupported(MODELS_URL);

  // Fix 1: Optimistic lock: timestamp until which we ignore sync-back updates
  const modelLockUntilRef = useRef<number>(0);
  const effortLockUntilRef = useRef<number>(0);
  // Track pending confirmation timers so we can clean them up
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const effortUnlockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const effortPicks = useRef(new Map<string, { confirmed: EffortSelection }>());
  useEffect(() => {
    const picks = effortPicks.current;
    return () => picks.clear();
  }, []);

  // The room open right now, for answers that come back after the operator has moved on.
  const currentSessionRef = useRef(currentSession);
  useLayoutEffect(() => {
    currentSessionRef.current = currentSession;
  }, [currentSession]);

  const [selectedModel, setSelectedModel] = useState<string>(model || '--');
  const [prevModelSource, setPrevModelSource] = useState<string | null>(null);

  // Cache of actual models per session (fetched from transcript/cron payload).
  // Keyed by session key → resolved model ID. Survives session switches so
  // we don't re-fetch when switching back to a previously visited session.
  const [resolvedSessionModels, setResolvedSessionModels] = useState<Record<string, string>>({});
  const [resolvedSessionThinking, setResolvedSessionThinking] = useState<Record<string, EffortLevel>>({});
  // The model the operator last picked in each room. What a room's transcript or cron payload says
  // is the model it opened with, so a fetch that lands after a pick must not replace the pick.
  const pickedSessionModelsRef = useRef<Record<string, string>>({});

  // The gateway row first: it follows a switch made here. The cache reads the transcript's first
  // model_change or the cron payload, which says nothing about a switch since, so it only fills in
  // for rows without a model (cron and subagent rooms).
  const rawCurrentSessionModel = useMemo(() => {
    const s = sessions.find(sess => getSessionKey(sess) === currentSession);
    if (s?.modelInherited) return null;
    return sessionModelRef(s?.model, s?.modelProvider, gatewayModels) || resolvedSessionModels[currentSession] || null;
  }, [sessions, currentSession, resolvedSessionModels, gatewayModels]);

  const modelOptionsList = useMemo(
    () => buildSelectableModelList(gatewayModels, rawCurrentSessionModel || model),
    [gatewayModels, rawCurrentSessionModel, model],
  );
  const primaryModel = useMemo(
    () => gatewayModels?.find((entry) => entry.role === 'primary') ?? null,
    [gatewayModels],
  );
  const primaryModelId = primaryModel?.id || null;

  // The catalog row of the model the model button shows. Null while the catalog is loading, and for
  // a model it does not have. It falls back exactly as the button does: a value no option has (`--`
  // while a cron or subagent room's model is still unknown) reads as the primary model.
  const shownModelEntry = useMemo<GatewayModelInfo | null>(() => {
    if (selectedModel === INHERITED_MODEL_VALUE) return primaryModel;
    if (!modelOptionsList.some((m) => m.id === selectedModel)) return primaryModel;
    return gatewayModels?.find((entry) => entry.id === selectedModel) ?? null;
  }, [gatewayModels, modelOptionsList, selectedModel, primaryModel]);
  // A native agent that chooses its own effort (Antigravity): the effort control has nothing to
  // offer or send, so it is unavailable and says why. Null for every other model.
  const effortUnavailableReason = useMemo(() => {
    if (!shownModelEntry || !nativeAgentChoosesEffort(shownModelEntry)) return null;
    const shown = modelDisplay(shownModelEntry);
    return nativeEffortText(shown.harness, shown.name);
  }, [shownModelEntry]);

  const [selectedEffort, setSelectedEffort] = useState<EffortSelection>(() => {
    try {
      const saved = localStorage.getItem(getEffortKey(currentSession)) as EffortSelection | null;
      return saved && (saved === INHERITED_EFFORT_VALUE || normalizeThinkingLevel(saved))
        ? saved
        : INHERITED_EFFORT_VALUE;
    } catch {
      return INHERITED_EFFORT_VALUE;
    }
  });
  const [prevEffortSource, setPrevEffortSource] = useState<string | null>(null);

  // Resolve current session's model.
  // Priority: session.model from gateway → resolved cache (from transcript/cron, for rows without one)
  const currentSessionModel = useMemo(() => {
    const sessionRecord = sessions.find(sess => getSessionKey(sess) === currentSession);
    if (sessionRecord?.modelInherited) return INHERITED_MODEL_VALUE;
    const raw = sessionModelRef(sessionRecord?.model, sessionRecord?.modelProvider, modelOptionsList)
      || resolvedSessionModels[currentSession];
    if (!raw) return null;

    if (modelRefsMatch(raw, primaryModelId, modelOptionsList)) {
      return INHERITED_MODEL_VALUE;
    }

    return resolveModelId(raw, modelOptionsList);
  }, [sessions, currentSession, modelOptionsList, resolvedSessionModels, primaryModelId]);

  // What the gateway says this session's unset thinking level resolves to (the session row's
  // thinkingDefault). Null when the row does not carry it.
  const rowThinkingDefault = useMemo(() => {
    const s = sessions.find(sess => getSessionKey(sess) === currentSession);
    return normalizeThinkingLevel(s?.thinkingDefault);
  }, [sessions, currentSession]);

  // The levels this session's model supports, straight from the gateway row. Older gateways
  // that do not project per-session levels fall back to the legacy choices.
  const sessionThinkingLevels = useMemo(() => {
    const s = sessions.find(sess => getSessionKey(sess) === currentSession);
    return thinkingLevelsForSession(s);
  }, [sessions, currentSession]);

  // Resolve current session's thinking level.
  // Prefer explicit overrides. If no explicit override exists, surface
  // the inherited default selector state (thinkingDefault).
  const currentSessionThinking = useMemo(() => {
    const s = sessions.find(sess => getSessionKey(sess) === currentSession);

    const explicit = normalizeThinkingLevel(s?.thinkingLevel);
    if (explicit) {
      return explicit;
    }

    const effective = normalizeThinkingLevel(s?.thinking);
    const inheritedDefault = rowThinkingDefault ?? normalizeThinkingLevel(thinking);
    if (effective && inheritedDefault && effective !== inheritedDefault) {
      return effective;
    }

    return null;
  }, [sessions, currentSession, thinking, rowThinkingDefault]);

  // The level the inherited option stands for: the row's own default, else what the transcript or
  // the row reports as effective, else the gateway-wide default. Null when none of them is known.
  const inheritedEffortLevel = useMemo<EffortLevel | null>(() => {
    const s = sessions.find(sess => getSessionKey(sess) === currentSession);
    return rowThinkingDefault
      || resolvedSessionThinking[currentSession]
      || normalizeThinkingLevel(s?.thinking)
      || normalizeThinkingLevel(thinking)
      || null;
  }, [sessions, currentSession, thinking, resolvedSessionThinking, rowThinkingDefault]);

  // The button and the list's inherited option both say the same thing: the resolved level when
  // it is known, else the plain word. The raw selector value is never shown.
  // A native agent that chooses its own effort shows neither: the row's generic `off` default and
  // any level stored before the switch say nothing about what the agent runs at.
  const selectedEffortLabel = effortUnavailableReason
    ? NATIVE_EFFORT_LABEL
    : selectedEffort === INHERITED_EFFORT_VALUE
      ? inheritedEffortLevel ?? INHERITED_EFFORT_FALLBACK_LABEL
      : sessionThinkingLevels.find((level) => level.id === selectedEffort)?.label ?? selectedEffort;

  // A pick lock belongs to the room it was made in. Clear both when the room changes, ahead of
  // the sync-back checks below, so the render that opens another room already shows its own
  // model and effort (setState-during-render pattern).
  const [prevSessionForLock, setPrevSessionForLock] = useState(currentSession);
  if (currentSession !== prevSessionForLock) {
    setPrevSessionForLock(currentSession);
    modelLockUntilRef.current = 0;
    effortLockUntilRef.current = 0;
  }

  // Sync model dropdown when switching sessions (setState-during-render pattern)
  //
  // Resolve the gateway-reported model to a canonical ID from our options list.
  // Handles bare model names, full provider/model refs, and cross-provider
  // mismatches (e.g. gateway says "openai-codex/gpt-5.2" but only "openai/gpt-5.2"
  // is available).
  const rawModelSource = currentSessionModel || model || '--';
  let modelSource = rawModelSource;

  if (modelSource !== '--' && modelRefsMatch(modelSource, primaryModelId, modelOptionsList)) {
    modelSource = INHERITED_MODEL_VALUE;
  } else if (modelSource !== '--' && modelSource !== INHERITED_MODEL_VALUE && !modelOptionsList.some(m => m.id === modelSource)) {
    const byLabel = modelOptionsList.find(m => m.label === modelSource);
    const srcBase = baseModelName(modelSource);
    const byBaseName = modelOptionsList.find(m => baseModelName(m.id) === srcBase);
    const bySuffix = modelOptionsList.find(m => m.id.endsWith('/' + modelSource));
    if (byLabel) modelSource = byLabel.id;
    else if (byBaseName) modelSource = byBaseName.id;
    else if (bySuffix) modelSource = bySuffix.id;
  }

  // Include currentSession in the source key so switching sessions always
  // triggers sync-back, even when both sessions report the same default model.
  const modelSourceKey = `${currentSession}:${modelSource}`;
  if (modelSourceKey !== prevModelSource && Date.now() > modelLockUntilRef.current) {
    setPrevModelSource(modelSourceKey);
    if (modelSource !== '--') {
      setSelectedModel(modelSource);
    }
  }

  // Sync effort dropdown from gateway thinking level (setState-during-render pattern)
  const effortSource = `${currentSession}:${currentSessionThinking ?? INHERITED_EFFORT_VALUE}`;
  if (effortSource !== prevEffortSource && Date.now() > effortLockUntilRef.current) {
    setPrevEffortSource(effortSource);
    const nextEffortSelection = currentSessionThinking || INHERITED_EFFORT_VALUE;
    setSelectedEffort(nextEffortSelection);
    try { localStorage.setItem(getEffortKey(currentSession), nextEffortSelection); } catch {
      /* ignore */
    }
  }

  // The confirmation poll and effort unlock timer belong to the room the pick was made in:
  // drop them when that room is left (or the hook unmounts), so they never land on another room.
  useEffect(() => {
    return () => {
      if (confirmTimerRef.current) {
        clearTimeout(confirmTimerRef.current);
        confirmTimerRef.current = null;
      }
      if (effortUnlockTimerRef.current) {
        clearTimeout(effortUnlockTimerRef.current);
        effortUnlockTimerRef.current = null;
      }
    };
  }, [currentSession]);

  // A question, an offer or a pick's refusal belongs to the room it came up in. The catalog's own
  // error is kept apart (catalogError), so a same-room catalog refresh never clears a refusal.
  const [prevSessionForOffers, setPrevSessionForOffers] = useState(currentSession);
  if (currentSession !== prevSessionForOffers) {
    setPrevSessionForOffers(currentSession);
    setPendingNativePermissions(null);
    setNewChatOffer(null);
    setUiError(null);
  }

  // Load the room's agent's model catalog, again whenever the agent changes.
  useEffect(() => {
    let cancelled = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    // Requests of this effect, in the order they were made. The answers can arrive in another
    // order (the 3 s follow-up after the 10 s one), and an older answer never replaces a newer one.
    let requestsMade = 0;
    let newestApplied = 0;
    const load = (first: boolean) => {
      const request = ++requestsMade;
      const isCurrent = () => !cancelled && request > newestApplied;
      return fetchGatewayModels(catalogAgentId)
        .then((result) => {
          if (!isCurrent()) return;
          if (!result) {
            if (!first) return;
            newestApplied = request;
            setGatewayModels([]);
            setCatalogError(CATALOG_LOAD_FAILED_MESSAGE);
            return;
          }
          newestApplied = request;
          learnModels(result.models.map(({ thinkingLevels, ...model }) => ({ ...model, levels: thinkingLevels?.map((level) => level.id) })));
          if (result.unsupported) for (const timer of timers) clearTimeout(timer);
          // A follow-up answer that changed nothing keeps the list as it is, so nothing that depends
          // on it runs again.
          setGatewayModels((prev) => (sameCatalog(prev, result.models) ? prev : result.models));
          setCatalogError(buildModelCatalogUiError(result.models, result.error));
        })
        .catch((err) => {
          if (!isCurrent() || !first) return;
          newestApplied = request;
          console.warn('[useModelEffort] Failed to fetch gateway models:', err);
          setGatewayModels([]);
          setCatalogError(CATALOG_LOAD_FAILED_MESSAGE);
        });
    };
    void load(true);
    const agentKey = catalogAgentId ?? '';
    const requestedAgents = requestedCatalogAgentsRef.current;
    const followsUp = !requestedAgents.has(agentKey);
    let followUpsLeft: number = CATALOG_FOLLOW_UP_DELAYS_MS.length;
    if (followsUp) {
      requestedAgents.add(agentKey);
      for (const delay of CATALOG_FOLLOW_UP_DELAYS_MS) {
        timers.push(setTimeout(() => {
          followUpsLeft -= 1;
          void load(false);
        }, delay));
      }
    }
    return () => {
      cancelled = true;
      for (const timer of timers) clearTimeout(timer);
      // Follow-ups that never ran are owed to the next visit (and to React's dev-mode remount).
      if (followsUp && followUpsLeft > 0) requestedAgents.delete(agentKey);
    };
  }, [catalogAgentId, catalogUnsupported]);

  // Fetch per-session info when session changes
  useEffect(() => {
    const signal = { cancelled: false };
    (async () => {
      if (signal.cancelled || !currentSession) return;

      let resolvedModel: string | null = null;
      let resolvedThinking: EffortLevel | null = null;

      try {
        const info = await fetchGatewaySessionInfo(currentSession);
        if (signal.cancelled) return;
        resolvedThinking = normalizeThinkingLevel(info?.thinking);
      } catch (err) {
        console.warn('[useModelEffort] Failed to fetch gateway session info:', err);
      }

      try {
        const res = await fetch(`/api/sessions/runtime?sessionKey=${encodeURIComponent(currentSession)}`);
        if (signal.cancelled) return;
        const data = await res.json() as { ok: boolean; model?: string | null; thinking?: string | null; missing?: boolean };
        if (data.ok) {
          if (data.model != null) resolvedModel = data.model;
          if (!resolvedThinking) resolvedThinking = normalizeThinkingLevel(data.thinking);
        }
      } catch {
        /* ignore */
      }

      if (resolvedThinking && !signal.cancelled) {
        setResolvedSessionThinking(prev => prev[currentSession] === resolvedThinking
          ? prev
          : { ...prev, [currentSession]: resolvedThinking });
      }

      // For child sessions, resolve the actual model from cron payload or transcript
      const sessionType = getSessionType(currentSession);
      if (sessionType === 'cron') {
        // Cron parent: look up the job's payload.model
        const jobIdMatch = currentSession.match(/:cron:([^:]+)$/);
        if (jobIdMatch) {
          try {
            const res = await fetchGatewayRoute('/api/crons');
            if (signal.cancelled) return;
            const data = await res.json();
            if (data.ok) {
              const jobs = data.result?.jobs || data.result?.details?.jobs || [];
              const job = jobs.find((j: { id: string }) => j.id === jobIdMatch[1]);
              if (job?.payload?.model) resolvedModel = job.payload.model;
            }
          } catch {
            /* ignore */
          }
        }
      }

      if (resolvedModel && !signal.cancelled && !pickedSessionModelsRef.current[currentSession]) {
        // Cache the resolved model: this feeds into currentSessionModel which
        // drives the render-time sync. No optimistic lock needed because the
        // cache makes currentSessionModel return the correct value directly.
        setResolvedSessionModels(prev => ({ ...prev, [currentSession]: resolvedModel }));
      }
    })().catch((err) => {
      console.warn('[useModelEffort] Failed to fetch session info:', err);
    });
    return () => { signal.cancelled = true; };
  }, [currentSession]);

  // A gateway that listed its methods without sessions.patch cannot take a model or effort change.
  // Without sessions.patch the effort cannot change. The model still can, through the HTTP fallback
  // (the gateway's session_status tool), until that answers "not available" on this connection.
  const patchAbsent = useGatewayLacks('sessions.patch');
  const httpPatchUnsupported = useGatewayRouteUnsupported(SESSION_PATCH_URL);
  const modelChangeUnavailable = patchAbsent && httpPatchUnsupported;
  // A chat that starts on another model needs sessions.create; without it no such chat is offered.
  const createAbsent = useGatewayLacks('sessions.create');
  const controlsDisabled = connectionState !== 'connected' || !currentSession || Boolean(sessionsStale);

  // Model change strategy:
  // 1. Try WS RPC sessions.patch (fast, direct)
  // 2. If WS fails, try cross-provider fallback via WS
  // 3. If all WS attempts fail, fall back to HTTP /api/gateway/session-patch
  //    (uses session_status tool: proven reliable)

  // A pick that took: the room's row and the per-room cache learn it, so a refresh with stale data
  // does not undo it.
  const recordPickedModel = useCallback((room: string, pickedModel: string | undefined) => {
    if (!room) return;
    updateSession(room, { model: pickedModel, modelInherited: undefined });
    // A row without a model falls back to the cache, so the cache learns the switch too.
    if (pickedModel) {
      pickedSessionModelsRef.current[room] = pickedModel;
      setResolvedSessionModels(cached => ({ ...cached, [room]: pickedModel }));
    }
  }, [updateSession]);

  const handleModelChange = useCallback(async (nextInput: string) => {
    let next = nextInput;
    if (controlsDisabled || modelChangeUnavailable) return;
    setUiError(null);
    setNewChatOffer(null);
    setPendingNativePermissions(null);

    const prev = selectedModel;
    // The pick belongs to the room it is made in; its confirmation only counts while that room is open.
    const pickedInRoom = currentSession;
    const stillInRoom = () => currentSessionRef.current === pickedInRoom;
    const selectingInheritedPrimary = nextInput === INHERITED_MODEL_VALUE;
    const pickedEntry = selectingInheritedPrimary
      ? primaryModel ?? undefined
      : modelOptionsList.find((m) => m.id === next);
    const pickedName = pickedEntry ? modelDisplay(pickedEntry).name : baseModelName(next);
    const nativePick = !selectingInheritedPrimary && isNativeAgentModel(pickedEntry);
    const pickedAgentId = getSessionAgentId(pickedInRoom);

    // The gateway fixed this room's model (a harness-owned session): it takes no model change, so
    // say so instead of trying, and offer a chat that starts on the model.
    const pickedRow = sessions.find((s) => getSessionKey(s) === pickedInRoom);
    if (pickedRow?.modelSelectionLocked === true) {
      setUiError(`This chat's model is fixed by its harness, so it can't switch to ${pickedName}.`);
      if (!selectingInheritedPrimary && !createAbsent) setNewChatOffer({ model: next, name: pickedName });
      return;
    }

    setSelectedModel(next);
    // Lock sync-back so polling doesn't revert the optimistic update
    modelLockUntilRef.current = Date.now() + OPTIMISTIC_LOCK_MS;
    try { localStorage.setItem(MODEL_KEY, next); } catch {
      /* ignore */
    }

    // Cancel any pending confirmation poll from a previous rapid change
    if (confirmTimerRef.current) {
      clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }

    let patchModel: string | null = selectingInheritedPrimary ? null : next;

    try {
      let wsSucceeded = false;

      // Attempt 1: WS RPC (fast path). A native-agent model the gateway has not found for this
      // room's agent yet is tried again while it looks.
      try {
        const patchOnce = () => rpc('sessions.patch', { key: currentSession, model: patchModel });
        const applied = await (nativePick
          ? withNativeModelDiscovery(patchOnce, {
            provider: pickedEntry?.provider ?? providerOfModelRef(next),
            requestAgentCatalog: () => fetchGatewayModels(pickedAgentId),
            isCancelled: () => !stillInRoom(),
          })
          : patchOnce());
        wsSucceeded = true;
        // A confirmed reset is authoritative. The session-info tool may
        // describe the model in the transcript instead of the next run.
        if (selectingInheritedPrimary && (applied as { entry?: { modelInherited?: boolean } } | null)?.entry?.modelInherited === true) {
          updateSession(pickedInRoom, { model: undefined, modelProvider: undefined, modelInherited: true });
          if (stillInRoom()) modelLockUntilRef.current = 0;
          void refreshSessions();
          return;
        }
      } catch (patchErr) {
        if (isGatewayBusy(patchErr)) throw patchErr;
        // The gateway's own answer about a native agent is the answer: the fallbacks below would
        // only hide it, or move the room to the same model on another harness.
        if (readRuntimeRestriction(patchErr) || (nativePick && (isGatewayRefusal(patchErr) || unknownProviderOf(patchErr)))) {
          throw new PickRefused(patchErr);
        }

        // For inherited-default model selection, some gateways may reject null model.
        // In that case, fall back to explicitly setting the configured primary model ID.
        if (selectingInheritedPrimary && primaryModelId) {
          try {
            await rpc('sessions.patch', { key: currentSession, model: primaryModelId });
            patchModel = primaryModelId;
            wsSucceeded = true;
          } catch (primaryErr) {
            if (isGatewayBusy(primaryErr)) throw primaryErr;
            // Keep failing through to HTTP fallback.
          }
        }

        // Attempt 2: Cross-provider fallback via WS
        if (!wsSucceeded && !selectingInheritedPrimary) {
          const nextBase = baseModelName(next);
          // Never onto a native agent: it runs under its own permissions, so moving there is the
          // operator's choice to make, not a fallback's.
          const alt = modelOptionsList.find(m => m.id !== next && baseModelName(m.id) === nextBase && !isNativeAgentModel(m));
          if (alt) {
            try {
              await rpc('sessions.patch', { key: currentSession, model: alt.id });
              next = alt.id;
              patchModel = alt.id;
              if (currentSessionRef.current === pickedInRoom) setSelectedModel(next);
              try { localStorage.setItem(MODEL_KEY, next); } catch {
                /* ignore */
              }
              wsSucceeded = true;
            } catch (alternativeErr) {
              if (isGatewayBusy(alternativeErr)) throw alternativeErr;
              // WS completely broken: fall through to HTTP
            }
          }
        }

        if (!wsSucceeded) {
          console.info('[useModelEffort] WS RPC failed, falling back to HTTP:', (patchErr as Error).message);
        }
      }

      // Attempt 3: HTTP fallback (reliable path via session_status tool)
      if (!wsSucceeded) {
        const fallbackModel = selectingInheritedPrimary ? (primaryModelId || model || null) : patchModel;
        if (!fallbackModel) {
          throw new Error('No primary model is available to apply inherited default model state');
        }
        const res = await fetchGatewayRoute(SESSION_PATCH_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionKey: currentSession, model: fallbackModel }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({})) as { error?: string };
          throw new Error(data.error || `HTTP ${res.status}`);
        }
      }

      // Optimistically update the session object so that
      // SessionContext.refreshSessions() doesn't overwrite with stale data
      if (currentSession) {
        const optimisticModel = selectingInheritedPrimary
          ? (primaryModelId || patchModel || model || undefined)
          : (patchModel || next);
        recordPickedModel(currentSession, optimisticModel);
        // The row's effort levels and default describe the model it was listed with: list it again
        // for the new model's. The pick lock keeps a stale answer off the model button.
        void refreshSessions();
      }

      // Schedule a confirmation poll to verify the change took effect
      confirmTimerRef.current = setTimeout(async () => {
        confirmTimerRef.current = null;
        try {
          const info = await fetchGatewaySessionInfo(pickedInRoom || undefined);
          if (currentSessionRef.current !== pickedInRoom) return;
          const reported = sessionModelRef(info?.model, info?.modelProvider, modelOptionsList);
          // A bare id with no provider cannot tell a model from its twin on another harness: one
          // that names the picked model confirms the pick.
          const bareTwinOfPick = Boolean(reported) && !modelOptionsList.some((m) => m.id === reported)
            && baseModelName(reported as string) === baseModelName(next);
          if (reported && !bareTwinOfPick) {
            if (modelRefsMatch(reported, primaryModelId, modelOptionsList)) {
              recordPickedModel(pickedInRoom, primaryModelId || reported);
              setSelectedModel(INHERITED_MODEL_VALUE);
            } else {
              // An exact id wins over a shared bare name, so a model's twin on another harness
              // is not mistaken for it.
              const confirmedId = resolveModelId(reported, modelOptionsList);
              const confirmed = modelOptionsList.find(m => m.id === confirmedId);
              if (confirmed) {
                recordPickedModel(pickedInRoom, confirmed.id);
                setSelectedModel(confirmed.id);
              }
            }
          }
        } catch {
          // Non-critical: the optimistic value remains
        } finally {
          if (currentSessionRef.current === pickedInRoom) modelLockUntilRef.current = 0;
        }
      }, CONFIRM_POLL_DELAY_MS);
    } catch (err) {
      const errMsg = (err as Error).message || 'Unknown error';
      console.warn('[useModelEffort] All model change attempts failed:', errMsg);
      // A failure that answers after the room changed must not touch the new room's header or lock.
      if (!stillInRoom()) return;
      setSelectedModel(prev);
      modelLockUntilRef.current = 0;
      try { localStorage.setItem(MODEL_KEY, prev); } catch {
        /* ignore */
      }

      const refusal = err instanceof PickRefused ? err.refusal : null;
      const restriction = refusal ? readRuntimeRestriction(refusal) : null;
      if (restriction) {
        if (canUseNativePermissions(restriction) && !selectingInheritedPrimary) {
          setPendingNativePermissions({ sessionKey: pickedInRoom, model: next, restriction });
          return;
        }
        setUiError(`${runtimeRestrictionText(restriction)} Choose another model to keep this chat's current execution restrictions.`);
        return;
      }
      const unknownProvider = refusal ? unknownProviderOf(refusal) : null;
      if (unknownProvider) {
        const harness = pickedEntry ? modelDisplay(pickedEntry).harness : null;
        setUiError(
          `${pickedName} isn't available to this agent yet: OpenClaw hasn't found ${harness ?? unknownProvider}'s models for it. Try again in a moment.`,
        );
        return;
      }
      setUiError(`Model: ${errMsg}`);
      // The gateway refused to move this chat to a native agent: a chat that starts on it can work.
      if (refusal && nativePick && !createAbsent) setNewChatOffer({ model: next, name: pickedName });
    }
  }, [controlsDisabled, modelChangeUnavailable, createAbsent, selectedModel, rpc, currentSession, sessions, recordPickedModel, updateSession, refreshSessions, modelOptionsList, primaryModel, primaryModelId, model]);

  const confirmNativePermissions = useCallback(async () => {
    const pending = pendingNativePermissions;
    if (!pending) return;
    setPendingNativePermissions(null);
    setUiError(null);
    const { sessionKey, model: pickedModel, restriction } = pending;
    const inRoom = () => currentSessionRef.current === sessionKey;
    if (inRoom()) {
      setSelectedModel(pickedModel);
      modelLockUntilRef.current = Date.now() + OPTIMISTIC_LOCK_MS;
      if (confirmTimerRef.current) {
        clearTimeout(confirmTimerRef.current);
        confirmTimerRef.current = null;
      }
    }
    try {
      if (sessionsStale) throw new Error(SESSIONS_STALE_MESSAGE);
      await rpc('sessions.patch', nativePermissionsPatch(sessionKey, pickedModel, restriction));
      recordPickedModel(sessionKey, pickedModel);
      void refreshSessions();
      try { localStorage.setItem(MODEL_KEY, pickedModel); } catch {
        /* ignore */
      }
      if (inRoom()) {
        if (confirmTimerRef.current) {
          clearTimeout(confirmTimerRef.current);
          confirmTimerRef.current = null;
        }
        confirmTimerRef.current = setTimeout(() => {
          confirmTimerRef.current = null;
          if (currentSessionRef.current === sessionKey) modelLockUntilRef.current = 0;
        }, CONFIRM_POLL_DELAY_MS);
      }
    } catch (err) {
      if (!inRoom()) return;
      setSelectedModel(selectedModel);
      modelLockUntilRef.current = 0;
      setUiError(`Couldn't change this chat's execution permissions: ${(err as Error).message || 'Unknown error'}`);
    }
  }, [pendingNativePermissions, sessionsStale, rpc, recordPickedModel, refreshSessions, selectedModel]);

  const declineNativePermissions = useCallback(() => {
    const pending = pendingNativePermissions;
    setPendingNativePermissions(null);
    if (pending) {
      setUiError(`${runtimeRestrictionText(pending.restriction)} Choose another model to keep this chat's current execution restrictions.`);
    }
  }, [pendingNativePermissions]);

  const startNewChatOnModel = useCallback(async () => {
    const offer = newChatOffer;
    const agentId = currentSession ? getSessionAgentId(currentSession) : null;
    if (!offer || !agentId) return;
    // The offer belongs to the room it came up in; so does the error if creating the chat fails.
    const startedInRoom = currentSession;
    setNewChatOffer(null);
    setUiError(null);
    // A chat of its own under the agent's main room, the way a subagent launched from Nerve is made,
    // without a first message: the operator writes it.
    const parentSessionKey = `agent:${agentId}:main`;
    const requestedKey = `agent:${agentId}:subagent:${newChildSessionId()}`;
    try {
      if (sessionsStale) throw new Error(SESSIONS_STALE_MESSAGE);
      const created = await withNativeModelDiscovery(
        () => rpc('sessions.create', { key: requestedKey, parentSessionKey, model: offer.model }),
        {
          provider: providerOfModelRef(offer.model),
          requestAgentCatalog: () => fetchGatewayModels(agentId),
        },
      ) as { key?: unknown } | null;
      const key = typeof created?.key === 'string' && created.key ? created.key : requestedKey;
      await refreshSessions();
      if (currentSessionRef.current === startedInRoom) {
        setCurrentSession(key);
      }
    } catch (err) {
      // A failure that answers after the operator moved to another room is not that room's to show.
      if (currentSessionRef.current !== startedInRoom) return;
      setUiError(`New chat on ${offer.name}: ${(err as Error).message || 'Unknown error'}`);
      setNewChatOffer(offer);
    }
  }, [newChatOffer, currentSession, sessionsStale, rpc, refreshSessions, setCurrentSession]);

  const nativePermissionsPrompt = useMemo<NativePermissionsPrompt | null>(() => {
    if (!pendingNativePermissions) return null;
    const { restriction } = pendingNativePermissions;
    return {
      title: `Use ${restriction.runtimeLabel}’s native permissions?`,
      message: `${runtimeRestrictionText(restriction)} ${NATIVE_PERMISSIONS_CONSEQUENCES(restriction.runtimeLabel)}`,
      confirmLabel: 'Continue for this chat',
    };
  }, [pendingNativePermissions]);

  const handleEffortChange = useCallback(async (next: string) => {
    // The gateway would store a level for a native agent that chooses its own, and the agent would
    // never see it: send nothing.
    if (controlsDisabled || patchAbsent || effortUnavailableReason) return;
    setUiError(null);

    const pickedInRoom = currentSession;
    const pick = { confirmed: effortPicks.current.get(pickedInRoom)?.confirmed ?? selectedEffort };
    effortPicks.current.set(pickedInRoom, pick);
    const currentPick = () => effortPicks.current.get(pickedInRoom) === pick;
    const stillInRoom = () => currentSessionRef.current === pickedInRoom;
    const nextEffort = next as EffortSelection;
    setSelectedEffort(nextEffort);
    effortLockUntilRef.current = Date.now() + OPTIMISTIC_LOCK_MS;
    try { localStorage.setItem(getEffortKey(pickedInRoom), nextEffort); } catch {
      /* ignore */
    }

    if (effortUnlockTimerRef.current) {
      clearTimeout(effortUnlockTimerRef.current);
      effortUnlockTimerRef.current = null;
    }

    try {
      const isInheritedDefault = nextEffort === INHERITED_EFFORT_VALUE;
      const thinkingValue = isInheritedDefault ? null : nextEffort;
      try {
        await rpc('sessions.patch', { key: pickedInRoom, thinkingLevel: thinkingValue });
      } catch (wsErr) {
        if (!currentPick()) return;
        if (isGatewayRefusal(wsErr)) throw wsErr;
        // WS failed: effort doesn't have an HTTP fallback (session_status
        // doesn't support thinkingLevel), so retry WS once after a short delay
        console.info('[useModelEffort] WS effort change failed, retrying:', (wsErr as Error).message);
        await new Promise(r => setTimeout(r, 1000));
        if (!currentPick()) return;
        await rpc('sessions.patch', { key: pickedInRoom, thinkingLevel: thinkingValue });
      }
      if (!currentPick()) {
        // An older answer landed late. Read what the gateway kept without replaying a write.
        const pending = effortPicks.current.get(pickedInRoom);
        if (pending) pending.confirmed = nextEffort;
        void refreshSessions();
        return;
      }
      if (pickedInRoom) {
        updateSession(pickedInRoom, {
          thinkingLevel: isInheritedDefault ? undefined : nextEffort,
          ...(isInheritedDefault ? { thinking: undefined } : {}),
        });
      }
      if (stillInRoom()) {
        if (effortUnlockTimerRef.current) {
          clearTimeout(effortUnlockTimerRef.current);
          effortUnlockTimerRef.current = null;
        }
        effortUnlockTimerRef.current = setTimeout(() => {
          effortUnlockTimerRef.current = null;
          if (currentSessionRef.current === pickedInRoom) {
            effortLockUntilRef.current = 0;
            // The last observed row may predate the write. Ask for a fresh one.
            void refreshSessions();
          }
        }, CONFIRM_POLL_DELAY_MS);
      }
    } catch (err) {
      if (!currentPick()) return;
      const errMsg = (err as Error).message || 'Unknown error';
      console.warn('[useModelEffort] All effort change attempts failed:', errMsg);
      const prev = pick.confirmed;
      try { localStorage.setItem(getEffortKey(pickedInRoom), prev); } catch {
        /* ignore */
      }
      if (!stillInRoom()) return;
      setSelectedEffort(prev);
      effortLockUntilRef.current = 0;
      setUiError(`Effort: ${errMsg}`);
    } finally {
      if (currentPick()) effortPicks.current.delete(pickedInRoom);
    }
  }, [controlsDisabled, patchAbsent, effortUnavailableReason, selectedEffort, rpc, currentSession, updateSession, refreshSessions]);

  // The button and the list's inherited option name the same model: the primary's own text when
  // the catalog says which it is, else the plain word. The raw value `primary` is never shown.
  const inheritedModel = useMemo(
    () => inheritedModelLabels(primaryModel ? modelDisplay(primaryModel).short : null),
    [primaryModel],
  );

  // Every option reads `<Harness> - <Model>`. This is display text only: the value is the exact
  // `provider/model` id, and the matching above still goes by the catalog's `label`.
  const modelOptions = useMemo(() => {
    const labels = modelOptionLabels(modelOptionsList, [inheritedModel.option]);
    const configured = modelOptionsList.map((m) => ({ value: m.id, label: labels.get(m.id) ?? m.label, source: m }));
    return [{ value: INHERITED_MODEL_VALUE, label: inheritedModel.option, source: primaryModel ?? undefined }, ...configured];
  }, [modelOptionsList, inheritedModel, primaryModel]);

  // A value no option matches (before the session's model is known) reads as the first option,
  // the inherited one, as the select itself does.
  const selectedModelDisplay = useMemo(() => {
    const entry = selectedModel === INHERITED_MODEL_VALUE
      ? undefined
      : modelOptionsList.find((m) => m.id === selectedModel);
    const shown = entry ?? primaryModel;
    return shown ? modelDisplay(shown) : null;
  }, [selectedModel, modelOptionsList, primaryModel]);
  const selectedModelLabel = selectedModelDisplay?.short ?? inheritedModel.button;
  const selectedModelParts = useMemo(
    () => ({
      harness: selectedModelDisplay?.harness ?? null,
      name: selectedModelDisplay?.name ?? inheritedModel.button,
    }),
    [selectedModelDisplay, inheritedModel],
  );
  const selectedOption = modelOptions.find((option) => option.value === selectedModel) ?? modelOptions[0];

  const effortOptions = useMemo(
    () => (effortUnavailableReason
      ? [{ value: NATIVE_EFFORT_VALUE, label: NATIVE_EFFORT_LABEL }]
      : [
        {
          value: INHERITED_EFFORT_VALUE,
          label: inheritedEffortLevel
            ? `${inheritedEffortLevel} (default)`
            : INHERITED_EFFORT_FALLBACK_LABEL,
        },
        ...sessionThinkingLevels.map((lvl) => ({ value: lvl.id, label: lvl.label })),
      ]),
    [effortUnavailableReason, inheritedEffortLevel, sessionThinkingLevels],
  );

  return {
    modelOptions,
    effortOptions,
    selectedModel,
    selectedModelLabel,
    selectedModelParts,
    selectedModelTitle: selectedOption.label,
    selectedModelProvider: selectedOption.source?.provider,
    // The kept selection comes back with a model that has levels; until then the control shows its
    // one value.
    selectedEffort: effortUnavailableReason ? NATIVE_EFFORT_VALUE : selectedEffort,
    selectedEffortLabel,
    effortUnavailableReason,
    handleModelChange,
    handleEffortChange,
    controlsDisabled,
    modelChangeUnavailable,
    effortChangeUnavailable: patchAbsent,
    uiError: uiError ?? catalogError,
    nativePermissionsPrompt,
    confirmNativePermissions,
    declineNativePermissions,
    newChatOffer,
    startNewChatOnModel,
  };
}
