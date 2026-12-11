/**
 * Usage: seam for HS-06.
 *
 * HS-06 adds `sessions.usage` and `usage.status` here, from the token and cost columns of Hermes
 * sessions, and flips their manifest entries. Until then the group advertises nothing and Nerve
 * falls back to its transcript scan (server/lib/gateway-usage.ts).
 */
import { defineGroup } from './context.js';

export const group = defineGroup({
  name: 'usage',
  handlers: {},
});
