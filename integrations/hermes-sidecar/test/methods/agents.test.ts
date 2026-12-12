/**
 * agents.list.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from '../helpers/harness.js';
import { expectValidPayload } from '../helpers/schema.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

describe('agents.list', () => {
  it('names the agent Hermes by default, under the configured id', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_AGENT_ID: 'nous' } });
    const c = await h.client();
    const result = await c.request('agents.list', {});
    expectValidPayload('models', 'AgentsListResult', result);
    expect(result).toEqual({
      defaultId: 'nous',
      mainKey: 'main',
      scope: 'per-sender',
      agents: [{ id: 'nous', name: 'Hermes', identity: { name: 'Hermes', emoji: '☤' } }],
    });
  });

  it('takes the name from HERMES_SIDECAR_AGENT_NAME', async () => {
    h = await startHarness({ env: { HERMES_SIDECAR_AGENT_NAME: 'Atlas' } });
    const c = await h.client();
    const result = await c.request('agents.list', {}) as { agents: Array<{ id: string; name: string; identity: { name: string } }> };
    expectValidPayload('models', 'AgentsListResult', result);
    expect(result.agents).toEqual([{ id: 'hermes', name: 'Atlas', identity: { name: 'Atlas', emoji: '☤' } }]);
  });

  it('refuses a name that is not printable text, naming the variable and not the value', async () => {
    await expect(startHarness({ env: { HERMES_SIDECAR_AGENT_NAME: 'bad\u0007name' } })).rejects.toThrow(/HERMES_SIDECAR_AGENT_NAME must be printable text/);
    await expect(startHarness({ env: { HERMES_SIDECAR_AGENT_NAME: 'x'.repeat(65) } })).rejects.toThrow(/HERMES_SIDECAR_AGENT_NAME must be at most 64 characters/);
  });
});
