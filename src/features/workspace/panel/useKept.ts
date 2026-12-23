import { useState } from 'react';

/** The last value from before `hold` began: what was known when the line went, while it is gone. */
export function useKept<T>(value: T, hold: boolean): T {
  const [kept, setKept] = useState(value);
  if (!hold && kept !== value) setKept(value);
  return hold ? kept : value;
}
