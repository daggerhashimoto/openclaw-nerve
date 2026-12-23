/**
 * Turns in groups of a few. A group that is out of view rests as a whole, so the browser has a handful of
 * boxes to look after while a long chat scrolls, not one for every turn.
 *
 * A turn never changes its group: it would be drawn anew and forget what was opened in it. Turns that come
 * in above get groups of their own, those that come in below fill the last one first.
 */

import type { Turn } from './turns';

/** A group wakes up as a whole, so it is small enough to be laid out within a frame. */
export const GROUP_SIZE = 12;

export interface TurnGroup {
  id: number;
  turns: readonly Turn[];
}

/** Even groups, so that a page of older messages does not leave one with a single turn. */
function inGroups(turns: readonly Turn[], nextId: () => number): TurnGroup[] {
  const count = Math.ceil(turns.length / GROUP_SIZE - 0.5) || (turns.length > 0 ? 1 : 0);
  const cut = (g: number) => Math.round((g * turns.length) / count);
  return Array.from({ length: count }, (_, g) => ({ id: nextId(), turns: turns.slice(cut(g), cut(g + 1)) }));
}

const isSame = (a: TurnGroup, turns: readonly Turn[]) => a.turns.length === turns.length && a.turns.every((turn, i) => turn === turns[i]);

/** The groups of some turns; those that hold what they held stay the same objects. */
export function groupTurns(turns: readonly Turn[], previous: readonly TurnGroup[] = []): readonly TurnGroup[] {
  let last = previous.reduce((most, { id }) => Math.max(most, id), 0);
  const next = () => { last += 1; return last; };
  const homes = new Map(previous.flatMap(({ id, turns: held }) => held.map(({ key }) => [key, id] as const)));
  const first = turns.findIndex(({ key }) => homes.has(key));
  if (first < 0) return inGroups(turns, next);

  const groups: { id: number; turns: Turn[] }[] = [];
  for (const turn of turns.slice(first)) {
    const open = groups.at(-1);
    const home = homes.get(turn.key);
    if (home !== undefined && home !== open?.id && !groups.some(({ id }) => id === home)) groups.push({ id: home, turns: [turn] });
    else if (open && (home !== undefined || open.turns.length < GROUP_SIZE)) open.turns.push(turn);
    else groups.push({ id: next(), turns: [turn] });
  }
  const before = new Map(previous.map((group) => [group.id, group]));
  const kept = groups.map((group) => {
    const was = before.get(group.id);
    return was && isSame(was, group.turns) ? was : group;
  });
  const all = [...inGroups(turns.slice(0, first), next), ...kept];
  return all.length === previous.length && all.every((group, i) => group === previous[i]) ? previous : all;
}
