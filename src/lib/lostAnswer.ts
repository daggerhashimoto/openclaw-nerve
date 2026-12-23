/** What the socket rejects a request with when it went out and its answer was lost (see useWebSocket). */
const LOST = new Set(['WebSocket disconnected', 'Disconnected', 'Timeout']);

/** Whether a request may have been taken although it failed: nobody knows until the gateway is asked again. */
export function isLostAnswer(error: unknown): boolean {
  return LOST.has(error instanceof Error ? error.message : String(error));
}
