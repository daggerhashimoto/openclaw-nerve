import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetGatewayRouteAnswers } from '@/lib/gatewayMethods';
import { fleet, HAIKU, OPUS, SONNET } from './fixture';
import { ModelsStore } from './store';
import type { ChangeResult, ModelChoice, ModelSettingsView, SettingTarget } from './types';

interface Sent { target: SettingTarget; from: ModelChoice; to: ModelChoice }

/** A server whose answers wait until they are let go, so reads and saves can cross. */
function server(view: ModelSettingsView = fleet()) {
  const state = {
    view,
    saves: [] as Sent[][],
    held: false,
    waiting: [] as (() => void)[],
    /** What becomes of each change. */
    result: ((): ChangeResult => ({ ok: true })) as (change: Sent) => ChangeResult,
  };
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const answer = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
    // What a read answers is decided when it is asked, as on the real one.
    const read = structuredClone(state.view);
    const isSave = init?.method === 'POST';
    if (isSave) state.saves.push((JSON.parse(String(init.body)) as { changes: Sent[] }).changes);
    if (state.held) await new Promise<void>((resolve) => { state.waiting.push(resolve); });
    return answer(isSave ? { ok: true, results: state.saves.at(-1)!.map(state.result) } : { ok: true, ...read });
  }));
  return state;
}
const main = (model: string) => fleet((view) => { view.agents[0].main.model = model; });
const kim = (store: ModelsStore) => store.get().view!.agents[0].main.model;

async function loaded(state = server()) {
  const store = new ModelsStore();
  await store.load();
  return { store, state };
}

beforeEach(() => {
  localStorage.clear();
  forgetGatewayRouteAnswers();
});
afterEach(() => vi.unstubAllGlobals());

describe('ModelsStore', () => {
  it('saves against what the page showed, also when a refresh is on its way', async () => {
    const { store, state } = await loaded();
    store.pick(['main/main'], { model: HAIKU });
    // Another tab sets Sonnet, and this page has just started to read again.
    state.view = main(SONNET);
    state.held = true;
    void store.load();
    const saving = store.save();
    state.held = false;
    state.waiting.forEach((go) => go());
    await saving;
    expect(state.saves[0][0].from.model).toBe(OPUS);
  });

  it('undoes only what still holds what was saved', async () => {
    const { store, state } = await loaded();
    store.pick(['main/main'], { model: HAIKU, effort: 'low' });
    await store.save();
    state.view = main(SONNET);
    await store.load();
    await store.undo();
    expect(state.saves[1]).toEqual([{ target: { kind: 'main', agentId: 'main' }, from: { model: HAIKU, effort: 'low' }, to: { model: OPUS, effort: 'xhigh' } }]);
    expect(store.get().receipt?.undo).toBeNull();
  });

  it('undoes from what a place holds, when that is not what was asked for', async () => {
    const { store, state } = await loaded();
    // The gateway stores a pick of the agent's default as following it.
    state.result = () => ({ ok: true, now: { model: null, effort: 'max' } });
    store.pick(['chat/main'], { model: SONNET });
    await store.save();
    state.result = () => ({ ok: true });
    await store.undo();
    expect(state.saves[1]).toEqual([{ target: { kind: 'chat', agentId: 'main' }, from: { model: null, effort: 'max' }, to: { model: OPUS, effort: 'max' } }]);
  });

  it('says so when what it should put back is gone, and puts back the rest', async () => {
    const { store, state } = await loaded();
    store.pick(['cron/c1', 'cron/c2'], { effort: 'low' });
    await store.save();
    state.view = fleet((view) => { view.crons = view.crons!.filter(({ id }) => id !== 'c1'); });
    await store.load();
    await store.undo();
    expect(state.saves[1].map(({ target }) => target)).toEqual([{ kind: 'cron', id: 'c2' }]);
    expect(store.get().receipt).toEqual({ count: 1, notes: ['One setting is gone and was left out.'], undo: null });

    store.pick(['cron/c2'], { effort: 'max' });
    await store.save();
    state.view = fleet((view) => { view.crons = []; });
    await store.load();
    await store.undo();
    expect(state.saves).toHaveLength(3);
    expect(store.get().receipt).toEqual({ count: 0, notes: ['One setting is gone and was left out.'], undo: null });
  });

  it('remembers the effort that was asked for when a save fails', async () => {
    const { store, state } = await loaded();
    state.result = () => ({ ok: false, code: 'failed', error: 'rate limit exceeded' });
    // Sonnet has no max, so the effort gives way until a model has it again.
    store.pick(['chat/main'], { model: SONNET });
    await store.save();
    expect(store.get().drafts.get('chat/main')).toMatchObject({ model: SONNET, effort: 'xhigh' });
    store.pick(['chat/main'], { model: 'opencode-go/deepseek-v4.1-flash' });
    expect(store.get().drafts.get('chat/main')).toMatchObject({ effort: 'max' });
  });

  it('does not show what was read before a save ended', async () => {
    const { store, state } = await loaded();
    store.pick(['main/main'], { model: HAIKU });
    state.held = true;
    const reading = store.load();
    const saving = store.save();
    const shown: (string | null)[] = [];
    store.subscribe(() => { shown.push(kim(store)); });
    // The save ends first; the read asked before it only answers then.
    state.view = main(HAIKU);
    state.held = false;
    state.waiting[1]();
    await vi.waitFor(() => expect(kim(store)).toBe(HAIKU));
    shown.length = 0;
    state.waiting[0]();
    await Promise.all([reading, saving]);
    expect(new Set(shown)).toEqual(new Set([HAIKU]));
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(4);
  });

  it('keeps a draft whose place changed and says so, and drops one that is now what is saved', async () => {
    const { store, state } = await loaded();
    store.pick(['main/main', 'chat/main'], { model: HAIKU });
    state.view = fleet((view) => {
      view.agents[0].main.model = SONNET;
      view.agents[0].chat = { key: 'agent:main:main', model: HAIKU, effort: 'high' };
    });
    await store.load();
    expect([...store.get().drafts.keys()]).toEqual(['main/main']);
    expect(store.get().failures.get('main/main')?.code).toBe('changed');
  });

  it('keeps every draft when Nerve cannot be reached', async () => {
    const { store } = await loaded();
    store.pick(['main/main'], { model: HAIKU });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    await store.save();
    expect(store.get()).toMatchObject({ saving: false, receipt: null, error: 'Nerve could not be reached.' });
    expect(store.get().drafts.size).toBe(1);
    expect(store.get().failures.get('main/main')?.error).toBe('Nerve could not be reached.');
  });

  it('starts from what it read last time, and from nothing when that is not readable', async () => {
    await loaded();
    expect(kim(new ModelsStore())).toBe(OPUS);
    localStorage.setItem('nerve:models:last', '{"agents":3}');
    expect(new ModelsStore().get().view).toBeNull();
  });
});
