import type { FleetThing } from '@/features/attention/boardFleet';
import { onlyThese } from './onlyThese';
import { getRootAgentId } from './sessionKeys';
import { flattenAllTreeNodes, type TreeNode } from './sessionTree';

export interface FleetRows {
  rows: TreeNode[];
  /** Things without a row of their own in the list, by the key of the last row of their agent. */
  after: ReadonlyMap<string, readonly FleetThing[]>;
  /** Things whose agent the list does not have. */
  rest: readonly FleetThing[];
  /** How many things are shown: as many as the count says. */
  matches: number;
}

/**
 * Exactly what a count counts, as rows. A thing stands as its chat when the list has one that says the
 * same; every other one becomes a row of its own under its agent. `tree` holds the hidden chats too:
 * what was asked for is shown.
 */
export function fleetRows(tree: TreeNode[], things: readonly FleetThing[], says: (key: string) => boolean): FleetRows {
  const keys = flattenAllTreeNodes(tree).map(({ key }) => key);
  const chats = new Set<string>();
  const others: FleetThing[] = [];
  for (const thing of things) {
    const chat = keys.find((key) => !chats.has(key) && says(key)
      && (key === thing.sessionKey || (thing.cronId !== undefined && key.endsWith(`:cron:${thing.cronId}`))));
    if (chat) chats.add(chat);
    else others.push(thing);
  }
  const roots = new Map(tree.map(({ key }) => [getRootAgentId(key), key] as const));
  const rootOf = ({ agentId, sessionKey }: FleetThing) => roots.get(agentId ?? (sessionKey ? getRootAgentId(sessionKey) : null) ?? null);
  const wanted = new Set(others.flatMap((thing) => rootOf(thing) ?? []));
  const { rows } = onlyThese(tree, (key) => chats.has(key) || wanted.has(key));
  const after = new Map<string, FleetThing[]>();
  for (const thing of others) {
    const root = rootOf(thing);
    if (!root) continue;
    const at = rows.findIndex(({ key }) => key === root);
    let last = at;
    while (last + 1 < rows.length && rows[last + 1].depth > 0) last += 1;
    const { key } = rows[last];
    after.set(key, [...(after.get(key) ?? []), thing]);
  }
  return { rows, after, rest: others.filter((thing) => !rootOf(thing)), matches: things.length };
}
