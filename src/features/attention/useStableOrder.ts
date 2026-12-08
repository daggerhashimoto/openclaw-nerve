import { useLayoutEffect, useMemo, useState } from 'react';
import type { AttentionItem } from './types';

interface OrderState {
  epoch: number | string;
  /** Item keys in the order the operator first saw them, later arrivals appended. */
  order: string[];
  /** Keys present when the epoch began; every other key in `order` arrived later. */
  baseline: ReadonlySet<string>;
}

export interface StableOrder<T extends { key: string } = AttentionItem> {
  items: T[];
  newKeys: ReadonlySet<string>;
}

/**
 * Stores the last committed value without triggering a synchronous render-phase setState restart.
 * Reads are pure during render; writes only happen on commit in useLayoutEffect.
 */
export function createCommittedCell<T>(initial: T) {
  let value = initial;
  return {
    read: () => value,
    commit: (next: T) => {
      value = next;
    },
  };
}

const keysOf = (items: { key: string }[]): string[] => items.map((item) => item.key);

function startEpoch(items: { key: string }[], epoch: number | string): OrderState {
  const order = keysOf(items);
  return { epoch, order, baseline: new Set(order) };
}

/**
 * Keeps cards where the operator first saw them while a brief is open, so a poll refresh never
 * moves a card under the pointer. Items that arrive later are appended in ranked order and
 * reported in `newKeys`; items that leave the input are dropped. A new `epoch` (the view being
 * opened again, or an explicit refresh) takes the incoming ranked order as the new baseline.
 */
export function useStableOrder<T extends { key: string } = AttentionItem>(items: T[], epoch: number | string): StableOrder<T> {
  const [cell] = useState(() => createCommittedCell<OrderState | null>(null));
  const prev = cell.read();

  let current: OrderState;
  if (!prev || prev.epoch !== epoch) {
    current = startEpoch(items, epoch);
  } else {
    const known = new Set(prev.order);
    const arrived = keysOf(items).filter((key) => !known.has(key));
    current = arrived.length > 0 ? { ...prev, order: [...prev.order, ...arrived] } : prev;
  }

  useLayoutEffect(() => {
    cell.commit(current);
  });

  return useMemo(() => {
    const byKey = new Map(items.map((item) => [item.key, item] as const));
    const ordered: T[] = [];
    const newKeys = new Set<string>();
    for (const key of current.order) {
      const item = byKey.get(key);
      if (!item) continue;
      ordered.push(item);
      if (!current.baseline.has(key)) newKeys.add(key);
    }
    return { items: ordered, newKeys };
  }, [items, current]);
}
