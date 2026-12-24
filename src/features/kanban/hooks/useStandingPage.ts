import { useCallback, useState } from 'react';
import { isFinished, type ShownTask } from '../lib/taskState';

/**
 * The task whose page stands beside the list while none was opened: the one that needs you first, or
 * else the first in the list. It stays while it is there, also when something new needs you, so
 * nothing changes under somebody who reads or types. When it is finished or left, the next one follows.
 */
export function useStandingPage(ordered: readonly ShownTask[], needy: ShownTask | undefined): { id: string | null; leave: () => void } {
  const [id, setId] = useState<string | null>(null);
  const held = id === null ? undefined : ordered.find((task) => task.id === id);
  const next = held && !isFinished(held) ? held : needy ?? ordered.find((task) => !isFinished(task)) ?? ordered[0];
  const nextId = next?.id ?? null;
  if (nextId !== id) setId(nextId);
  const leave = useCallback(() => setId(null), []);
  return { id: nextId, leave };
}
