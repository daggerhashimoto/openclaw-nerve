import type { Session } from '@/types';
import { getRootAgentId, getSessionType } from './sessionKeys';
import type { TreeNode } from './sessionTree';

const HOUR_MS = 3_600_000;

/** From an hour on: what ended just now may still be on its way to the chat that waits for it. */
export const SUBAGENT_AGES = [
  { value: 'hour', label: 'An hour', ms: HOUR_MS },
  { value: 'day', label: 'A day', ms: 24 * HOUR_MS },
  { value: 'week', label: 'A week', ms: 7 * 24 * HOUR_MS },
] as const;
export type SubagentAge = (typeof SUBAGENT_AGES)[number]['value'];

/** Why a subagent stays although it is old, in the order they are looked at. */
export type StayReason = 'open' | 'pinned' | 'working' | 'waiting' | 'inside';

const STAYS: Record<StayReason, (count: number) => string> = {
  open: () => 'the one that is open',
  pinned: (count) => `${count} pinned`,
  working: (count) => `${count} at work`,
  waiting: (count) => (count === 1 ? '1 that waits for you' : `${count} that wait for you`),
  inside: (count) => (count === 1 ? '1 with a chat inside that stays' : `${count} with chats inside that stay`),
};

export interface OldSubagentRules {
  /** One agent's, or everybody's. */
  agentId: string | null;
  age: SubagentAge;
  now: number;
  open: string;
  pinned: ReadonlySet<string>;
  working: ReadonlySet<string>;
  /** It asks something, wants to run a command, or its result is to be reviewed. */
  waiting: ReadonlySet<string>;
}

export interface OldSubagents {
  /** What can go, what is inside a chat before the chat itself. */
  go: Session[];
  /** What is old as well and stays. */
  stay: ReadonlyMap<StayReason, number>;
}

/** When a chat was last used, or undefined when the gateway does not say. */
export function lastUsed({ updatedAt, lastActivityAt, endedAt }: Session): number | undefined {
  const times = [updatedAt, lastActivityAt, endedAt].filter((time): time is number => typeof time === 'number' && Number.isFinite(time) && time > 0);
  return times.length > 0 ? Math.max(...times) : undefined;
}

/** The subagents that ended long enough ago and that nobody needs now. */
export function oldSubagents(tree: readonly TreeNode[], { agentId, age, now, open, pinned, working, waiting }: OldSubagentRules): OldSubagents {
  const before = now - SUBAGENT_AGES.find(({ value }) => value === age)!.ms;
  const go: Session[] = [];
  const stay = new Map<StayReason, number>();
  /** Whether the chat goes. What is inside goes first, and a chat never goes without all of it. */
  const visit = (node: TreeNode): boolean => {
    const empties = node.children.map(visit).every(Boolean);
    if (getSessionType(node.key) !== 'subagent') return false;
    const used = lastUsed(node.session);
    if (used === undefined || used > before) return false;
    const reason: StayReason | null = node.key === open ? 'open'
      : pinned.has(node.key) ? 'pinned'
        : working.has(node.key) ? 'working'
          : waiting.has(node.key) ? 'waiting'
            : empties ? null : 'inside';
    if (reason === null) go.push(node.session);
    else stay.set(reason, (stay.get(reason) ?? 0) + 1);
    return reason === null;
  };
  for (const root of tree) if (agentId === null || getRootAgentId(root.key) === agentId) visit(root);
  return { go, stay };
}

/** "3 stay: 1 pinned and 2 at work." */
export function stayWords(stay: ReadonlyMap<StayReason, number>): string {
  const all = [...stay.values()].reduce((sum, count) => sum + count, 0);
  if (all === 0) return '';
  const parts = (Object.keys(STAYS) as StayReason[]).flatMap((reason) => (stay.has(reason) ? [STAYS[reason](stay.get(reason)!)] : []));
  const said = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
  return `${all} old ${all === 1 ? 'one stays' : 'ones stay'}: ${said}.`;
}
