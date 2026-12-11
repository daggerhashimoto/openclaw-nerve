/**
 * Status: seam for HS-02 (roster, models, status).
 *
 * HS-02 adds `status` (polled by src/contexts/GatewayContext.tsx) and `agent` (Desk thread
 * summaries, server/lib/attention-summaries.ts) here and flips their manifest entries. Until then
 * the group has no handlers and advertises nothing.
 */
import { defineGroup } from './context.js';

export const group = defineGroup({
  name: 'status',
  handlers: {},
});
