import { useEffect, useState } from 'react';

/**
 * Whether this Nerve server can send back a file that came with a chat prompt
 * (GET /api/chat-attachment): only when the Gateway keeps its files on the same
 * machine. Asked once per page load, and only when a message carries such a file.
 */
let availability: Promise<boolean> | null = null;

function askServer(): Promise<boolean> {
  availability ??= fetch('/api/chat-attachment/status')
    .then((response) => (response.ok ? response.json() : null))
    .then((body: { available?: unknown } | null) => body?.available === true)
    .catch(() => false);
  return availability;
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
