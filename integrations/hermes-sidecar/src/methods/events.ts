/**
 * Session events: seam for HS-07.
 *
 * HS-07 adds `sessions.messages.subscribe` and `sessions.messages.unsubscribe` here, and sends
 * `session.message` / `sessions.changed` for turns started outside the sidecar (Hermes' own apps,
 * its CLI, crons), by polling Hermes or following its WebSocket gateway from an `attach`. Runs the
 * sidecar starts already end with a `sessions.changed` nudge (core/runManager.ts). Until then the
 * group advertises nothing and Nerve's subscribe call fails quietly (src/contexts/ChatContext.tsx).
 */
import { defineGroup } from './context.js';

export const group = defineGroup({
  name: 'events',
  handlers: {},
});
