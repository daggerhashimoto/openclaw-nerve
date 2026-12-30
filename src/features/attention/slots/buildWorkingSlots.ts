/**
 * Working slots: the runs in the right column of the Desk.
 *
 * Instead of collapsing concurrent runs behind "+N more" or scattering them across an hourly
 * heatmap, every active execution unit in the fleet (running or stalled Kanban tasks, spawned
 * subagents, cron runs, and active chats) is derived as its own WorkingSlot, grouped by agent
 * family, while idle top-level agents collapse into one quiet roster.
 *
 * Pure: every timestamp comes from `input.now`.
 */

import { getContextLimit } from '@/lib/constants';
import { contextPercent } from '@/lib/formatting';
import {
  getExplicitParentCandidates,
  getSessionAgentId,
  getTopLevelAgentSessions,
  isCronRunSessionKey,
  isCronSessionKey,
  isPlaceholderIdentityName,
  isSubagentSessionKey,
} from '@/features/sessions/sessionKeys';
import { isSessionLive, runStart } from '@/lib/paneState';
import { getSessionKey, type GranularAgentState, type Session } from '@/types';
import { channelName, channelOf } from '../sessionNames';
import { firstSentence } from '../today/buildDay';
import type { AttentionBrief, AttentionItem, OpenTarget } from '../types';
import type { ThreadSummary } from '../useAttentionSummaries';

export type SlotKind = 'task' | 'subagent' | 'cron' | 'chat';

export interface WorkingSlot {
  key: string;
  agentId?: string;
  kind: SlotKind;
  state: 'live' | 'quiet';
  title: string;
  /** Start timestamp of the run/turn, for elapsed age. */
  since?: number;
  /** Last activity timestamp when a task run has gone quiet. */
  quietSince?: number;
  /** Target opened when the operator activates the slot. */
  open: OpenTarget | null;
  /** The chat behind this run, for what it does now and for Show the chat. */
  sessionKey?: string;
  /** One-sentence thread summary when no live tool description is speaking. */
  gist?: string;
  progress?: { epoch: number; sessionId: string; refresh: number };
  /** Running or gone-quiet task item, enabling inline Stop + confirm + Undo. */
  stopItem?: AttentionItem;
  /** Sort rank within an agent's group: 0 quiet task, 1 live task, 2 subagent/cron, 3 chat. */
  rank: number;
}

export interface AgentSlotGroup {
  key: string;
  agentId?: string;
  name: string;
  roomOpen: OpenTarget | null;
  contextPct: number | null;
  slots: WorkingSlot[];
}

export interface IdleAgent {
  agentId: string;
  name: string;
  open: OpenTarget;
}

export interface WorkingSlotsBoard {
  slotCount: number;
  agentCount: number;
  groups: AgentSlotGroup[];
  idle: IdleAgent[];
  /** Agents left out of both because they wait on the operator's answer (see `awaiting`). */
  waiting: number;
}

export interface WorkingSlotsInput {
  progress?: { epoch: number; refresh: number };
  brief: Pick<AttentionBrief, 'progress' | 'blocked' | 'seen'>;
  sessions: readonly Session[];
  agentStatus: Record<string, GranularAgentState>;
  busyState: Record<string, boolean>;
  streamedTokens?: Record<string, number>;
  agentNames: ReadonlyMap<string, string>;
  summaries?: Record<string, ThreadSummary>;
  /** Keys hidden because a sent Stop action has not yet been answered by a source refresh. */
  isHidden?: (item: AttentionItem) => boolean;
  /**
   * Sessions blocked on an `ask_user` question. Their run stays open while they wait, but they
   * wait on the operator: no slot, and their agent is not free either.
   */
  awaiting?: ReadonlySet<string>;
}

const UNASSIGNED_KEY = '__unassigned__';

function resolveOwnerAgentId(item: AttentionItem, byKey: ReadonlyMap<string, Session>): string | undefined {
  if (item.ownerId) return item.ownerId;
  const key = item.detail.sessionKey;
  if (!key) return undefined;
  const direct = getSessionAgentId(key);
  if (direct) return direct;
  const session = byKey.get(key);
  for (const parent of [session?.spawnedBy, session?.parentSessionKey, session?.parentId]) {
    const agent = parent ? getSessionAgentId(parent) : null;
    if (agent) return agent;
  }
  return undefined;
}

function sessionSlot(item: AttentionItem, session: Session | undefined, agent: string): Pick<WorkingSlot, 'kind' | 'title' | 'rank'> {
  const key = item.detail.sessionKey;
  const { title } = item;
  if (key && (isCronSessionKey(key) || isCronRunSessionKey(key))) return { kind: 'cron', title, rank: 2 };

  // Channel-less sessions (including Paperclip issues) can run independently.
  const spawnedBy = session?.spawnedBy?.trim();
  if ((spawnedBy && spawnedBy !== key) || getExplicitParentCandidates(session).some((parent) => parent !== key)
    || (key && (isSubagentSessionKey(key) || /^agent:[^:]+:sub:.+/.test(key)))) {
    return { kind: 'subagent', title, rank: 2 };
  }

  const channel = session && !session.label?.trim() && !session.displayName?.trim() ? channelOf(session) : undefined;
  return { kind: 'chat', title: channel ? `Replying on ${channelName(channel)}` : title === agent ? 'Session' : title, rank: 3 };
}

function slotGist(sessionKey: string | undefined, summaries: Record<string, ThreadSummary> | undefined): string | undefined {
  if (!sessionKey || !summaries) return undefined;
  const text = summaries[sessionKey]?.text?.trim();
  if (!text) return undefined;
  return firstSentence(text) || undefined;
}

function compareSlots(a: WorkingSlot, b: WorkingSlot): number {
  return a.rank - b.rank || (b.since ?? 0) - (a.since ?? 0) || a.key.localeCompare(b.key);
}

export function slotNavKey(slot: WorkingSlot): string {
  return `slot:${slot.key}`;
}

export function buildWorkingSlots(input: WorkingSlotsInput): WorkingSlotsBoard {
  const { brief, sessions, agentStatus, busyState, streamedTokens, agentNames, summaries, isHidden, awaiting } = input;
  const awaitingAgents = new Set([...awaiting ?? []].map((key) => getSessionAgentId(key)));
  const byKey = new Map<string, Session>();
  for (const session of sessions) {
    const key = getSessionKey(session);
    if (key) byKey.set(key, session);
  }

  const runningItems = [
    ...brief.progress,
    ...brief.blocked.filter((item) => item.kind === 'gone-quiet'),
    ...brief.seen.blocked.filter((item) => item.kind === 'gone-quiet'),
  ].filter((item) => !isHidden?.(item) && !awaiting?.has(item.detail.sessionKey ?? ''));

  const placedItemKeys = new Set<string>();
  const groups: AgentSlotGroup[] = [];
  const idle: IdleAgent[] = [];
  let waiting = 0;

  for (const root of getTopLevelAgentSessions(sessions as Session[])) {
    const rootKey = getSessionKey(root);
    const agentId = getSessionAgentId(rootKey);
    if (!agentId) continue;
    const known = agentNames.get(agentId) ?? root.identityName?.trim();
    const name = known && !isPlaceholderIdentityName(known) ? known : agentId;
    const roomOpen: OpenTarget = { type: 'session', key: rootKey };

    const slots: WorkingSlot[] = [];
    for (const item of runningItems) {
      if (resolveOwnerAgentId(item, byKey) !== agentId) continue;
      placedItemKeys.add(item.key);
      const sKey = item.detail.sessionKey;
      const session = sKey ? byKey.get(sKey) : undefined;

      if (item.kind === 'task-running' || item.kind === 'gone-quiet') {
        const isQuiet = item.kind === 'gone-quiet';
        slots.push({
          key: item.key,
          agentId,
          kind: 'task',
          state: isQuiet ? 'quiet' : 'live',
          title: item.title,
          since: item.updatedAt,
          quietSince: isQuiet ? item.detail.quietSince ?? item.updatedAt : undefined,
          open: item.open ?? (sKey ? { type: 'session', key: sKey } : roomOpen),
          sessionKey: sKey,
          gist: slotGist(sKey, summaries),
          stopItem: item,
          rank: isQuiet ? 0 : 1,
        });
      } else {
        slots.push({
          key: item.key,
          agentId,
          ...sessionSlot(item, session, name),
          state: 'live',
          since: item.detail.startUnknown ? undefined : item.updatedAt,
          open: item.open ?? (sKey ? { type: 'session', key: sKey } : roomOpen),
          sessionKey: sKey,
          gist: slotGist(sKey, summaries),
        });
      }
    }

    if (
      isSessionLive(root, busyState, agentStatus)
      && !awaiting?.has(rootKey)
      && !slots.some((slot) => slot.sessionKey === rootKey)
    ) {
      const granular = agentStatus[rootKey];
      const ch = channelOf(root);
      slots.push({
        key: `main:${rootKey}`,
        agentId,
        kind: 'chat',
        state: 'live',
        title: ch ? `Replying on ${channelName(ch)}` : 'Main chat',
        // The live status is timed by its current step, so it stands in only while the row has no start.
        since: runStart(root) ?? granular?.since,
        open: roomOpen,
        sessionKey: rootKey,
        gist: slotGist(rootKey, summaries),
        rank: 3,
      });
    }

    if (slots.length > 0) {
      slots.sort(compareSlots);
      groups.push({
        key: agentId,
        agentId,
        name,
        roomOpen,
        contextPct: contextPercent(
          root.totalTokens,
          root.contextTokens || getContextLimit(root.model ?? ''),
          streamedTokens?.[rootKey],
        ),
        slots,
      });
    } else if (!awaitingAgents.has(agentId)) {
      idle.push({ agentId, name, open: roomOpen });
    } else {
      waiting += 1;
    }
  }

  // Unplaced running items (e.g. an agent with no top-level session listed, or unassigned task runs)
  const unplaced = runningItems.filter((item) => !placedItemKeys.has(item.key));
  if (unplaced.length > 0) {
    const byOwner = new Map<string, AttentionItem[]>();
    for (const item of unplaced) {
      const owner = resolveOwnerAgentId(item, byKey) ?? UNASSIGNED_KEY;
      byOwner.set(owner, [...(byOwner.get(owner) ?? []), item]);
    }
    for (const [owner, items] of byOwner) {
      const agentId = owner === UNASSIGNED_KEY ? undefined : owner;
      const known = agentId ? agentNames.get(agentId) : undefined;
      const name = agentId ? (known && !isPlaceholderIdentityName(known) ? known : agentId) : 'Unassigned';
      const slots: WorkingSlot[] = items.map((item) => {
        const sKey = item.detail.sessionKey;
        const session = sKey ? byKey.get(sKey) : undefined;
        const isTask = item.kind === 'task-running' || item.kind === 'gone-quiet';
        const isQuiet = item.kind === 'gone-quiet';
        return {
          key: item.key,
          agentId,
          ...(isTask ? { kind: 'task' as const, title: item.title, rank: isQuiet ? 0 : 1, stopItem: item } : sessionSlot(item, session, name)),
          state: isQuiet ? 'quiet' : 'live',
          since: item.detail.startUnknown ? undefined : item.updatedAt,
          quietSince: isQuiet ? item.detail.quietSince ?? item.updatedAt : undefined,
          open: item.open ?? (sKey ? { type: 'session', key: sKey } : null),
          sessionKey: sKey,
          gist: slotGist(sKey, summaries),
        };
      });
      slots.sort(compareSlots);
      groups.push({
        key: owner,
        agentId,
        name,
        roomOpen: slots[0]?.open ?? null,
        contextPct: null,
        slots,
      });
    }
  }

  // Sort groups: any group with a quiet/stalled slot first, then by slot count descending, preserving roster order on ties.
  const orderedGroups = groups
    .map((group, index) => ({
      group,
      index,
      hasQuiet: group.slots.some((s) => s.state === 'quiet') ? 0 : 1,
    }))
    .sort((a, b) => a.hasQuiet - b.hasQuiet || b.group.slots.length - a.group.slots.length || a.index - b.index)
    .map((entry) => entry.group);

  if (input.progress) {
    for (const group of orderedGroups) for (const slot of group.slots) {
      const sessionId = slot.sessionKey && byKey.get(slot.sessionKey)?.sessionId;
      if (sessionId) slot.progress = { ...input.progress, sessionId };
    }
  }
  const slotCount = orderedGroups.reduce((sum, g) => sum + g.slots.length, 0);
  return {
    slotCount,
    agentCount: orderedGroups.length,
    groups: orderedGroups,
    idle,
    waiting,
  };
}
