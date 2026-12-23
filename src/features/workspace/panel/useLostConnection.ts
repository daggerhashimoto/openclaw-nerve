import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useGateway } from '@/contexts/GatewayContext';

/** "Trying now." stands at least this long, or an attempt refused at once would look like no attempt. */
const SEEN_MS = 800;

export interface LostConnection {
  /** When the gateway was last heard, while it is gone. Null while connected, and before the first connection. */
  since: number | null;
  /** Try now was pressed, and its attempt is under way. */
  trying: boolean;
  tryNow: () => void;
}

/** What the panels need to know about a gateway that is gone: since when, and how to try again. */
export function useLostConnection(): LostConnection {
  const { lostAt = null, retryNow, reconnectAttempt } = useGateway();
  const [asked, setAsked] = useState(false);

  // The first moment stands: a line that hangs and then closes went only once
  const [since, setSince] = useState(lostAt);
  const kept = lostAt === null ? null : since ?? lostAt;
  if (kept !== since) setSince(kept);

  // The attempt that a press started is over when it is counted, or when nothing came of it for a while
  if (asked && kept === null) setAsked(false);
  const failedAttempts = useRef(reconnectAttempt);
  const askedAt = useRef(0);
  useEffect(() => {
    const failed = reconnectAttempt > failedAttempts.current;
    failedAttempts.current = reconnectAttempt;
    if (!failed) return;
    const timer = setTimeout(() => setAsked(false), Math.max(0, askedAt.current + SEEN_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [reconnectAttempt]);
  useEffect(() => {
    if (!asked) return;
    const timer = setTimeout(() => setAsked(false), 10_000);
    return () => clearTimeout(timer);
  }, [asked]);

  const tryNow = useCallback(() => {
    askedAt.current = Date.now();
    setAsked(true);
    retryNow();
  }, [retryNow]);

  return useMemo(() => ({ since: kept, trying: asked && kept !== null, tryNow }), [kept, asked, tryNow]);
}
