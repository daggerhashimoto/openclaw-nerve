import { useCallback, useEffect, useRef, useState } from 'react';
import { subscribeToOnlineStatus } from '@/pwa/online';

/**
 * Nothing heard for this long, and Nerve is asked whether it is still there. A little more than a third
 * of the 30 seconds between two ticks of the gateway, so that the tick comes before a third question.
 */
const QUIET_MS = 10_500;
/** How long it may take to answer. With the wait before it, a cut cable shows within 15 seconds. */
const ANSWER_MS = 4_000;
/** How often a line that hangs is looked at again. */
const AGAIN_MS = 2_500;
/** Any answer will do. This one costs the server nothing. */
const PROBE_URL = '/api/version';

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

const visible = () => document.visibilityState !== 'hidden';

export interface HangingLine {
  /** When the gateway was last heard on the line that hangs, or null while it does not. */
  since: number | null;
  /** Asks now. */
  look: () => void;
}

/**
 * Whether the line to Nerve hangs: the socket still counts as open, but nothing comes through. The
 * socket itself finds out after three missed heartbeats, a minute and a half. A cut cable has to show
 * sooner, so after a while without a word Nerve is asked for one. Its answer is a word too, and the
 * next quiet spell begins with it, so an idle page asks a few times a minute and a busy one never.
 *
 * There is one of these for the whole app (GatewayContext), so that no two parts say different things.
 */
export function useHangingLine(watch: boolean, heardAt: () => number | null): HangingLine {
  const [since, setSince] = useState<number | null>(null);
  const hanging = useRef(false);
  const asking = useRef(false);
  /** When Nerve last answered the question. */
  const answeredAt = useRef(0);
  const watching = useRef(watch);

  const say = useCallback((next: number | null) => {
    hanging.current = next !== null;
    setSince(next);
  }, []);

  const look = useCallback(async () => {
    if (asking.current) return;
    asking.current = true;
    const before = heardAt();
    const there = await answers();
    asking.current = false;
    if (there) answeredAt.current = Date.now();
    if (!watching.current) return;
    // A frame that came meanwhile says more than the answer
    const heard = heardAt();
    say(there || (heard ?? 0) > (before ?? 0) ? null : heard ?? Date.now());
  }, [heardAt, say]);

  useEffect(() => {
    watching.current = watch;
    if (!watch) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const quietFor = () => Date.now() - Math.max(heardAt() ?? 0, answeredAt.current);
    // Nobody looks at a hidden page, and before the first word there is no line that could hang
    const mayAsk = () => heardAt() !== null && visible();
    const next = () => {
      timer = setTimeout(check, hanging.current || !mayAsk() ? AGAIN_MS : Math.max(0, QUIET_MS - quietFor()));
    };
    const check = async () => {
      if (mayAsk() && (hanging.current || quietFor() >= QUIET_MS)) await look();
      if (!stopped) next();
    };
    const again = () => { void look(); };
    next();
    const offline = subscribeToOnlineStatus(again);
    return () => {
      stopped = true;
      watching.current = false;
      clearTimeout(timer);
      offline();
      say(null);
    };
  }, [watch, heardAt, look, say]);

  return { since: watch ? since : null, look };
}
