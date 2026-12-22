/** Tests for reading and saving every model and effort (model-settings.ts), against a small gateway. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const gateway = vi.hoisted(() => ({
  call: (async () => { throw new Error('no gateway'); }) as (method: string, params: Record<string, unknown>) => Promise<unknown>,
}));

vi.mock('./gateway-rpc.js', () => ({
  gatewayRpcCall: (method: string, params: Record<string, unknown>) => gateway.call(method, params),
}));

import {
  accountIndex, chatChoice, mergeCatalogs, mergePatch, planConfigChanges, readCatalog, readConfig, readModelSettings,
  plainModel, resetModelSettings, saveModelSettings, splitPin, withAccount, withOwnDefaults,
  type ChangeResult, type ModelChoice, type SettingChange, type SettingTarget,
} from './model-settings.js';

const levels = (...ids: string[]) => ids.map((id) => ({ id }));
const OPUS = 'anthropic/claude-opus-5-6';
const SONNET = 'anthropic/claude-sonnet-5-6';
const HAIKU = 'anthropic/claude-haiku-5-5';
const LUNA = 'opencode-go/gpt-6-luna';
const SOL = 'openai/gpt-6-sol';
const NEON = 'acp-antigravity/gemini-4-neon';

const ROWS = [
  { id: 'claude-opus-5-6', name: 'Claude Opus 5.6', provider: 'anthropic', alias: 'opus', agentRuntime: { id: 'claude-cli' }, thinkingLevels: levels('low', 'medium', 'high', 'xhigh', 'max'), thinkingDefault: 'medium' },
  { id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6', provider: 'anthropic', agentRuntime: { id: 'claude-cli' }, thinkingLevels: levels('off', 'low', 'medium', 'high', 'xhigh'), thinkingDefault: 'high' },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', provider: 'anthropic', agentRuntime: { id: 'claude-cli' }, thinkingLevels: levels('off', 'low', 'high'), thinkingDefault: 'high' },
  { id: 'gpt-6-luna', name: 'GPT-6 Luna', provider: 'opencode-go', providerName: 'OpenCode Go', agentRuntime: { id: 'openclaw' }, thinkingLevels: levels('off', 'low', 'xhigh') },
  { id: 'gpt-6-sol', name: 'GPT-6 Sol', provider: 'openai', agentRuntime: { id: 'codex' }, thinkingLevels: levels('low', 'high') },
  { id: 'gone', name: 'Gone', provider: 'openai', available: false },
];
const NEON_ROW = { id: 'gemini-4-neon', name: 'Gemini 4 Neon', provider: 'acp-antigravity', agentRuntime: { id: 'acp-antigravity' }, thinkingLevels: [] };
const CATALOG = readCatalog({ models: ROWS });

const ACCOUNTS = {
  providers: [
    { provider: 'anthropic', authProvider: 'anthropic', profiles: [{ profileId: 'anthropic:cli' }] },
    { provider: 'openai', authProvider: 'openai', profiles: [{ profileId: 'openai:someone@example.com' }] },
    { provider: 'opencode-go', authProvider: 'opencode', profiles: [{ profileId: 'opencode:default' }] },
  ],
};

function sourceConfig(): Record<string, unknown> {
  return {
    agents: {
      defaults: {
        model: { primary: OPUS, fallbacks: [SOL] },
        thinkingDefault: 'high',
        subagents: { maxConcurrent: 8 },
        models: { [HAIKU]: { params: { thinking: 'low' } }, [LUNA]: { alias: 'luna' } },
      },
      entries: {
        main: { name: 'main', identity: { name: 'Kim' }, model: OPUS, thinkingDefault: 'xhigh', models: { [OPUS]: { params: { thinking: false } } } },
        lifestyle: { name: 'Lifestyle' },
        gizmo: { subagents: { model: SONNET, thinking: 'xhigh' } },
        taylor: { name: 'Taylor', model: { primary: SONNET, fallbacks: [LUNA] } },
      },
    },
    channels: { telegram: { botToken: 'a-secret' } },
  };
}

const JOBS = () => [
  { id: 'j1', name: 'commute-watch', displayName: 'Commute watcher', agentId: 'lifestyle', enabled: true, schedule: { kind: 'every', everyMs: 600_000, anchorMs: 1 }, payload: { kind: 'agentTurn', message: 'a private prompt', model: `${HAIKU}@anthropic:default`, thinking: 'high' }, state: { lastRunStatus: 'error', lastError: 'boom', nextRunAtMs: 99 } },
  { id: 'j2', name: 'brand', effectiveAgentId: 'taylor', enabled: true, payload: { kind: 'agentTurn', message: 'm', model: OPUS } },
  { id: 'j3', name: 'plain', agentId: 'gizmo', enabled: true, payload: { kind: 'agentTurn', message: 'm' }, state: { runningAtMs: 5 } },
  { id: 'j4', name: 'other', agentId: 'lifestyle', enabled: false, payload: { kind: 'agentTurn', message: 'm', model: `${SOL}@openai:someone@example.com` } },
  { id: 'c1', name: 'backup', enabled: true, payload: { kind: 'command', argv: ['x'] } },
  { id: 'c2', name: 'old backup', enabled: false, payload: { kind: 'command', argv: ['x'] } },
] as Record<string, unknown>[];

interface FakeOptions {
  source?: Record<string, unknown>;
  jobs?: Record<string, unknown>[];
  restart?: string[];
  /** Runs before a method is answered; may throw. */
  before?: (method: string, params: Record<string, unknown>, state: FakeState) => void;
  /** Runs after a method did its work; may throw, as when an answer is lost. */
  after?: (method: string) => void;
}
interface FakeState {
  config: Record<string, unknown>;
  revision: number;
  applied: number;
  jobs: Map<string, Record<string, unknown>>;
  /** What each main chat stores for itself. `auto` is a model the gateway fell back to. */
  chats: Map<string, { model?: string; auto?: string; effort?: string }>;
  calls: { method: string; params: Record<string, unknown> }[];
}

function fakeGateway(options: FakeOptions = {}): FakeState {
  const state: FakeState = {
    config: structuredClone(options.source ?? sourceConfig()),
    revision: 1,
    applied: 1,
    jobs: new Map((options.jobs ?? JOBS()).map((job) => [String(job.id), structuredClone(job)])),
    chats: new Map([
      ['agent:main:main', { model: OPUS, effort: 'max' }],
      ['agent:lifestyle:main', {}],
      ['agent:gizmo:main', { auto: SOL }],
    ]),
    calls: [],
  };
  const at = (value: unknown, ...path: string[]) => path.reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], value);
  const defaultOf = (key: string) => {
    const own = at(state.config, 'agents', 'entries', key.split(':')[1], 'model') ?? at(state.config, 'agents', 'defaults', 'model');
    return String(typeof own === 'string' ? own : at(own, 'primary'));
  };
  const answer = (method: string, params: Record<string, unknown>): unknown => {
    switch (method) {
      case 'config.get':
        return { sourceConfig: structuredClone(state.config), parsed: {}, hash: `h${state.revision}`, configRevisionHash: `r${state.revision}`, appliedConfigHash: `r${state.applied}` };
      case 'config.schema.lookup':
        return { reloadKind: options.restart?.includes(String(params.path)) ? 'restart' : 'hot' };
      case 'config.patch':
        if (params.baseHash !== `h${state.revision}`) throw new Error('config changed since last load');
        state.config = mergePatch(state.config, JSON.parse(String(params.raw))) as Record<string, unknown>;
        state.revision += 1;
        state.applied = state.revision;
        return { ok: true };
      case 'models.list': {
        const rows = params.agentId === 'main' ? [...ROWS, NEON_ROW] : ROWS;
        // The default effort it reports is the one the config sets, when it sets one.
        const set = at(state.config, 'agents', 'entries', String(params.agentId), 'thinkingDefault') ?? at(state.config, 'agents', 'defaults', 'thinkingDefault');
        return { models: set ? rows.map((row) => ({ ...row, thinkingDefault: set })) : rows };
      }
      case 'models.authStatus': return ACCOUNTS;
      case 'cron.list': return { jobs: [...state.jobs.values()], hasMore: false };
      case 'cron.get': {
        const job = state.jobs.get(String(params.id));
        if (!job) throw new Error('cron job not found');
        return { ...structuredClone(job), configRevision: JSON.stringify(job) };
      }
      case 'cron.update': {
        const job = state.jobs.get(String(params.id))!;
        if (params.expectedConfigRevision !== JSON.stringify(job)) throw new Error('cron job definition no longer matches the loaded version');
        state.jobs.set(String(params.id), mergePatch(job, params.patch) as Record<string, unknown>);
        return { ok: true };
      }
      case 'sessions.describe': {
        const key = String(params.key);
        const chat = state.chats.get(key);
        if (!chat) return { session: null };
        const [modelProvider, model] = (chat.model ?? chat.auto ?? defaultOf(key)).split('/');
        const modelOverrideSource = chat.model ? 'user' : chat.auto ? 'auto' : undefined;
        return { session: { key, model, modelProvider, modelOverrideSource, thinkingLevel: chat.effort, thinkingDefault: 'high' } };
      }
      case 'sessions.patch': {
        const key = String(params.key);
        const chat = state.chats.get(key)!;
        const model = 'model' in params ? params.model as string | null : chat.model ?? null;
        const effort = 'thinkingLevel' in params ? params.thinkingLevel as string | null : chat.effort ?? null;
        const runsOn = model ?? defaultOf(key);
        if (effort && !CATALOG.find((row) => row.id === runsOn)?.levels.includes(effort)) throw new Error(`thinkingLevel "${effort}" is not supported for ${runsOn}`);
        // A pick of the default that is in force right now is stored as following it.
        const follows = model === null || ('model' in params && model === defaultOf(key));
        state.chats.set(key, { model: follows ? undefined : model, effort: effort ?? undefined });
        return { ok: true };
      }
      default: throw new Error(`unexpected ${method}`);
    }
  };
  gateway.call = async (method, params) => {
    state.calls.push({ method, params: structuredClone(params) });
    options.before?.(method, params, state);
    const reply = answer(method, params);
    options.after?.(method);
    return reply;
  };
  return state;
}

const none: ModelChoice = { model: null, effort: null };
const change = (target: SettingTarget, from: Partial<ModelChoice>, to: Partial<ModelChoice>): SettingChange => (
  { target, from: { ...none, ...from }, to: { ...none, ...from, ...to } }
);
const sent = (state: FakeState, method: string) => state.calls.filter((call) => call.method === method).map((call) => call.params);
const saved = (state: FakeState) => sent(state, 'config.patch').map((params) => JSON.parse(String(params.raw)));
const error = (result: ChangeResult) => (result.ok ? null : result.error);

beforeEach(() => resetModelSettings());

describe('readModelSettings', () => {
  it('says what each place sets for itself, and null where it follows a default', async () => {
    fakeGateway();
    const view = await readModelSettings({ crons: true });
    expect(view.everyone).toEqual({ main: { model: OPUS, effort: 'high' }, sub: none });
    const agent = Object.fromEntries(view.agents.map((entry) => [entry.id, entry]));
    expect(Object.keys(agent)).toEqual(['main', 'lifestyle', 'gizmo', 'taylor']);
    expect(agent.main).toMatchObject({ name: 'Kim', main: { model: OPUS, effort: 'xhigh' }, sub: none });
    expect(agent.lifestyle).toMatchObject({ name: 'Lifestyle', main: none, sub: none });
    expect(agent.gizmo).toMatchObject({ name: null, sub: { model: SONNET, effort: 'xhigh' } });
    expect(agent.taylor.main).toEqual({ model: SONNET, effort: null });
  });

  it('takes only an operator pick as a chat\'s own model', async () => {
    fakeGateway();
    const { agents } = await readModelSettings({ crons: true });
    const chat = Object.fromEntries(agents.map((entry) => [entry.id, entry.chat]));
    expect(chat.main).toEqual({ key: 'agent:main:main', model: OPUS, effort: 'max' });
    expect(chat.lifestyle).toEqual({ key: 'agent:lifestyle:main', ...none });
    expect(chat.gizmo).toEqual({ key: 'agent:gizmo:main', ...none });
    expect(chat.taylor).toBeNull();
    expect(chatChoice({ model: 'openai/gpt-6-sol', modelProvider: 'openai', modelOverrideSource: 'user' }).model).toBe(SOL);
  });

  it('lists the crons that run an agent and counts the active ones that do not', async () => {
    fakeGateway();
    const view = await readModelSettings({ crons: true });
    expect(view.crons).toEqual([
      { id: 'j1', name: 'Commute watcher', agentId: 'lifestyle', enabled: true, running: false, lastStatus: 'error', schedule: { kind: 'every', everyMs: 600_000 }, nextRunAtMs: 99, model: HAIKU, effort: 'high' },
      { id: 'j2', name: 'brand', agentId: 'taylor', enabled: true, running: false, lastStatus: null, schedule: null, nextRunAtMs: null, model: OPUS, effort: null },
      { id: 'j3', name: 'plain', agentId: 'gizmo', enabled: true, running: true, lastStatus: null, schedule: null, nextRunAtMs: null, ...none },
      { id: 'j4', name: 'other', agentId: 'lifestyle', enabled: false, running: false, lastStatus: null, schedule: null, nextRunAtMs: null, model: SOL, effort: null },
    ]);
    expect(view.otherCrons).toBe(1);
  });

  it('follows the pages of a long cron list', async () => {
    const jobs = Array.from({ length: 3 }, (_, index) => ({ id: `p${index}`, name: `p${index}`, payload: { kind: 'agentTurn' } }));
    fakeGateway();
    const inner = gateway.call;
    gateway.call = async (method, params) => {
      if (method !== 'cron.list') return inner(method, params);
      const offset = Number(params.offset);
      return { jobs: jobs.slice(offset, offset + 2), hasMore: offset === 0, nextOffset: offset === 0 ? 2 : null };
    };
    expect((await readModelSettings({ crons: true })).crons?.map((cron) => cron.id)).toEqual(['p0', 'p1', 'p2']);
  });

  it('asks for no crons when the gateway has none', async () => {
    const state = fakeGateway();
    expect((await readModelSettings({ crons: false })).crons).toBeNull();
    expect(sent(state, 'cron.list')).toEqual([]);
  });

  it('sends nothing else from the config, a prompt or an account', async () => {
    fakeGateway();
    const wire = JSON.stringify(await readModelSettings({ crons: true }));
    for (const secret of ['a-secret', 'private prompt', 'boom', 'anthropic:default', 'someone@example.com']) expect(wire).not.toContain(secret);
  });

  it('reads efforts the config sets for single models', async () => {
    fakeGateway();
    const view = await readModelSettings({ crons: true });
    expect(view.modelEfforts).toEqual({ [HAIKU]: 'low' });
    expect(view.agents[0].modelEfforts).toEqual({ [OPUS]: 'off' });
  });

  it('shows the implicit agent of a config that lists none', async () => {
    fakeGateway({ source: { agents: { defaults: { model: OPUS } } } });
    const view = await readModelSettings({ crons: true });
    expect(view.agents.map(({ id, main, sub }) => ({ id, main, sub }))).toEqual([{ id: 'main', main: none, sub: none }]);
  });

  it('reads the main chat by its fixed name, as OpenClaw ignores another one in the config', async () => {
    const state = fakeGateway({ source: { ...sourceConfig(), session: { mainKey: 'Work' } } });
    await readModelSettings({ crons: true });
    expect(sent(state, 'sessions.describe')).toContainEqual({ key: 'agent:main:main' });
    expect(JSON.stringify(sent(state, 'sessions.describe'))).not.toContain('work');
  });

  it('says so for an OpenClaw that still lists its agents, instead of showing none', async () => {
    fakeGateway({ source: { agents: { list: [{ id: 'main', model: OPUS }] } } });
    await expect(readModelSettings({ crons: true })).rejects.toThrow('Update OpenClaw');
  });

  it('marks a config the gateway held values back from', () => {
    expect(readConfig({ sourceConfig: {}, parsed: null }).partial).toBe(true);
    expect(readConfig({ sourceConfig: {}, parsed: {} }).partial).toBe(false);
  });
});

describe('the catalog', () => {
  it('names the harness, keeps the levels in order and leaves out unavailable models', () => {
    expect(CATALOG.map((row) => row.id)).toEqual([OPUS, SONNET, HAIKU, LUNA, SOL]);
    expect(CATALOG[0]).toMatchObject({ runtime: { id: 'claude-cli', label: 'Claude Code' }, levels: ['low', 'medium', 'high', 'xhigh', 'max'] });
    expect(CATALOG[3]).toMatchObject({ runtime: { label: 'OpenCode Go' }, levels: ['off', 'low', 'xhigh'] });
  });

  it('merges the agents\' catalogs and names the agents only where not all have a model', () => {
    const merged = mergeCatalogs(new Map([['main', readCatalog({ models: [...ROWS, NEON_ROW] })], ['lifestyle', CATALOG]]));
    expect(merged.find((row) => row.id === NEON)?.agents).toEqual(['main']);
    expect(merged.find((row) => row.id === OPUS)).not.toHaveProperty('agents');
  });

  it('takes a default effort only from where it is the model\'s own', () => {
    const configured = (agents: object = {}) => mergePatch(sourceConfig(), { agents: { defaults: { thinkingDefault: null }, ...agents } }) as Record<string, unknown>;
    const known = (source: Record<string, unknown>, agentId: string) => (
      withOwnDefaults(CATALOG, source, agentId).filter((row) => row.thinkingDefault).map((row) => row.id)
    );
    // The config sets one for Haiku, for everyone.
    expect(known(configured(), 'gizmo')).toEqual([OPUS, SONNET]);
    expect(known(configured({ entries: { gizmo: { models: { [OPUS]: { params: { thinking: 'max' } } } } } }), 'gizmo')).toEqual([SONNET]);
    expect(known(configured(), 'main')).toEqual([]);
    expect(known(sourceConfig(), 'gizmo')).toEqual([]);
    const merged = mergeCatalogs(new Map([['main', withOwnDefaults(CATALOG, configured(), 'main')], ['gizmo', withOwnDefaults(CATALOG, configured(), 'gizmo')]]));
    expect(merged.find((row) => row.id === OPUS)?.thinkingDefault).toBe('medium');
  });

  it('does not show an effort that was just removed as the model\'s own', async () => {
    fakeGateway({ source: { agents: { defaults: { model: OPUS }, entries: { lifestyle: { thinkingDefault: 'low' } } } } });
    const own = async () => (await readModelSettings({ crons: true })).models[0].thinkingDefault;
    expect(await own()).toBeUndefined();
    expect(await saveModelSettings([change({ kind: 'main', agentId: 'lifestyle' }, { effort: 'low' }, { effort: null })])).toEqual([{ ok: true }]);
    expect(await own()).toBeUndefined();
    await vi.waitFor(async () => expect(await own()).toBe('medium'));
  });

  it('reads an alias in the config as the model it stands for', async () => {
    const source = sourceConfig();
    const aliased = mergePatch(source, { agents: { defaults: { model: { primary: 'Opus' } }, entries: { lifestyle: { subagents: { model: 'opus@anthropic:cli' } } } } }) as Record<string, unknown>;
    fakeGateway({ source: aliased });
    const view = await readModelSettings({ crons: true });
    expect(view.everyone.main.model).toBe(OPUS);
    expect(view.agents[1].sub.model).toBe(OPUS);
    expect(await saveModelSettings([change({ kind: 'main', agentId: null }, { model: OPUS, effort: 'high' }, { effort: 'max' })])).toEqual([{ ok: true }]);
  });

  it('finds the model behind every way OpenClaw lets a config name it', () => {
    const row = (id: string, alias?: string) => ({ ...CATALOG[0], id, provider: id.split('/')[0], alias });
    const catalogs = new Map([['main', [row(OPUS, 'Opus'), row(SOL), row('router/shared'), row('host/shared')]], ['ben', [row(LUNA, 'opus')]]]);
    const plain = (ref: string, agentId: string | null = 'main') => plainModel(ref, catalogs, agentId);
    expect([OPUS, 'opus', 'anthropic/OPUS', 'opus@work', 'claude-opus-5-6', 'Anthropic/claude-opus-5-6'].map((ref) => plain(ref))).toEqual(Array(6).fill(OPUS));
    // An agent can have its own alias, a name two providers share says nothing, and an unknown ref stays as it is.
    expect(plain('opus', 'ben')).toBe(LUNA);
    expect(plain('shared')).toBe('shared');
    expect(plain('gone/model@work')).toBe('gone/model');
  });

  it('is read once, then used again while a newer one is read behind it', async () => {
    const state = fakeGateway();
    expect((await readModelSettings({ crons: true })).settled).toBe(true);
    expect((await readModelSettings({ crons: true })).settled).toBe(true);
    expect(sent(state, 'models.list')).toHaveLength(4);
    state.revision += 1;
    state.applied += 1;
    expect((await readModelSettings({ crons: true })).settled).toBe(false);
    await vi.waitFor(async () => expect((await readModelSettings({ crons: true })).settled).toBe(true));
    expect(sent(state, 'models.list')).toHaveLength(8);
  });

  it('is not settled while the gateway is still finding models', async () => {
    fakeGateway();
    const inner = gateway.call;
    gateway.call = async (method, params) => (method === 'models.list' ? { models: ROWS, pendingProviders: ['acp-antigravity'] } : inner(method, params));
    expect((await readModelSettings({ crons: true })).settled).toBe(false);
  });
});

describe('accounts', () => {
  const accounts = accountIndex(ACCOUNTS);
  const move = (current: string | null, model: string, extra: Partial<Parameters<typeof withAccount>[0]> = {}) => (
    withAccount({ current, ranOn: current && splitPin(current).model, model, accounts, ...extra })
  );

  it('splits an account whose name holds an @', () => {
    expect(splitPin(`${HAIKU}@anthropic:default`)).toEqual({ model: HAIKU, pin: 'anthropic:default' });
    expect(splitPin(`${SOL}@openai:someone@example.com`)).toEqual({ model: SOL, pin: 'openai:someone@example.com' });
    expect(splitPin(OPUS)).toEqual({ model: OPUS, pin: null });
    // An account can have any name, and what follows an `@` can belong to the model.
    expect(splitPin(`${OPUS}@work`)).toEqual({ model: OPUS, pin: 'work' });
    expect(splitPin('some-host/@vendor/model@work')).toEqual({ model: 'some-host/@vendor/model', pin: 'work' });
    expect(splitPin('some-host/model@20241022')).toEqual({ model: 'some-host/model@20241022', pin: null });
    expect(splitPin('some-host/model@Q4_K_M@work')).toEqual({ model: 'some-host/model@Q4_K_M', pin: 'work' });
  });

  it('keeps the account while it serves the new model', () => {
    expect(move(`${HAIKU}@anthropic:default`, SONNET)).toEqual({ ref: `${SONNET}@anthropic:default` });
    expect(move(`${LUNA}@opencode:default`, 'opencode-go/kimi-k3')).toEqual({ ref: 'opencode-go/kimi-k3@opencode:default' });
    expect(move(OPUS, SONNET)).toEqual({ ref: SONNET });
  });

  it('keeps it on the same provider also when the gateway cannot say what it serves', () => {
    expect(move('openai/a@openai-codex:me', 'openai/b', { accounts: null })).toEqual({ ref: 'openai/b@openai-codex:me' });
    expect(() => move('openai/a@openai-codex:me', SONNET, { accounts: null })).toThrow('could not read whether that serves');
  });

  it('takes one that serves it when it cannot, and says so', () => {
    const next = move(`${HAIKU}@anthropic:default`, SOL, { others: ['anthropic:cli', 'openai:someone@example.com'] });
    expect(next.ref).toBe(`${SOL}@openai:someone@example.com`);
    expect(next.note).toContain('anthropic:default');
    expect(move(`${HAIKU}@anthropic:default`, SOL)).toMatchObject({ ref: SOL, note: expect.stringContaining('the usual account') });
  });

  it('gives an unpinned model one only when its provider changes, and says so', () => {
    expect(move(HAIKU, SONNET, { others: ['anthropic:cli'] })).toEqual({ ref: SONNET });
    expect(move(SOL, SONNET, { others: ['anthropic:cli'] })).toEqual({ ref: `${SONNET}@anthropic:cli`, note: expect.stringContaining('anthropic:cli') });
    // It set no model itself, but the one it followed was already from this provider.
    expect(move(null, SONNET, { ranOn: OPUS, others: ['anthropic:cli'] })).toEqual({ ref: SONNET });
  });
});

describe('planning config changes', () => {
  const context = { catalogs: new Map(['main', 'lifestyle', 'gizmo', 'taylor'].map((id) => [id, CATALOG])), accounts: accountIndex(ACCOUNTS) };
  const plan = (...changes: SettingChange[]) => {
    const { patch, results } = planConfigChanges(sourceConfig(), changes as Parameters<typeof planConfigChanges>[1], context);
    return { patch, results: changes.map((entry) => results.get(entry as never)!) };
  };

  it('writes a model and an effort where they belong', () => {
    expect(plan(change({ kind: 'main', agentId: 'lifestyle' }, {}, { model: LUNA, effort: 'xhigh' })).patch)
      .toEqual({ agents: { entries: { lifestyle: { model: LUNA, thinkingDefault: 'xhigh' } } } });
    expect(plan(change({ kind: 'sub', agentId: 'main' }, {}, { model: HAIKU, effort: 'low' })).patch)
      .toEqual({ agents: { entries: { main: { subagents: { model: HAIKU, thinking: 'low' } } } } });
    expect(plan(change({ kind: 'sub', agentId: null }, {}, { effort: 'medium' })).patch)
      .toEqual({ agents: { defaults: { subagents: { thinking: 'medium' } } } });
  });

  it('keeps the fallbacks beside a primary model', () => {
    const taylor: SettingTarget = { kind: 'main', agentId: 'taylor' };
    expect(plan(change(taylor, { model: SONNET }, { model: OPUS })).patch).toEqual({ agents: { entries: { taylor: { model: { primary: OPUS } } } } });
    expect(plan(change(taylor, { model: SONNET }, { model: null })).patch).toEqual({ agents: { entries: { taylor: { model: { primary: null } } } } });
    expect(plan(change({ kind: 'main', agentId: null }, { model: OPUS, effort: 'high' }, { model: SONNET })).patch)
      .toEqual({ agents: { defaults: { model: { primary: SONNET } } } });
  });

  it('removes a key to follow the default again, and never copies the default into it', () => {
    expect(plan(change({ kind: 'main', agentId: 'main' }, { model: OPUS, effort: 'xhigh' }, none)).patch)
      .toEqual({ agents: { entries: { main: { model: null, thinkingDefault: null } } } });
  });

  it('puts every change in one patch, removals included', () => {
    const { patch, results } = plan(
      change({ kind: 'main', agentId: 'main' }, { model: OPUS, effort: 'xhigh' }, { effort: null }),
      change({ kind: 'sub', agentId: 'main' }, {}, { model: HAIKU }),
      change({ kind: 'sub', agentId: 'gizmo' }, { model: SONNET, effort: 'xhigh' }, none),
      change({ kind: 'sub', agentId: null }, {}, { model: SONNET }),
    );
    expect(results.every((result) => result.ok)).toBe(true);
    expect(patch).toEqual({
      agents: {
        defaults: { subagents: { model: SONNET } },
        entries: { main: { thinkingDefault: null, subagents: { model: HAIKU } }, gizmo: { subagents: { model: null, thinking: null } } },
      },
    });
  });

  it('refuses a place that changed meanwhile, and still makes the others', () => {
    const { patch, results } = plan(
      change({ kind: 'main', agentId: 'main' }, { model: SONNET, effort: 'xhigh' }, { model: HAIKU }),
      change({ kind: 'main', agentId: 'lifestyle' }, {}, { model: HAIKU }),
      change({ kind: 'main', agentId: 'nobody' }, {}, { model: HAIKU }),
    );
    expect(results.map((result) => (result.ok ? 'ok' : result.code))).toEqual(['changed', 'ok', 'changed']);
    expect(patch).toEqual({ agents: { entries: { lifestyle: { model: HAIKU } } } });
  });

  it('refuses models the agent cannot use and efforts the model does not offer', () => {
    expect(error(plan(change({ kind: 'main', agentId: 'lifestyle' }, {}, { model: NEON })).results[0])).toContain('not a model this agent can use');
    expect(error(plan(change({ kind: 'main', agentId: 'lifestyle' }, {}, { model: `${OPUS}@anthropic:default` })).results[0])).toContain('without an account');
    expect(error(plan(change({ kind: 'main', agentId: 'lifestyle' }, {}, { effort: 'off' })).results[0])).toBe('Claude Opus 5.6 has no off. It has low, medium, high, xhigh, max.');
    expect(error(plan(change({ kind: 'main', agentId: 'main' }, { model: OPUS, effort: 'xhigh' }, { model: LUNA, effort: 'high' })).results[0])).toContain('GPT-6 Luna has no high');
    expect(error(plan(change({ kind: 'main', agentId: null }, { model: OPUS, effort: 'high' }, { model: null })).results[0])).toContain('needs a default model');
  });

  it('checks an effort against the default model saved with it', () => {
    const everyone = change({ kind: 'main', agentId: null }, { model: OPUS, effort: 'high' }, { model: SONNET });
    const off = change({ kind: 'main', agentId: 'lifestyle' }, {}, { effort: 'off' });
    expect(plan(everyone, off).results.every((result) => result.ok)).toBe(true);
    // The new default is refused, so the effort that only fits it is refused too.
    const refused = change({ kind: 'main', agentId: null }, { model: HAIKU, effort: 'high' }, { model: SONNET });
    expect(plan(refused, off).results.map((result) => result.ok)).toEqual([false, false]);
  });

  it('looks at what follows a refused default again without it', () => {
    // Luna has no high, so everyone stays on Opus. That has medium, which Luna does not.
    const everyone = change({ kind: 'main', agentId: null }, { model: OPUS, effort: 'high' }, { model: LUNA });
    const medium = change({ kind: 'main', agentId: 'lifestyle' }, {}, { effort: 'medium' });
    const { patch, results } = plan(medium, everyone);
    expect(results.map((result) => result.ok)).toEqual([true, false]);
    expect(patch).toEqual({ agents: { entries: { lifestyle: { thinkingDefault: 'medium' } } } });
  });

  it('lets a subagent effort stand on the agent\'s own model when nothing sets one', () => {
    expect(plan(change({ kind: 'sub', agentId: 'taylor' }, {}, { effort: 'off' })).results[0].ok).toBe(true);
    expect(plan(change({ kind: 'sub', agentId: 'main' }, {}, { effort: 'off' })).results[0].ok).toBe(false);
  });
});

describe('saveModelSettings', () => {
  it('sends one config.patch for many config changes and answers in order', async () => {
    const state = fakeGateway();
    const results = await saveModelSettings([
      change({ kind: 'main', agentId: 'lifestyle' }, {}, { model: SONNET }),
      change({ kind: 'main', agentId: 'taylor' }, { model: OPUS }, { model: HAIKU }),
      change({ kind: 'sub', agentId: 'gizmo' }, { model: SONNET, effort: 'xhigh' }, { effort: 'low' }),
    ]);
    expect(results).toEqual([{ ok: true }, expect.objectContaining({ ok: false, code: 'changed' }), { ok: true }]);
    expect(saved(state)).toEqual([{ agents: { entries: { lifestyle: { model: SONNET }, gizmo: { subagents: { thinking: 'low' } } } } }]);
    expect(sent(state, 'config.patch')[0]).toMatchObject({ baseHash: 'h1' });
  });

  it('writes nothing when nothing can be saved', async () => {
    const state = fakeGateway();
    const [result] = await saveModelSettings([change({ kind: 'main', agentId: 'lifestyle' }, { model: HAIKU }, { model: SONNET })]);
    expect(result).toMatchObject({ ok: false, code: 'changed' });
    expect(saved(state)).toEqual([]);
  });

  it('plans again when somebody else changed the config in between', async () => {
    let raced = false;
    const state = fakeGateway({
      before: (method, _params, current) => {
        if (method !== 'config.patch' || raced) return;
        raced = true;
        current.config = mergePatch(current.config, { agents: { entries: { taylor: { thinkingDefault: 'low' } } } }) as Record<string, unknown>;
        current.revision += 1;
        current.applied += 1;
      },
    });
    const results = await saveModelSettings([
      change({ kind: 'main', agentId: 'lifestyle' }, {}, { model: SONNET }),
      change({ kind: 'main', agentId: 'taylor' }, { model: SONNET }, { effort: 'xhigh' }),
    ]);
    expect(results.map((result) => (result.ok ? 'ok' : result.code))).toEqual(['ok', 'changed']);
    expect(saved(state).at(-1)).toEqual({ agents: { entries: { lifestyle: { model: SONNET } } } });
  });

  it('trusts the config over a lost answer, and reports a write that did not land', async () => {
    fakeGateway({ after: (method) => { if (method === 'config.patch') throw new Error('timeout'); } });
    expect(await saveModelSettings([change({ kind: 'main', agentId: 'lifestyle' }, {}, { model: SONNET })])).toEqual([{ ok: true }]);
    resetModelSettings();
    fakeGateway({ before: (method) => { if (method === 'config.patch') throw new Error('rate limit exceeded'); } });
    expect(await saveModelSettings([change({ kind: 'main', agentId: 'lifestyle' }, {}, { model: SONNET })])).toEqual([{ ok: false, code: 'failed', error: 'rate limit exceeded' }]);
  });

  it('saves crons while the gateway is busy with the config, and chats once it is in force', async () => {
    const state = fakeGateway();
    const inner = gateway.call;
    let release = () => {};
    const slow = new Promise<void>((resolve) => { release = resolve; });
    gateway.call = async (method, params) => {
      if (method === 'config.patch') await slow;
      return inner(method, params);
    };
    // The chat keeps the model that was everyone's default; only Sonnet, the new one, has off.
    const saving = saveModelSettings([
      change({ kind: 'main', agentId: null }, { model: OPUS, effort: 'high' }, { model: SONNET }),
      change({ kind: 'chat', agentId: 'lifestyle' }, {}, { model: OPUS, effort: 'max' }),
      change({ kind: 'cron', id: 'j1' }, { model: HAIKU, effort: 'high' }, { model: SONNET }),
    ]);
    await vi.waitFor(() => expect(sent(state, 'cron.update')).toHaveLength(1));
    expect(sent(state, 'sessions.patch')).toEqual([]);
    release();
    expect(await saving).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    expect(state.chats.get('agent:lifestyle:main')).toEqual({ model: OPUS, effort: 'max' });
  });

  it('takes a chat effort that only the new default has', async () => {
    const state = fakeGateway();
    expect(await saveModelSettings([
      change({ kind: 'chat', agentId: 'lifestyle' }, {}, { effort: 'off' }),
      change({ kind: 'main', agentId: null }, { model: OPUS, effort: 'high' }, { model: SONNET }),
    ])).toEqual([{ ok: true }, { ok: true }]);
    expect(state.chats.get('agent:lifestyle:main')).toEqual({ model: undefined, effort: 'off' });
  });

  it('puts back exactly what was there, account and alias included', async () => {
    const source = mergePatch(sourceConfig(), {
      agents: { defaults: { subagents: { model: `${SOL}@openai:someone@example.com` } }, entries: { gizmo: { model: 'opus' } } },
    }) as Record<string, unknown>;
    const state = fakeGateway({ source });
    const places: [SettingTarget, Partial<ModelChoice>][] = [
      [{ kind: 'sub', agentId: null }, { model: SOL }],
      [{ kind: 'main', agentId: 'gizmo' }, { model: OPUS }],
      [{ kind: 'cron', id: 'j1' }, { model: HAIKU, effort: 'high' }],
    ];
    const before = structuredClone(state.config);
    const away = await saveModelSettings(places.map(([target, from]) => change(target, from, { model: LUNA, effort: null })));
    expect(away.map((result) => result.ok)).toEqual([true, true, true]);
    expect(state.config).not.toEqual(before);
    const back = await saveModelSettings(places.map(([target, from]) => change(target, { model: LUNA }, { effort: null, ...from })));
    expect(back).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    expect(state.config).toEqual(before);
    expect(state.jobs.get('j1')).toMatchObject({ payload: { model: `${HAIKU}@anthropic:default` } });
  });

  it('keeps the known catalog after its own save', async () => {
    const state = fakeGateway();
    await readModelSettings({ crons: true });
    await saveModelSettings([change({ kind: 'main', agentId: 'lifestyle' }, {}, { model: SONNET })]);
    expect((await readModelSettings({ crons: true })).settled).toBe(true);
    expect(sent(state, 'models.list')).toHaveLength(4);
  });

  it('refuses what would restart the gateway', async () => {
    const state = fakeGateway({ restart: ['agents.entries.lifestyle.model'] });
    const [result] = await saveModelSettings([change({ kind: 'main', agentId: 'lifestyle' }, {}, { model: SONNET })]);
    expect(error(result)).toContain('restart');
    expect(saved(state)).toEqual([]);
  });

  it('says when the gateway holds a change but has not applied it', async () => {
    vi.useFakeTimers();
    try {
      fakeGateway();
      const inner = gateway.call;
      gateway.call = async (method, params) => {
        const reply = await inner(method, params);
        return method === 'config.get' ? { ...(reply as object), appliedConfigHash: 'r1' } : reply;
      };
      const saving = saveModelSettings([change({ kind: 'main', agentId: 'lifestyle' }, {}, { model: SONNET })]);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(await saving).toEqual([{ ok: true, note: 'Saved, but the gateway has not applied it yet.' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads an agent\'s catalog again before refusing a model it lacks', async () => {
    const state = fakeGateway();
    await readModelSettings({ crons: true });
    const inner = gateway.call;
    gateway.call = async (method, params) => (method === 'models.list' ? { models: [...ROWS, NEON_ROW] } : inner(method, params));
    expect(await saveModelSettings([change({ kind: 'main', agentId: 'lifestyle' }, {}, { model: NEON })])).toEqual([{ ok: true }]);
    expect(saved(state)).toHaveLength(1);
  });

  it('changes a cron\'s model and effort and keeps its account and prompt', async () => {
    const state = fakeGateway();
    const results = await saveModelSettings([change({ kind: 'cron', id: 'j1' }, { model: HAIKU, effort: 'high' }, { model: SONNET, effort: 'medium' })]);
    expect(results).toEqual([{ ok: true }]);
    expect(sent(state, 'cron.update')).toEqual([{ id: 'j1', patch: { payload: { kind: 'agentTurn', model: `${SONNET}@anthropic:default`, thinking: 'medium' } }, expectedConfigRevision: expect.any(String) }]);
    expect(state.jobs.get('j1')).toMatchObject({ payload: { message: 'a private prompt' } });
  });

  it('gives a cron that changes provider the account its agent\'s other crons use for it', async () => {
    const state = fakeGateway({ jobs: JOBS().map((job) => (job.id === 'j4' ? { ...job, enabled: true } : job)) });
    const [result] = await saveModelSettings([change({ kind: 'cron', id: 'j1' }, { model: HAIKU, effort: 'high' }, { model: SOL })]);
    expect(sent(state, 'cron.update')[0]).toMatchObject({ patch: { payload: { model: `${SOL}@openai:someone@example.com` } } });
    expect(result).toMatchObject({ ok: true, note: expect.stringContaining('openai:someone@example.com') });
    // Never another agent's account.
    const [other] = await saveModelSettings([change({ kind: 'cron', id: 'j2' }, { model: OPUS }, { model: SOL })]);
    expect(sent(state, 'cron.update')[1]).toMatchObject({ patch: { payload: { model: SOL } } });
    expect(other).toEqual({ ok: true });
  });

  it('lets a cron follow its defaults again', async () => {
    const state = fakeGateway();
    expect(await saveModelSettings([change({ kind: 'cron', id: 'j1' }, { model: HAIKU, effort: 'high' }, none)])).toEqual([{ ok: true }]);
    expect(sent(state, 'cron.update')[0]).toMatchObject({ id: 'j1', patch: { payload: { kind: 'agentTurn', model: null, thinking: null } } });
  });

  it('checks a cron with no model against its agent\'s subagent model, which it runs on', async () => {
    fakeGateway();
    const effort = (level: string) => saveModelSettings([change({ kind: 'cron', id: 'j3' }, {}, { effort: level })]);
    // Gizmo's subagents run Sonnet, which has off; its default model, Opus, does not.
    expect(await effort('max')).toEqual([{ ok: false, code: 'refused', error: 'Claude Sonnet 5.6 has no max. It has off, low, medium, high, xhigh.' }]);
    expect(await effort('off')).toEqual([{ ok: true }]);
  });

  it('does not overwrite a cron that is changed while its save is being prepared', async () => {
    let raced = 0;
    const touch = (payload: Record<string, unknown>, job: Record<string, unknown> = {}) => fakeGateway({
      before: (method, _params, state) => {
        if (method === 'cron.update' && raced++ === 0) state.jobs.set('j1', mergePatch(state.jobs.get('j1'), { ...job, payload }) as Record<string, unknown>);
      },
    });
    const save = () => saveModelSettings([change({ kind: 'cron', id: 'j1' }, { model: HAIKU, effort: 'high' }, { effort: 'low' })]);
    touch({ model: SONNET });
    expect(await save()).toEqual([expect.objectContaining({ ok: false, code: 'changed' })]);
    // Another part of the cron changed: the save goes through on top of it.
    raced = 0;
    const state = touch({}, { name: 'renamed' });
    expect(await save()).toEqual([{ ok: true }]);
    expect(state.jobs.get('j1')).toMatchObject({ name: 'renamed', payload: { thinking: 'low' } });
  });

  it('finds a cron on a gateway without cron.get, and passes other failures on', async () => {
    fakeGateway({ before: (method) => { if (method === 'cron.get') throw new Error('unknown method: cron.get'); } });
    const inner = gateway.call;
    gateway.call = async (method, params) => inner(method, method === 'cron.update' ? { ...params, expectedConfigRevision: JSON.stringify(JOBS()[0]) } : params);
    const save = () => saveModelSettings([change({ kind: 'cron', id: 'j1' }, { model: HAIKU, effort: 'high' }, { effort: 'low' })]);
    expect(await save()).toEqual([{ ok: true }]);
    fakeGateway({ before: (method) => { if (method === 'cron.get') throw new Error('Gateway connection closed'); } });
    expect(await save()).toEqual([{ ok: false, code: 'failed', error: 'Gateway connection closed' }]);
  });

  it('says when a cron gets an account it did not have', async () => {
    const jobs = [...JOBS(), { id: 'j5', name: 'mail', agentId: 'lifestyle', enabled: true, payload: { kind: 'agentTurn', message: 'm', model: LUNA } }];
    const state = fakeGateway({ jobs });
    const [result] = await saveModelSettings([change({ kind: 'cron', id: 'j5' }, { model: LUNA }, { model: SONNET })]);
    expect(result).toEqual({ ok: true, note: expect.stringContaining('anthropic:default') });
    expect(state.jobs.get('j5')).toMatchObject({ payload: { model: `${SONNET}@anthropic:default` } });
  });

  it('refuses a cron that changed, is gone or runs no agent any more', async () => {
    fakeGateway();
    const results = await saveModelSettings([
      change({ kind: 'cron', id: 'j1' }, { model: OPUS }, { model: SONNET }),
      change({ kind: 'cron', id: 'nope' }, {}, { model: SONNET }),
      change({ kind: 'cron', id: 'c1' }, {}, { model: SONNET }),
    ]);
    expect(results.map((result) => (result.ok ? 'ok' : result.code))).toEqual(['changed', 'changed', 'changed']);
  });

  it('settles a cron and a chat by what the gateway shows when the answer is lost', async () => {
    fakeGateway({ after: (method) => { if (method === 'cron.update' || method === 'sessions.patch') throw new Error('timeout'); } });
    expect(await saveModelSettings([
      change({ kind: 'cron', id: 'j1' }, { model: HAIKU, effort: 'high' }, { model: SONNET }),
      change({ kind: 'chat', agentId: 'main' }, { model: OPUS, effort: 'max' }, { effort: 'low' }),
    ])).toEqual([{ ok: true }, { ok: true }]);
    resetModelSettings();
    fakeGateway({ before: (method) => { if (method === 'cron.update') throw new Error('rate limit exceeded'); } });
    expect(await saveModelSettings([change({ kind: 'cron', id: 'j1' }, { model: HAIKU, effort: 'high' }, { model: SONNET })]))
      .toEqual([{ ok: false, code: 'failed', error: 'rate limit exceeded' }]);
  });

  it('changes only what was changed in a main chat, and lets it follow again', async () => {
    const state = fakeGateway();
    const kim: SettingTarget = { kind: 'chat', agentId: 'main' };
    expect(await saveModelSettings([change(kim, { model: OPUS, effort: 'max' }, { effort: 'low' })])).toEqual([{ ok: true }]);
    expect(await saveModelSettings([change(kim, { model: OPUS, effort: 'low' }, { model: SONNET })])).toEqual([{ ok: true }]);
    expect(await saveModelSettings([change(kim, { model: SONNET, effort: 'low' }, none)])).toEqual([{ ok: true }]);
    expect(sent(state, 'sessions.patch')).toEqual([
      { key: 'agent:main:main', thinkingLevel: 'low' },
      { key: 'agent:main:main', model: SONNET },
      { key: 'agent:main:main', model: null, thinkingLevel: null },
    ]);
  });

  it('says what a chat holds when the gateway stores a pick of its default as following it, so it can be undone', async () => {
    const state = fakeGateway();
    const target: SettingTarget = { kind: 'chat', agentId: 'lifestyle' };
    const before = { model: SONNET, effort: 'low' };
    state.chats.set('agent:lifestyle:main', before);
    const [result] = await saveModelSettings([change(target, before, { model: OPUS })]);
    const now = { model: null, effort: 'low' };
    expect(result).toEqual({ ok: true, now });
    expect(await saveModelSettings([{ target, from: now, to: before }])).toEqual([{ ok: true }]);
    expect(state.chats.get('agent:lifestyle:main')).toEqual(before);
  });

  it('refuses a chat that changed, is gone or belongs to nobody', async () => {
    fakeGateway();
    const results = await saveModelSettings([
      change({ kind: 'chat', agentId: 'main' }, { model: OPUS, effort: 'low' }, { effort: 'high' }),
      change({ kind: 'chat', agentId: 'taylor' }, {}, { effort: 'high' }),
      change({ kind: 'chat', agentId: 'nobody' }, {}, { effort: 'high' }),
    ]);
    expect(results.map((result) => (result.ok ? 'ok' : result.code))).toEqual(['changed', 'changed', 'changed']);
  });

  it('checks a cron against a default saved with it', async () => {
    fakeGateway();
    // Sonnet has off and Luna is the new subagent model, which has no medium.
    expect(await saveModelSettings([
      change({ kind: 'cron', id: 'j3' }, {}, { effort: 'medium' }),
      change({ kind: 'sub', agentId: 'gizmo' }, { model: SONNET, effort: 'xhigh' }, { model: LUNA }),
    ])).toEqual([expect.objectContaining({ ok: false, code: 'refused' }), { ok: true }]);
  });

  it('checks a cron against the default that stays when a new one cannot be saved', async () => {
    fakeGateway({ before: (method) => { if (method === 'config.patch') throw new Error('rate limit exceeded'); } });
    expect(await saveModelSettings([
      change({ kind: 'cron', id: 'j3' }, {}, { effort: 'medium' }),
      change({ kind: 'sub', agentId: 'gizmo' }, { model: SONNET, effort: 'xhigh' }, { model: LUNA }),
    ])).toEqual([{ ok: true }, expect.objectContaining({ ok: false, code: 'failed' })]);
  });
});
