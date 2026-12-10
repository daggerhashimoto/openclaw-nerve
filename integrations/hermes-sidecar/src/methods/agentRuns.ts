/**
 * `agent` (Desk thread summaries, server/lib/attention-summaries.ts): seam for HS-02, in a group of
 * its own so that it can be off while the rest of HS-02's methods are on.
 *
 * Nerve calls `agent` with `modelRun: true, promptMode: 'none'`, a bare model call on OpenClaw.
 * Hermes has no such call: an API run always gets the toolsets configured for the API platform
 * (gateway/platforms/api_server.py:2215), so here `agent` is a full agent turn with tools, over text
 * that can hold content from web pages and files. It is off unless a setting turns it on: HS-02
 * adds the handler, that setting and `enabled` here, and flips the manifest entry. Until then the
 * group has no handlers and advertises nothing.
 */
import { defineGroup } from './context.js';

export const group = defineGroup({
  name: 'agentRuns',
  handlers: {},
});
