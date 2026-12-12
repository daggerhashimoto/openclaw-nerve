/**
 * Agents (HS-02): `agents.list` answers with the one agent this sidecar fronts. One sidecar runs one
 * Hermes profile; `agents.create` and `agents.delete` are out of scope in v1.
 *
 * Nerve reads the agent ids (the roster its colours are planned from) and `identity.name` (what it
 * shows for the agent, src/contexts/SessionContext.tsx `readAgentIdentityNames`,
 * server/lib/agent-names.ts `parseAgentNames`), and `workspace` for its remove dialog.
 *
 * - `id` is the configured agent id (`HERMES_SIDECAR_AGENT_ID`), the one every session key names.
 * - The name is `HERMES_SIDECAR_AGENT_NAME` (default "Hermes"). Hermes keeps a profile's display
 *   name and description in its `profile.yaml` (hermes_cli/profiles.py:877), but no API route serves
 *   them (gateway/platforms/api_server.py:1547 `_http_route_table`), so the sidecar cannot read them.
 * - Nothing else is claimed: no workspace (Hermes has no file API), no model (Nerve does not read
 *   one here; `status` and `models.list` report Hermes' default model).
 *
 * Shape: AgentsListResult in @openclaw/gateway-protocol 2026.12.2.
 */
import { defineSettings } from '../settings.js';
import { defineGroup, type Handler } from './context.js';

export const DEFAULT_AGENT_NAME = 'Hermes';

export const settings = defineSettings('agents', (read) => ({
  name: read.string('HERMES_SIDECAR_AGENT_NAME', {
    default: DEFAULT_AGENT_NAME,
    maxLength: 64,
    // Printable text: it is shown in Nerve's roster and sent in a phone's incoming-call screen
    pattern: /^\P{Cc}+$/u,
    patternHint: 'must be printable text',
  }) ?? DEFAULT_AGENT_NAME,
}));

const list: Handler = (_params, ctx) => {
  // A sidecar started with stand-in groups (tests) may not have declared these settings
  const name = ctx.settings.has(settings) ? ctx.settings.get(settings).name : DEFAULT_AGENT_NAME;
  return {
    defaultId: ctx.agentId,
    mainKey: 'main',
    scope: 'per-sender',
    agents: [{ id: ctx.agentId, name, identity: { name, emoji: '☤' } }],
  };
};

export const group = defineGroup({
  name: 'agents',
  settings,
  handlers: {
    'agents.list': list,
  },
});
