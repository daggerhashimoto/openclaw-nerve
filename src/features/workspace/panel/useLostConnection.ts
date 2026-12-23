import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useGateway } from '@/contexts/GatewayContext';
import { subscribeToOnlineStatus } from '@/pwa/online';

/** Nothing heard for this long, and Nerve is asked whether it is still there. */
const QUIET_MS = 7_000;
const LOOK_MS = 2_500;
const ANSWER_MS = 5_000;
/** "Trying now." stands at least this long, or an attempt refused at once would look like no attempt. */
const SEEN_MS = 800;
/** Any answer will do. This one costs the server nothing. */
const PROBE_URL = '/api/version';

export interface LostConnection {
  /** When the gateway was last heard, while it is gone. Null while connected, and before the first connection. */
  since: number | null;
  /** Try now was pressed, and its attempt is under way. */
  trying: boolean;
  tryNow: () => void;
}

async function answers(): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ANSWER_MS);
  try {
    await fetch(PROBE_URL, { cache: 'no-store', signal: controller.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether the line to Nerve hangs: the socket still counts as open, but nothing comes through. The
 * socket itself finds out after three missed heartbeats, a minute and a half. A cut cable has to show
 * sooner, so when nothing was heard for a while Nerve is asked for a word, and only while it is quiet.
 */
function useHangingLine(watch: boolean, heardAt: (() => number | null) | undefined): { hanging: boolean; look: () => void } {
  const [hanging, setHanging] = useState(false);
  const asking = useRef(false);
  const hangingRef = useRef(false);

  const look = useCallback(async () => {
    if (asking.current) return;
    asking.current = true;
    const before = heardAt?.() ?? 0;
    const there = await answers();
    asking.current = false;
    // A frame that came meanwhile says more than the probe
    const next = !there && (heardAt?.() ?? 0) <= before;
    hangingRef.current = next;
    setHanging(next);
  }, [heardAt]);

  useEffect(() => {
    if (!watch) return;
    const visible = () => document.visibilityState !== 'hidden';
    const timer = setInterval(() => {
      const heard = heardAt?.();
      if (heard == null || !visible()) return;
      if (hangingRef.current || Date.now() - heard >= QUIET_MS) void look();
    }, LOOK_MS);
    const offline = subscribeToOnlineStatus(() => { void look(); });
    return () => {
      clearInterval(timer);
      offline();
      hangingRef.current = false;
      setHanging(false);
    };
  }, [watch, heardAt, look]);

  return { hanging: watch && hanging, look };
}

/** What the panels need to know about a gateway that is gone: since when, and how to try again. */
export function useLostConnection(): LostConnection {
  const { connectionState, lostAt = null, heardAt, retryNow, reconnectAttempt } = useGateway();
  const connected = connectionState === 'connected';
  const { hanging, look } = useHangingLine(connected, heardAt);
  const [asked, setAsked] = useState(false);

  // The first moment stands: a line that hangs and then closes went only once
  const now = lostAt ?? (hanging ? heardAt?.() ?? null : null);
  const [since, setSince] = useState(now);
  const kept = now === null ? null : since ?? now;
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
    if (connected) look();
    else retryNow();
  }, [connected, look, retryNow]);

  return useMemo(() => ({ since: kept, trying: asked && kept !== null, tryNow }), [kept, asked, tryNow]);
}
