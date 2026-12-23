import { useLayoutEffect, useMemo, useState } from 'react';
import type { ChatMsg } from '../types';
import { groupTurns, type TurnGroup } from './groups';
import { buildTurns, sentKeyOf, type Turn } from './turns';

const NO_KEYS: ReadonlySet<string> = new Set();

/** The turns of some rows. Turns whose rows did not change stay the same objects from one call to the next. */
export function useTurns(rows: readonly ChatMsg[], { steered = NO_KEYS, waiting = NO_KEYS }: {
  steered?: ReadonlySet<string>;
  /** Send keys of messages that still wait: the message box shows those. */
  waiting?: ReadonlySet<string>;
} = {}): readonly Turn[] {
  const [kept] = useState<{ turns: readonly Turn[] }>(() => ({ turns: [] }));
  const turns = useMemo(() => {
    const shown = waiting.size === 0 ? rows : rows.filter((row) => row.role !== 'user' || !waiting.has(sentKeyOf(row) ?? ''));
    return buildTurns(shown, { steered, previous: kept.turns });
  }, [rows, steered, waiting, kept]);
  useLayoutEffect(() => {
    // eslint-disable-next-line react-hooks/immutability -- a cache, read only by the next build
    kept.turns = turns;
  }, [kept, turns]);
  return turns;
}

/** Turns in groups that rest together. A turn stays in its group for as long as it is on the page. */
export function useTurnGroups(turns: readonly Turn[]): readonly TurnGroup[] {
  const [kept] = useState<{ groups: readonly TurnGroup[] }>(() => ({ groups: [] }));
  const groups = useMemo(() => groupTurns(turns, kept.groups), [turns, kept]);
  useLayoutEffect(() => {
    // eslint-disable-next-line react-hooks/immutability -- a cache, read only by the next build
    kept.groups = groups;
  }, [kept, groups]);
  return groups;
}
