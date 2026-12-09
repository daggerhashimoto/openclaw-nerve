/**
 * Agents: `agents.list` (HS-00) answers with the one agent this sidecar fronts. One sidecar runs
 * one Hermes profile. HS-02 fills the identity from the profile (name, model); `agents.create` and
 * `agents.delete` are out of scope in v1.
 *
 * Shape: AgentsListResult in @openclaw/gateway-protocol 2026.12.2, read by Nerve in
 * src/contexts/SessionContext.tsx.
 */
import { defineGroup, type Handler } from './context.js';

const list: Handler = (_params, ctx) => ({
  defaultId: ctx.agentId,
  mainKey: 'main',
  scope: 'per-sender',
  agents: [{ id: ctx.agentId, name: 'Hermes', identity: { name: 'Hermes', emoji: '☤' } }],
});

export const group = defineGroup({
  name: 'agents',
  handlers: {
    'agents.list': list,
  },
});
