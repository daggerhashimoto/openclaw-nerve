import { useState } from 'react';

/**
 * What was known when `hold` began, for as long as it lasts. When a line drops, what came over it
 * (questions, for one) is let go in the render after the one that says so, so the first render that
 * holds still has it.
 */
export function useKept<T>(value: T, hold: boolean): T {
  const [kept, setKept] = useState<{ value: T } | null>(null);
  if (hold && !kept) setKept({ value });
  if (!hold && kept) setKept(null);
  return hold && kept ? kept.value : value;
}
