// @vitest-environment jsdom
// @vitest-environment-options {"url": "http://127.0.0.1:3999/"}
/**
 * HS-09: Nerve's chat view (its real ChatProvider) against the sidecar and a fake Hermes while a
 * run goes, as Nerve's simulator suite plays it (src/contexts/ChatContext.sim.test.tsx): the
 * connection dropping mid run, a send whose answer was lost, history reads answering out of order,
 * every frame delivered twice, and a reply too long for history read whole with "Show more".
 *
 * The oracle is the simulator's: once everything settles there is no run left on screen and no
 * prompt pending or shown as failed, and the live view scrolled to the start is what a fresh load
 * shows. The shared setup is hs09-chat-support.ts. Timers are real: the sockets are.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react/pure';
import { sleep } from '../helpers/harness.js';
import { cleanUp, expectLiveEqualsFreshLoad, harness, holder, mount, quietConsole, settle, start, until } from './hs09-chat-support.js';
import type { LiveGateway } from './hs09-live-gateway.js';

vi.mock('@/contexts/GatewayContext', () => ({
  useGateway: () => {
    const gw = holder.gateway!;
    return { connectionState: gw.connectionState, rpc: gw.rpc, subscribe: gw.subscribe };
  },
}));
vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({ currentSession: holder.room, sessions: [] }),
}));
vi.mock('@/contexts/SettingsContext', () => ({
  useSettings: () => ({ soundEnabled: false, speak: () => {} }),
}));
vi.mock('@/features/voice/audio-feedback', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  playPing: () => {},
}));

beforeAll(() => quietConsole());
afterEach(async () => { await cleanUp(); });

describe('a run, and the connection under it', () => {
  it('ends where a fresh load would, when the connection drops in the middle of a tool', async () => {
    await start(12);
    const app = await mount();
    await settle(app.gw);
    harness().fake.store.scripts.push([{ delta: 'On it. ' }, { tool: 'terminal', preview: 'sleep 1', args: { command: 'sleep 1' }, result: 'slept', ms: 800 }, { gate: 'mid-run' }, { delta: 'Slept well.' }, { complete: 'Slept well.' }]);
    await act(async () => { await app.getChat().handleSend('Sleep for a second'); });
    const events = () => [...harness().fake.store.runs.values()].find((run) => run.input === 'Sleep for a second')?.backlog.map((item) => item.payload.event) ?? [];
    // The view shows the tool running; Hermes has not finished it
    await until(() => app.getChat().activityLog.some((entry) => entry.phase === 'running'), 'the tool on screen');
    expect(events()).not.toContain('tool.completed');
    act(() => app.gw.drop());
    app.rerender();
    // The tool ends while the connection is down: its result frame never reaches this view
    await until(() => events().includes('tool.completed'), 'the tool to end', 5_000);
    await app.gw.reconnect();
    app.rerender();
    await act(async () => { await sleep(100); });
    harness().fake.store.openGate('mid-run');
    await expectLiveEqualsFreshLoad(app);
  }, 30_000);

  it('runs a send once whose answer was lost with the connection, and does not show it as failed', async () => {
    await start(12);
    const app = await mount();
    await settle(app.gw);
    // The sidecar's answer waits on Hermes; the connection drops before it comes
    harness().fake.delayNext('POST', '/v1/runs', 250);
    harness().fake.store.scripts.push([{ delta: 'Got it.' }, { complete: 'Got it.' }]);
    let sent: Promise<unknown> = Promise.resolve();
    await act(async () => { sent = app.getChat().handleSend('Did this arrive?').catch(() => {}); });
    await until(() => app.gw.sent('chat.send').length === 1, 'the send');
    act(() => app.gw.drop());
    app.rerender();
    await act(async () => { await sleep(350); });
    await app.gw.reconnect();
    app.rerender();
    await act(async () => { await sent; });
    await settle(app.gw);
    const runs = [...harness().fake.store.runs.values()].filter((run) => run.input === 'Did this arrive?');
    expect(runs).toHaveLength(1);
    const prompts = app.getChat().messages.filter((m) => m.role === 'user' && m.rawText === 'Did this arrive?');
    expect(prompts).toHaveLength(1);
    await expectLiveEqualsFreshLoad(app);
  }, 30_000);

  it('keeps the newer transcript when the history reads after a run answer out of order', async () => {
    await start(12);
    const app = await mount();
    await settle(app.gw);
    harness().fake.store.scripts.push([{ tool: 'terminal', preview: 'date', args: { command: 'date' }, result: 'today', ms: 20 }, { delay: 700 }, { delta: 'It is today.' }, { complete: 'It is today.' }]);
    await act(async () => { await app.getChat().handleSend('What day is it?'); });
    await until(() => app.getChat().isGenerating, 'the run on screen');
    // The read after the tool result answers only after the read after the run's end has
    const held = app.gw.holdNext((method) => method === 'chat.history', { untilNext: true });
    let arrived = false;
    void held.arrived.then(() => { arrived = true; });
    await until(() => arrived, 'a history read during the run', 5_000);
    await until(() => !app.gw.holding, 'the older answer let through after the newer one', 8_000);
    await expectLiveEqualsFreshLoad(app);
  }, 30_000);

  it('shows each frame once when every frame arrives twice', async () => {
    await start(12);
    const app = await mount();
    await settle(app.gw);
    // The provider subscribes again when `subscribe` changes: from now on each frame comes twice
    const subscribe = app.gw.subscribe;
    (app.gw as unknown as { subscribe: LiveGateway['subscribe'] }).subscribe = (handler) => subscribe((msg) => { handler(msg); handler(structuredClone(msg)); });
    app.rerender();
    harness().fake.store.scripts.push([{ delta: 'Twice ' }, { tool: 'terminal', preview: 'echo', args: { command: 'echo' }, result: 'x', ms: 10 }, { delta: 'once.' }, { complete: 'Twice once.' }]);
    await act(async () => { await app.getChat().handleSend('Say it once'); });
    await expectLiveEqualsFreshLoad(app);
  }, 30_000);
});

describe('rows too long for a page', () => {
  it('shows a reply history cut short, and reads it whole on "Show more"', async () => {
    await start(4);
    const app = await mount();
    await settle(app.gw);
    const long = `${'A very long reply. '.repeat(12_000)}The end.`;
    harness().fake.store.scripts.push([{ tool: 'terminal', preview: 'cat big.log', args: { command: 'cat big.log' }, result: 'log line\n'.repeat(8_000), ms: 10 }, { complete: long }]);
    await act(async () => { await app.getChat().handleSend('Write a very long reply'); });
    await settle(app.gw);
    // A fresh view reads it from history, cut short
    app.unmount();
    const fresh = await mount();
    await settle(fresh.gw);
    const row = fresh.getChat().messages.find((m) => m.role === 'assistant' && m.rawText.startsWith('A very long reply.'))!;
    expect(row.cutShort).toBe(true);
    expect(row.rawText.length).toBeLessThan(long.length);
    await act(async () => { await fresh.getChat().showFullMessage(row); });
    await settle(fresh.gw);
    const whole = fresh.getChat().messages.find((m) => m.role === 'assistant' && m.rawText.startsWith('A very long reply.'))!;
    expect(whole.rawText).toBe(long);
    expect(whole.cutShort).toBeFalsy();
    expect(fresh.gw.sent('chat.message.get')).toHaveLength(1);
  }, 30_000);
});
