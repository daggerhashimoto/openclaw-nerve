/** A gateway refusal may delay a scheduled read, never speed it up. Cap hints before the
 * signed 32-bit timer limit so an oversized delay cannot turn into an immediate retry. */
export function pollDelayMs(baseMs: number, err: unknown): number {
  const hint = (err as { retryAfterMs?: unknown } | null)?.retryAfterMs;
  return typeof hint === 'number' && Number.isSafeInteger(hint) && hint >= 0
    ? Math.max(baseMs, Math.min(hint, 2_147_483_647)) : baseMs;
}
