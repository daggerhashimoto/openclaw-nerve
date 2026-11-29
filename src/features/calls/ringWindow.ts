/**
 * How long this device keeps ringing a call.
 *
 * The server ends a ring at `ringUntil`, a time on the server's clock. While
 * the call is shown as ringing, the server still counts its window as open, so
 * a `ringUntil` already in the past can only mean this device's clock runs
 * ahead, and one further away than the window itself means it runs behind.
 * Trusting either would silence a real call at once or let it ring for
 * minutes; the length of the window (two server timestamps, immune to the
 * device clock) is the bound then. Nerve's push worker and the Android app make
 * the same choice: a skewed phone must not silently drop calls.
 */

import type { CallRequest } from './types';

export function localRingMs(request: Pick<CallRequest, 'createdAt' | 'ringUntil'>, now: number): number {
  const remaining = request.ringUntil - now;
  const windowMs = request.ringUntil - request.createdAt;
  if (!(windowMs > 0)) return Math.max(0, remaining);
  return remaining > 0 ? Math.min(remaining, windowMs) : windowMs;
}
