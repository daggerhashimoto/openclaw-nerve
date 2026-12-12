/**
 * `session_status` over HTTP against the sidecar and the fake: the status card from a session's
 * row, and a model change through `sessions.patch` (HS-01's, a stand-in here), as Nerve's
 * session-patch route uses it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { requestedModel } from '../../src/tools/sessionStatus.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { detailsOf, invokeTool, MAIN, sessionsStandIn, withGroups, type SessionsStandIn } from './tools-helpers.js';

let h: Harness;
let standIn: SessionsStandIn;
afterEach(async () => {
  await h?.close();
});

async function setup(options: { patch?: boolean } = {}): Promise<void> {
  standIn = sessionsStandIn(options);
  h = await startHarness({
    sidecar: { groups: withGroups(standIn.group) },
    seed: (fake) => {
      // A session as Hermes lists it, with the bare model id most captured rows carry (sessions-list.json)
      fake.store.createSession({ id: 'seeded', title: 'Seeded', model: 'deepseek-v4.1-flash' });
      fake.store.seedTurn('seeded', 'hi', 'hello');
    },
  });
}

async function status(args: Record<string, unknown>) {
  return invokeTool(h.sidecar.port, { tool: 'session_status', args, sessionKey: 'main' });
}

describe('session_status', () => {
  it('answers the status card of the calling session, and of a session it names', async () => {
    await setup();
    standIn.prefs.set(MAIN, { model: 'opencode-go/glm-5.3', thinkingLevel: 'high' });
    const answer = await status({});
    expect(answer.status).toBe(200);
    const details = detailsOf(answer);
    expect(details).toEqual({
      ok: true,
      sessionKey: MAIN,
      agentId: 'hermes',
      changedModel: false,
      statusText: answer.body.result!.content[0].text,
    });
    expect(details.statusText).toBe([
      `Session: ${MAIN}`,
      'Model: opencode-go/glm-5.3',
      'Thinking: high',
      'Runtime: Hermes Agent 1.0.0 through nerve-hermes-sidecar',
    ].join('\n'));

    const seeded = detailsOf(await status({ sessionKey: 'agent:hermes:direct:seeded' }));
    expect(seeded.statusText).toContain('Session: agent:hermes:direct:seeded (Hermes session seeded)');
    expect(seeded.statusText).toContain('\nModel: deepseek-v4.1-flash\n');
    expect(seeded.statusText).toContain('The next turn uses the configured default.');
  });

  it('never makes up a model Hermes did not report', async () => {
    await setup();
    const details = detailsOf(await status({ sessionKey: 'main' }));
    expect(details.statusText).toContain('Default model: not reported by Hermes');
    // Nerve takes a model from `Model: <ref>`: there is none to take
    expect(String(details.statusText).match(/Model:\s*(\S+)/)).toBeNull();
  });

  it('changes the model through sessions.patch and says whether it changed', async () => {
    await setup();
    const changed = await status({ sessionKey: MAIN, model: 'opencode-go/glm-5.3' });
    expect(changed.status).toBe(200);
    expect(detailsOf(changed)).toMatchObject({
      ok: true, sessionKey: MAIN, changedModel: true, model: 'glm-5.3', modelProvider: 'opencode-go', modelOverride: 'opencode-go/glm-5.3',
    });
    expect(standIn.calls.filter((c) => c.method === 'sessions.patch').map((c) => c.params)).toEqual([{ key: MAIN, model: 'opencode-go/glm-5.3' }]);

    // The same model again: unchanged, and the card names it as Nerve's session-patch route reads it
    const same = detailsOf(await status({ sessionKey: MAIN, model: 'opencode-go/glm-5.3' }));
    expect(same.changedModel).toBe(false);
    expect(String(same.statusText).match(/Model:\s*(\S+)/)?.[1]).toBe('opencode-go/glm-5.3');

    // `default` goes back to Hermes' configured model
    const reset = detailsOf(await status({ sessionKey: MAIN, model: 'default' }));
    expect(reset).toMatchObject({ changedModel: true, modelOverride: null });
    expect(standIn.calls.filter((c) => c.method === 'sessions.patch').at(-1)!.params).toEqual({ key: MAIN, model: null });
  });

  it('passes on what sessions.patch refuses, and refuses a change on a sidecar without it', async () => {
    await setup();
    const bad = await status({ sessionKey: MAIN, model: 'no-provider' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toEqual({ type: 'tool_error', message: 'model must be a model reference, <provider>/<model>' });
    const gone = await status({ sessionKey: 'agent:hermes:subagent:never-made', model: 'opencode-go/glm-5.3' });
    expect(gone.status).toBe(400);
    expect(gone.body.error?.message).toBe('session not found: agent:hermes:subagent:never-made');
    await h.close();

    await setup({ patch: false });
    const none = await status({ sessionKey: MAIN, model: 'opencode-go/glm-5.3' });
    expect(none.status).toBe(400);
    expect(none.body.error).toEqual({ type: 'tool_error', message: 'session_status: this sidecar cannot change a session\'s model (it offers no sessions.patch)' });
    // Reading still works there
    expect((await status({})).status).toBe(200);
  });

  it('refuses sessions it does not have and arguments it cannot use', async () => {
    await setup();
    const refused = async (args: Record<string, unknown>) => {
      const answer = await status(args);
      expect(answer.status, JSON.stringify(args)).toBe(400);
      return answer.body.error?.message;
    };
    expect(await refused({ sessionKey: 'agent:main:main' })).toBe('Unknown sessionKey: agent:main:main');
    expect(await refused({ sessionKey: 'agent:hermes:subagent:never-made' })).toBe('Unknown sessionKey: agent:hermes:subagent:never-made');
    expect(await refused({ changesSince: 0 })).toBe('session_status: the Hermes sidecar does not support changesSince');
    expect(await refused({ capabilities: true })).toBe('session_status: the Hermes sidecar does not support capabilities');
    expect(await refused({ model: 42 })).toBe('model must be a string');
    expect((await status({ capabilities: false })).status).toBe(200);
  });
});

describe('requestedModel', () => {
  it('reads a reference, `default` or empty as the configured model, and nothing as no change', () => {
    expect(requestedModel(undefined)).toBeUndefined();
    expect(requestedModel(null)).toBeUndefined();
    expect(requestedModel(' opencode-go/glm-5.3 ')).toBe('opencode-go/glm-5.3');
    expect(requestedModel('Default')).toBeNull();
    expect(requestedModel('  ')).toBeNull();
    expect(() => requestedModel('x'.repeat(300))).toThrow('model is longer than 256 characters');
  });
});
