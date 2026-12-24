import { useEffect, useState } from 'react';
import { formatTimeLeft } from '@/lib/timeWords';
import { cn } from '@/lib/utils';

interface TimeLeftProps {
  /** Epoch ms. Without one nobody knows the end, and nothing shows. */
  until?: number;
  className?: string;
}

/** What is left until something runs out: "11 min left", and "1:48 left" under two minutes. */
export function TimeLeft({ until, className }: TimeLeftProps) {
  // The words, and not the time: they stay the same for a minute, and then nothing is drawn again
  const [words, setWords] = useState(() => (until === undefined ? '' : formatTimeLeft(until - Date.now())));
  useEffect(() => {
    if (until === undefined) return;
    const tick = () => setWords(formatTimeLeft(until - Date.now()));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [until]);
  if (until === undefined) return null;
  return <span className={cn('type-mono whitespace-nowrap', className)} title="Time left to answer">{words}</span>;
}
