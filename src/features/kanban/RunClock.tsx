import { useEffect, useState } from 'react';
import { formatRunningClock } from '@/lib/timeWords';
import { cn } from '@/lib/utils';

/** How long a run has been going, counting: 5:07. It owns its ticks, so nothing around it is drawn again. */
export function RunClock({ since, className }: { since: number; className?: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span className={cn('type-mono text-live-text', className)}>{formatRunningClock(Math.max(0, now - since))}</span>;
}
