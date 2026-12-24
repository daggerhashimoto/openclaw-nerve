import { useEffect, useState } from 'react';
import { isTimeZone } from '../schedule';

let known: string | undefined;

/**
 * The time zone of the server, which a cron without a zone of its own follows. Undefined until it is
 * known: then nothing may be worked out for such a cron.
 */
export function useServerZone(): string | undefined {
  const [zone, setZone] = useState(known);
  useEffect(() => {
    if (known !== undefined) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch('/api/server-info', { signal: controller.signal });
        const { timezone } = await res.json() as { timezone?: unknown };
        if (typeof timezone !== 'string' || !isTimeZone(timezone)) return;
        known = timezone;
        setZone(timezone);
      } catch {
        // Not known, then. The next time the tab opens it is asked again.
      }
    })();
    return () => controller.abort();
  }, []);
  return zone;
}

/** Forget it (tests). */
export function resetServerZone(): void {
  known = undefined;
}
