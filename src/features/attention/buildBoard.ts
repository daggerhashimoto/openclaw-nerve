/**
 * The Attention board: the one derivation both tabs read, so Now and Today can never disagree
 * about what is failing, what waits on the operator and who is working.
 *
 * Everything on the board sits in one lane by its light (DESIGN.md, The Light Temperature Rule):
 * failing (red), waiting on you (cantaloupe), working (blue) and done (dark). Now is the lanes as
 * an urgency board (`brief`, from {@link buildAttention}); Today reads each chat's turn from
 * `chats` and its Failing group from `lanes.failing`; the headings, Today's facts, the day
 * paragraph and the top bar all count from `counts`. Slice 2's desktop board renders `entries`,
 * which carry the agent, session and time each one belongs to.
 *
 * Waiting has one signal. A decision (an exec approval, a review, a proposal) waits on the
 * operator. A chat waits only when its newest message is the agent's and the model that wrote
 * its summary returned the question it asks (the ask, judged once with the summary). A chat with
 * any working subagent under it is working, not waiting, and a subagent's thread never waits on
 * the operator, since its "user" is the agent that spawned it.
 *
 * An agent's question the operator is answering from the board (`answering`) stays where it was,
 * as it was, while the reply runs or shows under it, though its chat works and its summary moves
 * on; it no longer waits, so it is not in Waiting's lane or counts and never lights the facade.
 *
 * Later: an item the operator parked (a server-kept entry, see ./later) leaves its lane while
 * the entry holds it, so it counts as neither waiting nor failing and never lights the facade;
 * `later` lists those items for the Later group. The board is all clear when parked items are
 * all that is left.
 *
 * Pure: every time comes from `input.now`.
 */

import { getSessionAgentId, isPlaceholderIdentityName, isTopLevelAgentSessionKey } from '@/features/sessions/sessionKeys';
import { isSessionLive } from '@/lib/paneState';
import { getSessionKey, type Session } from '@/types';
import { buildAttention, sourcesAllLive } from './buildAttention';
import { changeStamp, dismissKeyOf, isDismissal, isParked, laterKeyOf, type LaterEntry } from './later';
import { buildAgents, type AgentLine } from './buildAgents';
import { failingItems } from './briefCopy';
import { KIND_WORD } from './itemPresentation';
import { sessionDisplayName } from './sessionNames';
import { isChatSession, isSpawnedSession, parentKeyOf, sessionActivity, startOfWorkingDay } from './today/buildDay';
import type { AttentionBrief, AttentionInput, AttentionItem, SourceStatus } from './types';
import type { ThreadSummary } from './useAttentionSummaries';

export type Lane = 'failing' | 'waiting' | 'working' | 'done';
export const LANES: Lane[] = ['failing', 'waiting', 'working', 'done'];

/** One thing on the board, in its lane, with who and when. */
export interface BoardEntry {
  key: string;
  lane: Lane;
  item: AttentionItem;
  /** The agent family it belongs to. */
  agentId?: string;
  sessionKey?: string;
  /** The session that spawned its session, when it was spawned. */
  parentKey?: string;
  /** When the event that put it here happened. */
  at: number;
}

/** Whose turn a chat is, as the board sees it. */
export interface ChatState {
  lane: Exclude<Lane, 'done'> | null;
  /** The question its agent put to the operator, when that is why it waits. */
  ask?: string;
  /** The kind of the decision that holds it ("Review", "Approval"), when one does. */
  why?: string;
  /** Its failure is parked with Later: the Later group holds it, so it is not listed again. */
  parked?: boolean;
}

export interface BoardCounts {
  /** Failing items, by their latest state. */
  failing: number;
  /** Decisions and chat asks. */
  waiting: number;
  /** Agents at work. */
  working: number;
  /** Agents on the board. */
  agents: number;
}

/** An item parked with Later, out of its lane until its entry lets go. */
export interface ParkedItem {
  item: AttentionItem;
  entry: LaterEntry;
  lane: 'waiting' | 'failing';
}

export interface Board {
  /**
   * Now's projection: Failing, Waiting on you, progress and Since you looked. Its decisions also
   * hold the questions the operator is answering, which the Waiting lane leaves out.
   */
  brief: AttentionBrief;
  /** Failing items the operator has not marked seen; the counts count these. */
  lanes: Record<Lane, AttentionItem[]>;
  /** Everything failing by its latest state, marked seen or not: Today's Failing section. */
  failingNow: AttentionItem[];
  entries: BoardEntry[];
  /** Every session's turn, by key; sessions with nothing to say are absent. */
  chats: ReadonlyMap<string, ChatState>;
  /** One line per agent: what it is doing. */
  agents: AgentLine[];
  counts: BoardCounts;
  /** Items parked with Later, oldest parked first. */
  later: ParkedItem[];
  /** The keys of the questions the operator is answering: in `brief.decide`, never counted as waiting. */
  answered: ReadonlySet<string>;
  /** An item's newest activity, which a Later "when it changes" compares against. */
  stampOf: (item: AttentionItem) => number;
}

export interface BoardInput extends Omit<AttentionInput, 'asks'> {
  /** Thread summaries by session key, with the ask judged with each. */
  summaries: Record<string, ThreadSummary>;
  /**
   * The summaries are left from an earlier look and have not answered since: a chat not read
   * before reads as loading, one read before keeps its last answer (see `asksRead`).
   */
  summariesStale?: boolean;
  /**
   * The session keys the summaries were asked for. A chat outside them (a long day past the
   * request's cap) will never answer, so it reads as not read rather than loading. Absent: all.
   */
  summariesAsked?: ReadonlySet<string>;
  /**
   * The chats whose ask this board has read before (see {@link asksRead}). Read again (a new
   * message, a look back at the Desk) such a chat does not take the board back to loading: its
   * last answer stands until the new one comes, with no ask while the new one is being written.
   */
  asksRead?: ReadonlySet<string>;
  agentNames: ReadonlyMap<string, string>;
  /** Later's entries by their key (see laterKeyOf); without them nothing is parked. */
  later?: ReadonlyMap<string, LaterEntry>;
  /** The questions the operator is answering, by session key (see {@link answeringAsks}). */
  answering?: ReadonlyMap<string, AnsweredAsk>;
  /** Native attention already represents this room; no second summary-inferred ask. */
  structured?: ReadonlySet<string>;
  /** Sessions blocked on an active ask_user prompt; they wait on the operator rather than working. */
  awaitingSessions?: ReadonlySet<string> | Record<string, boolean>;
}

/**
 * A question the operator is answering: the item as it was when the reply was sent, and that
 * send's id. The item is null once a newer question from the agent took its place.
 */
export interface AnsweredAsk {
  item: AttentionItem | null;
  send: string;
}

/**
 * The questions the operator is answering, by session key. When a reply goes from an item into a
 * chat whose question is on the board, that question is held as it is until the reply is
 * dismissed or the next one is sent. Once the agent asks something new it is let go for good, so
 * an answered question never comes back. `sends` are the replies sent from items, as
 * [session key, send id]. Returns `prev` when nothing changed.
 */
export function answeringAsks(
  prev: ReadonlyMap<string, AnsweredAsk>,
  sends: ReadonlyArray<readonly [string, string]>,
  decide: readonly AttentionItem[],
): ReadonlyMap<string, AnsweredAsk> {
  const next = new Map<string, AnsweredAsk>();
  for (const [key, send] of sends) {
    const current = decide.find((entry) => entry.kind === 'ask' && entry.detail.sessionKey === key);
    const held = prev.get(key);
    if (held?.send !== send) {
      if (current) next.set(key, { item: current, send });
    } else if (held.item && current && current.key !== held.item.key) {
      next.set(key, { item: null, send });
    } else {
      next.set(key, held);
    }
  }
  const same = next.size === prev.size && [...next].every(([key, value]) => prev.get(key) === value);
  return same ? prev : next;
}

/** The chats active this working day (from 04:00), the Today digest's: every one is summarized. */
export function chatKeysToday(sessions: readonly Session[], now: number): string[] {
  const dayStart = startOfWorkingDay(now);
  const keys: string[] = [];
  for (const session of sessions) {
    const key = getSessionKey(session);
    if (!key || !isChatSession(key)) continue;
    const activity = sessionActivity(session);
    if (activity !== undefined && activity >= dayStart && activity <= now + 60_000) keys.push(key);
  }
  return keys;
}

/** How far back an agent's question still waits on the operator: a night, a day or a weekend away. */
export const ASK_WINDOW_MS = 3 * 86_400_000;

/**
 * The chats an agent's question can come from, newest first: the chats the operator talks in
 * (never a spawned run) active in the last three days. Waiting on you is not day-bound, so a
 * question asked last night still waits in the morning. A question parked with Later is read for
 * as long as Later holds it, however old, and once its time has come for three days more, as long
 * as a new question waits (the server keeps a woken entry that long). Every one is summarized;
 * Today's lists stay day-bound ({@link chatKeysToday}).
 */
export function askChatKeys(sessions: readonly Session[], now: number, later?: ReadonlyMap<string, LaterEntry>): string[] {
  const since = now - ASK_WINDOW_MS;
  // An ask's key is `asks:<session key>:ask:<when it was asked>`, and session keys hold colons.
  const parked = new Set<string>();
  for (const entry of later?.values() ?? []) {
    if (isDismissal(entry)) continue;
    const cut = entry.key.lastIndexOf(':ask:');
    if (!entry.key.startsWith('asks:') || cut < 0) continue;
    if (entry.wake === 'change' || (entry.until ?? 0) >= since) parked.add(entry.key.slice('asks:'.length, cut));
  }
  const chats: Array<{ key: string; activity: number }> = [];
  for (const session of sessions) {
    const key = getSessionKey(session);
    if (!key || !isChatSession(key) || isSpawnedSession(session)) continue;
    const activity = sessionActivity(session);
    if (activity !== undefined && (activity >= since || parked.has(key)) && activity <= now + 60_000) chats.push({ key, activity });
  }
  return chats.sort((a, b) => b.activity - a.activity).map((chat) => chat.key);
}

/** A summary that has settled whether its chat asks the operator something. */
function askSettled(summary: ThreadSummary): boolean {
  return summary.status !== 'error' && (summary.status === 'empty' || summary.lastSpeaker === 'operator' || summary.judged === true);
}

/** `read` with every chat whose summary has settled its ask added; `read` itself when none is new. */
export function asksRead(read: ReadonlySet<string>, summaries: Record<string, ThreadSummary>): ReadonlySet<string> {
  const added = Object.keys(summaries).filter((key) => !read.has(key) && askSettled(summaries[key]));
  return added.length === 0 ? read : new Set([...read, ...added]);
}

function agentName(agentId: string | null, names: ReadonlyMap<string, string>, sessions: readonly Session[]): string | undefined {
  if (!agentId) return undefined;
  const known = names.get(agentId)
    ?? sessions.find((session) => getSessionKey(session) === `agent:${agentId}:main`)?.identityName?.trim();
  return known && !isPlaceholderIdentityName(known) ? known : agentId;
}

export function buildBoard(input: BoardInput): Board {
  const { now, sessions, summaries, agentNames, busyState, agentStatus } = input;

  const byKey = new Map<string, Session>();
  for (const session of sessions) {
    const key = getSessionKey(session);
    if (key) byKey.set(key, session);
  }
  const awaitingKeys: ReadonlySet<string> | undefined = !input.awaitingSessions
    ? undefined
    : input.awaitingSessions instanceof Set
      ? input.awaitingSessions
      : new Set(Object.entries(input.awaitingSessions as Record<string, boolean>).filter(([, value]) => value).map(([key]) => key));
  const rawLive = new Set([...byKey].filter(([, session]) => isSessionLive(session, busyState, agentStatus)).map(([key]) => key));
  const live = awaitingKeys?.size ? new Set([...rawLive].filter((key) => !awaitingKeys.has(key))) : rawLive;
  // Spawned sessions under each session: a chat with a working one under it is working.
  const spawnedUnder = new Map<string, string[]>();
  for (const [key, session] of byKey) {
    if (!isSpawnedSession(session)) continue;
    const parent = parentKeyOf(session);
    if (parent) spawnedUnder.set(parent, [...(spawnedUnder.get(parent) ?? []), key]);
  }
  const workingBelow = (key: string, seen = new Set<string>()): boolean => {
    for (const child of spawnedUnder.get(key) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      if (live.has(child) || workingBelow(child, seen)) return true;
    }
    return false;
  };

  // Chat asks: the chats the operator talks in from the last three days (or parked with Later),
  // not working, not failed, judged as asking.
  const sessionsStatus = input.sources.sessions;
  const asks: AttentionItem[] = [];
  let loading = false;
  let unreadable = false;
  for (const key of askChatKeys(sessions, now, input.later)) {
    const session = byKey.get(key)!;
    if (input.structured?.has(key)) continue;
    if (rawLive.has(key) || workingBelow(key)) continue;
    if (agentStatus[key]?.status === 'ERROR') continue;
    // Loading is a chat's first read only; read before, its last answer stands meanwhile.
    const read = input.asksRead?.has(key) ?? false;
    const asked = !input.summariesAsked || input.summariesAsked.has(key);
    const summary = input.summariesStale && !read ? undefined : summaries[key];
    if (!summary) {
      if (!asked) unreadable = true;
      else if (!read) loading = true;
      continue;
    }
    if (summary.status === 'error') {
      unreadable = true;
      if (!summary.judged || summary.lastSpeaker !== 'agent' || !summary.ask) continue;
    } else if (!askSettled(summary)) {
      // Out of the request, a pending answer will never be written over: not read.
      if (summary.status === 'ready' || !asked) unreadable = true;
      else if (!read) loading = true;
      continue;
    }
    if (!summary.judged || summary.lastSpeaker !== 'agent' || !summary.ask) continue;
    const agentId = getSessionAgentId(key);
    const name = agentName(agentId, agentNames, sessions) ?? 'Agent';
    const askedAt = summary.lastAt ?? sessionActivity(session) ?? now;
    asks.push({
      // The asking message names the item, so a new question is a new item.
      key: `asks:${key}:ask:${askedAt}`,
      source: 'asks',
      sourceId: key,
      kind: 'ask',
      section: 'decide',
      title: name,
      ownerId: agentId ?? undefined,
      updatedAt: askedAt,
      priority: 'normal',
      freshness: 'live',
      open: { type: 'session', key },
      detail: {
        ask: summary.ask,
        sessionKey: key,
        ...(isTopLevelAgentSessionKey(key) ? {} : { chatName: sessionDisplayName(key, { tasks: input.tasks, crons: input.crons, sessions, agentNames }) }),
      },
    });
  }
  // The question the operator is answering stays as it was, in place of what its chat says now
  // (working, or no longer asking), until a new question from the agent takes its place.
  const answered = new Set<string>();
  for (const [key, { item: held }] of input.answering ?? []) {
    if (!held) continue;
    const current = asks.findIndex((item) => item.detail.sessionKey === key);
    if (current >= 0 && asks[current].key !== held.key) continue;
    if (current >= 0) asks[current] = held;
    else asks.push(held);
    answered.add(held.key);
  }
  // Asks can only be judged once the sessions are known; until then they share their status.
  const asksStatus: SourceStatus = sessionsStatus.state !== 'live'
    ? sessionsStatus
    : loading ? { state: 'loading' } : unreadable ? { state: 'error' } : { state: 'live', checkedAt: now };

  const built = buildAttention({ ...input, asks, sources: { ...input.sources, asks: asksStatus } });

  // Later: parked decisions and failures leave their lanes while their entries hold them.
  const tasksById = new Map(input.tasks.map((task) => [task.id, task] as const));
  const stampOf = (item: AttentionItem) => changeStamp(item, byKey, tasksById);
  const later: ParkedItem[] = [];
  const parkedIn = (lane: ParkedItem['lane']) => (item: AttentionItem) => {
    // Its Later entry, or its dismissal (a review's is kept under the task version it showed).
    const entry = [laterKeyOf(item), dismissKeyOf(item)]
      .map((key) => input.later?.get(key))
      .find((candidate) => candidate && isParked(candidate, stampOf(item), now));
    if (!entry) return true;
    later.push({ item, entry, lane });
    return false;
  };
  const decide = built.decide.filter(parkedIn('waiting'));
  const blocked = built.blocked.filter((item) => item.kind === 'gone-quiet' || parkedIn('failing')(item));
  later.sort((a, b) => a.entry.parkedAt - b.entry.parkedAt || a.item.key.localeCompare(b.item.key));
  // A question being answered keeps its place on the board but does not wait on the operator.
  const brief = later.length === 0 && answered.size === 0 ? built : {
    ...built,
    decide,
    blocked,
    allClear: built.allClear || (sourcesAllLive(built.sources) && decide.every((item) => answered.has(item.key)) && blocked.length === 0 && built.progress.length === 0),
  };
  const parkedKeys = new Set(later.map((entry) => entry.item.key));

  const quiet = [...brief.blocked, ...brief.seen.blocked].filter((item) => item.kind === 'gone-quiet');
  const lanes: Record<Lane, AttentionItem[]> = {
    failing: failingItems(brief.blocked),
    waiting: brief.decide.filter((item) => !answered.has(item.key)),
    working: [...brief.progress, ...quiet].filter((item) => !awaitingKeys?.has(item.detail.sessionKey ?? '')),
    done: brief.finished,
  };

  // Each chat's turn: failing, held by a decision, working (itself or a subagent under it), or asking.
  const chats = new Map<string, ChatState>();
  const set = (key: string | undefined, state: ChatState) => {
    if (key && !chats.has(key)) chats.set(key, state);
  };
  const failingNow = failingItems([...brief.blocked, ...brief.seen.blocked]).filter((item) => !parkedKeys.has(item.key));
  for (const item of failingNow) set(item.detail.sessionKey, { lane: 'failing' });
  for (const { item, lane } of later) {
    if (lane === 'failing') set(item.detail.sessionKey, { lane: null, parked: true });
  }
  for (const item of lanes.waiting) {
    if (item.kind !== 'ask') set(item.detail.sessionKey, { lane: 'waiting', why: KIND_WORD[item.kind] });
  }
  if (awaitingKeys?.size) {
    for (const key of byKey.keys()) {
      if (awaitingKeys.has(key)) set(key, { lane: 'waiting', why: 'Question' });
    }
  }
  for (const key of byKey.keys()) {
    if (live.has(key) || workingBelow(key)) set(key, { lane: 'working' });
  }
  for (const item of asks) {
    if (!parkedKeys.has(item.key) && !answered.has(item.key)) set(item.detail.sessionKey, { lane: 'waiting', ask: item.detail.ask });
  }

  const agents = awaitingKeys?.size
    ? buildAgents({
        brief: {
          ...brief,
          progress: brief.progress.filter((item) => !awaitingKeys.has(item.detail.sessionKey ?? '')),
          blocked: brief.blocked.filter((item) => item.kind !== 'gone-quiet' || !awaitingKeys.has(item.detail.sessionKey ?? '')),
          seen: {
            ...brief.seen,
            blocked: brief.seen.blocked.filter((item) => item.kind !== 'gone-quiet' || !awaitingKeys.has(item.detail.sessionKey ?? '')),
          },
        },
        sessions: sessions.map((session) => {
          const key = getSessionKey(session);
          if (!key || !awaitingKeys.has(key)) return session;
          return {
            ...session,
            hasActiveRun: false,
            busy: false,
            processing: false,
            state: session.state === 'running' ? undefined : session.state,
            agentState: session.agentState === 'running' ? undefined : session.agentState,
            status: session.status === 'running' || session.status === 'busy' || session.status === 'queued' ? undefined : session.status,
          };
        }),
        agentStatus: Object.fromEntries(
          Object.entries(agentStatus).filter(([key, value]) => !awaitingKeys.has(key) || value.status === 'ERROR'),
        ),
        busyState: Object.fromEntries(
          Object.entries(busyState).filter(([key]) => !awaitingKeys.has(key)),
        ),
        agentNames,
        now,
      })
    : buildAgents({ brief, sessions, agentStatus, busyState, agentNames, now });

  const entries: BoardEntry[] = [];
  for (const lane of LANES) {
    for (const item of lanes[lane]) {
      const sessionKey = item.detail.sessionKey;
      const session = sessionKey ? byKey.get(sessionKey) : undefined;
      entries.push({
        key: item.key,
        lane,
        item,
        agentId: item.ownerId ?? (sessionKey ? getSessionAgentId(sessionKey) ?? undefined : undefined),
        sessionKey,
        parentKey: session && isSpawnedSession(session) ? parentKeyOf(session) : undefined,
        at: item.updatedAt,
      });
    }
  }

  return {
    brief,
    lanes,
    failingNow,
    entries,
    chats,
    agents,
    counts: {
      failing: lanes.failing.length,
      waiting: lanes.waiting.length,
      working: agents.filter((line) => line.state !== 'idle').length,
      agents: new Set(agents.map((line) => line.agentId).filter(Boolean)).size,
    },
    later,
    answered,
    stampOf,
  };
}
