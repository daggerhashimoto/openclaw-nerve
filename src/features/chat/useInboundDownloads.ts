import { useEffect, useState } from 'react';

/**
 * Whether this Nerve server can send back a file that came with a chat prompt
 * (GET /api/chat-attachment): only when the Gateway keeps its files on the same
 * machine. Asked once per page load, and only when a message carries such a file. An
 * answer from the server is kept (yes or no); a request that failed, or was not
 * answered with a success, is not, so a later mount asks again instead of hiding the
 * links until the page reloads.
 */
let availability: Promise<boolean> | null = null;

function askServer(): Promise<boolean> {
  if (availability) return availability;
  const asked: Promise<boolean> = fetch('/api/chat-attachment/status')
    .then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json() as Promise<{ available?: unknown } | null>;
    })
    .then((body) => body?.available === true)
    .catch(() => {
      if (availability === asked) availability = null;
      return false;
    });
  availability = asked;
  return asked;
}

export function resetInboundDownloadsForTests() {
  availability = null;
}

/** True once the server has said it can serve inbound files; false while it has not or when it cannot. */
export function useInboundDownloads(wanted: boolean): boolean {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    if (!wanted) return;
    let cancelled = false;
    void askServer().then((value) => { if (!cancelled) setAvailable(value); });
    return () => { cancelled = true; };
  }, [wanted]);
  return wanted && available;
}
