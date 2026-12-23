/**
 * The board's counts as the Desk's heading would show them, read while the Desk is off screen.
 *
 * The same derivation the Desk runs ({@link buildBoard}, {@link buildWorkingSlots}), without what
 * only exists while a person is looking at it: arrivals held behind the "new" pill, rows hidden
 * while a click is sent, questions being answered in place. Failing is what fails and is not
 * marked seen or parked; waiting is the questions agents put through `ask_user`, the decisions
 * (approvals, reviews, proposals) and the chat questions the Desk had already read
 * ({@link ./carriedAsks}); working is the number of things running. Pure.
 */

import { rosterAttention } from './rosterAttention';
import type { KanbanProposal } from '@/features/kanban/hooks/useProposals';
import type { KanbanTask } from '@/features/kanban/types';
import { getSessionAgentId, isPlaceholderIdentityName, isTopLevelAgentSessionKey } from '@/features/sessions/sessionKeys';
import type { QuestionPrompt } from '@/features/questions/questionModel';
import type { CronJob } from '@/features/workspace/hooks/useCrons';
import type { FleetCounts } from '@/lib/paneState';
import { getSessionKey, type GranularAgentState, type Session } from '@/types';
import { fleetThings, type FleetThings } from './boardFleet';
import { askChatKeys, buildBoard } from './buildBoard';
import { standingAsks, type CarriedAsk } from './carriedAsks';
import type { ExecApproval } from './execApprovals';
import { questionNavKey } from './itemCommands';
import { isParked, type LaterEntry } from './later';
import { buildWorkingSlots } from './slots/buildWorkingSlots';
import type { AttentionSources } from './types';
import { asideOf, type Aside } from '@/features/workspace/panel/signals';

export interface BackgroundFleetInput {
  now: number;
  lastLook: number | null;
  seen: ReadonlySet<string>;
  tasks: KanbanTask[];
  proposals: KanbanProposal[];
  crons: CronJob[];
  approvals: ExecApproval[];
  sessions: Session[];
  agentStatus: Record<string, GranularAgentState>;
  busyState: Record<string, boolean>;
  sources: AttentionSources;
  later: ReadonlyMap<string, LaterEntry>;
  /** Every prompt the question store holds; the pending, unexpired ones count. */
  prompts: readonly QuestionPrompt[];
  /** The chat questions the Desk last read. */
  carried: ReadonlyMap<string, CarriedAsk>;
}

function agentNamesOf(sessions: readonly Session[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const session of sessions) {
    const key = getSessionKey(session);
    if (!key || !isTopLevelAgentSessionKey(key)) continue;
    const id = getSessionAgentId(key);
    if (id && session.identityName && !isPlaceholderIdentityName(session.identityName)) {
      names.set(id, session.identityName.trim());
    }
  }
  return names;
}

/** The counts, and what was set aside and is in none of them. */
export interface BackgroundFleet extends FleetCounts {
  /** What failed and what works, one by one. */
  things: FleetThings;
  aside: Aside;
}

export function backgroundFleet(input: BackgroundFleetInput): BackgroundFleet {
  const { now, sessions, agentStatus, busyState, later } = input;
  const pending = input.prompts.filter(
    (prompt) => prompt.status === 'pending' && (prompt.expiresAtMs === undefined || prompt.expiresAtMs > now),
  );
  const promptSessions = new Set(pending.flatMap((prompt) => (prompt.sessionKey ? [prompt.sessionKey] : [])));
  const flags = rosterAttention(sessions, now).filter(flag => !promptSessions.has(flag.key));
  const agentNames = agentNamesOf(sessions);
  const board = buildBoard({
    now,
    lastLook: input.lastLook,
    seen: input.seen,
    tasks: input.tasks,
    proposals: input.proposals,
    crons: input.crons,
    approvals: input.approvals,
    sessions,
    agentStatus,
    busyState,
    sources: input.sources,
    summaries: standingAsks(input.carried, sessions),
    // No chat is read off screen: every one reads as read, with the question it carries or none.
    asksRead: new Set(askChatKeys(sessions, now, later)),
    agentNames,
    later,
    structured: new Set([...promptSessions, ...flags.map(flag => flag.key)]),
    awaitingSessions: promptSessions,
  });
  // A question parked with Later is out until its time comes.
  const parked = pending.filter((prompt) => {
    const entry = later.get(questionNavKey(prompt.id));
    return entry && isParked(entry, prompt.createdAtMs, now);
  });
  const questions = pending.filter((prompt) => !parked.includes(prompt));
  // A chat's own question yields to the `ask_user` question its session holds: one thing, once.
  const decisions = board.lanes.waiting.filter(
    (item) => !(item.kind === 'ask' && promptSessions.has(item.detail.sessionKey ?? '')),
  );
  const slots = buildWorkingSlots({
    brief: board.brief,
    sessions,
    agentStatus,
    busyState,
    agentNames,
    awaiting: promptSessions,
  });
  return {
    total: Math.max(board.counts.agents, slots.agentCount + slots.idle.length),
    running: slots.slotCount,
    waiting: questions.length + decisions.length + flags.length,
    failed: board.lanes.failing.length,
    things: fleetThings(board.lanes.failing, slots),
    aside: asideOf([
      ...board.later.map(({ item }) => item),
      ...parked.map(({ id, sessionKey }) => ({ source: 'asks', sourceId: id, detail: { sessionKey } })),
    ]),
  };
}
