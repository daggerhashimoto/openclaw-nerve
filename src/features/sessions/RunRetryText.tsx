import { useLayoutEffect, useState } from 'react';
import { retryWords } from '@/lib/runRetry';
import type { RunRetry } from '@/types';

/**
 * The gateway's sentence while a model provider fails, counting down to the next try. It owns its
 * ticks, so the row or header around it stays still. A screen reader gets the sentence once.
 */
export function RunRetryText({ retry, short = false, className }: { retry: RunRetry; short?: boolean; className?: string }) {
  const { retryAt } = retry;
  const [now, setNow] = useState(() => Date.now());
  useLayoutEffect(() => {
    if (retryAt === undefined) return;
    const tick = () => {
      setNow(Date.now());
      if (Date.now() >= retryAt) clearInterval(timer);
    };
    const timer = setInterval(tick, 1000);
    tick();
    return () => clearInterval(timer);
  }, [retryAt]);
  return (
    <span className={className} title={retry.message}>
      <span aria-hidden="true">{retryWords(retry, now, short)}</span>
      <span className="sr-only">{retry.message}</span>
    </span>
  );
}
