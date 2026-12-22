import { describe, expect, it } from 'vitest';
import {
  buildBoard, canUse, carried, draftPick, effective, effortHeight, effortModel, EVERYONE_MAIN, EVERYONE_SUB, fitEffort, followerCount,
  followsWords, modelsInUse, NO_DRAFTS, runsOnWords, settingWords, targetOf,
} from './settings';
import { FLASH, fleet, HAIKU, MODELS, NEON, OPUS, SONNET, ZEN_OPUS } from './fixture';
import type { ModelSettingsView } from './types';

const board = (change?: (view: ModelSettingsView) => void) => buildBoard(fleet(change));
const names: Record<string, string> = { main: 'Kim', gizmo: 'Gizmo', raven: 'Raven' };
const nameOf = (id: string) => names[id];
const model = (id: string) => MODELS.find((row) => row.id === id);

describe('what a place runs on', () => {
  it('gives an agent everyone\'s default where it sets nothing', () => {
    expect(effective(board(), 'main/raven')).toEqual({ model: OPUS, effort: 'high', modelFrom: EVERYONE_MAIN, effortFrom: EVERYONE_MAIN });
    expect(effective(board(), 'main/main')).toEqual({ model: OPUS, effort: 'xhigh', modelFrom: 'main/main', effortFrom: 'main/main' });
    expect(effective(board(), 'main/gizmo')).toEqual({ model: FLASH, effort: 'high', modelFrom: 'main/gizmo', effortFrom: EVERYONE_MAIN });
  });

  it('gives a main chat its agent\'s default, each half on its own', () => {
    expect(effective(board(), 'chat/gizmo')).toEqual({ model: FLASH, effort: 'high', modelFrom: 'main/gizmo', effortFrom: EVERYONE_MAIN });
    expect(effective(board((view) => { view.agents[0].chat!.model = null; }), 'chat/main')).toMatchObject({ model: OPUS, modelFrom: 'main/main', effort: 'max', effortFrom: 'chat/main' });
  });

  it('gives subagents everyone\'s, and leaves the rest to the chat that starts them', () => {
    expect(effective(board(), 'sub/main')).toEqual({ model: SONNET, effort: null, modelFrom: EVERYONE_SUB, effortFrom: null });
    expect(effective(board((view) => { view.everyone.sub.model = null; }), 'sub/main')).toEqual({ model: null, effort: null, modelFrom: null, effortFrom: null });
  });

  it('gives a cron its agent\'s subagent model before the agent\'s default, and the effort of the default', () => {
    expect(effective(board(), 'cron/c2')).toEqual({ model: FLASH, effort: 'high', modelFrom: 'sub/gizmo', effortFrom: EVERYONE_MAIN });
    const everyonesSub = board((view) => { view.agents[1].sub = { model: null, effort: null }; });
    expect(effective(everyonesSub, 'cron/c2')).toMatchObject({ model: SONNET, modelFrom: EVERYONE_SUB });
    const noSub = board((view) => { view.agents[1].sub = { model: null, effort: null }; view.everyone.sub.model = null; });
    expect(effective(noSub, 'cron/c2')).toMatchObject({ model: FLASH, modelFrom: 'main/gizmo' });
  });

  it('puts an effort set for one model before everyone\'s, and an agent\'s own before both', () => {
    const forModel = board((view) => { view.modelEfforts = { [OPUS]: 'low' }; });
    expect(effective(forModel, 'main/raven')).toMatchObject({ effort: 'low', effortFrom: 'config' });
    expect(effective(forModel, 'main/main')).toMatchObject({ effort: 'xhigh', effortFrom: 'main/main' });
    expect(effective(forModel, EVERYONE_MAIN)).toMatchObject({ effort: 'high', effortFrom: EVERYONE_MAIN });
    const forAgent = board((view) => { view.modelEfforts = { [OPUS]: 'low' }; view.agents[2].modelEfforts = { [OPUS]: 'max' }; });
    expect(effective(forAgent, 'main/raven')).toMatchObject({ effort: 'max', effortFrom: 'config' });
  });

  it('falls back to the model\'s own effort, or says nothing', () => {
    const unset = board((view) => { view.everyone.main.effort = null; });
    expect(effective(unset, 'main/raven')).toMatchObject({ effort: 'medium', effortFrom: 'model' });
    const unknown = board((view) => { view.everyone.main = { model: 'x/gone', effort: null }; });
    expect(effective(unknown, 'main/raven')).toEqual({ model: 'x/gone', effort: null, modelFrom: EVERYONE_MAIN, effortFrom: 'model' });
  });

  it('shows the effort the gateway fits an inherited one to', () => {
    const view = board((entry) => { entry.everyone.main.effort = 'xhigh'; entry.agents[2].main.model = HAIKU; });
    expect(effective(view, 'main/raven')).toMatchObject({ model: HAIKU, effort: 'high', effortFrom: EVERYONE_MAIN });
  });
});

describe('efforts', () => {
  it('climb in order, with off and adaptive on the ground', () => {
    expect(['off', 'adaptive', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].map(effortHeight)).toEqual([0, 0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(effortHeight('unheard-of')).toBe(0);
  });

  it('fit a model that lacks them: the next one down, else the lowest, else off', () => {
    expect(fitEffort(model(HAIKU), 'medium')).toBe('low');
    expect(fitEffort(model(HAIKU), 'max')).toBe('high');
    expect(fitEffort(model(ZEN_OPUS), 'minimal')).toBe('low');
    expect(fitEffort(model(FLASH), 'persistent')).toBe('high');
    expect(fitEffort({ ...model(HAIKU)!, levels: ['off'] }, 'high')).toBe('off');
    expect(fitEffort(model(NEON), 'high')).toBeNull();
    expect(fitEffort(undefined, 'high')).toBe('high');
    expect(fitEffort(model(HAIKU), null)).toBeNull();
  });

  it('are chosen for the agent\'s own model where subagents take their chat\'s', () => {
    const view = board((entry) => { entry.everyone.sub.model = null; });
    expect(effortModel(view, 'sub/main')?.id).toBe(OPUS);
    expect(effortModel(board(), 'sub/main')?.id).toBe(SONNET);
  });
});

describe('models in use', () => {
  it('count every active place, also those that follow, most used first', () => {
    const uses = modelsInUse(board());
    expect(uses.map(({ ref, keys }) => [ref, keys.length])).toEqual([[OPUS, 5], [FLASH, 4], [SONNET, 3]]);
    expect(uses.flatMap(({ keys }) => keys)).not.toContain('cron/c3');
  });

  it('keep their order while a change is drafted, and a model that lost its last place', () => {
    const view = board();
    const { drafts } = draftPick(view, NO_DRAFTS, ['main/gizmo', 'sub/gizmo'], { model: HAIKU });
    const uses = modelsInUse(view, drafts);
    expect(uses.map(({ ref }) => ref)).toEqual([OPUS, FLASH, SONNET, HAIKU]);
    expect(uses[1]).toEqual({ ref: FLASH, keys: [] });
    expect(uses[3].keys).toEqual(['main/gizmo', 'chat/gizmo', 'sub/gizmo', 'cron/c2']);
  });

  it('are kept from agents that cannot use them', () => {
    const { settings, models } = board();
    const can = (key: string) => canUse(settings.get(key)!, models.get(NEON)!);
    expect([can('main/main'), can('cron/c1'), can('main/gizmo'), can(EVERYONE_MAIN)]).toEqual([true, true, false, true]);
  });
});

describe('drafting a pick', () => {
  it('sets it where it was picked and drops it again when it is what is saved', () => {
    const view = board();
    const first = draftPick(view, NO_DRAFTS, ['main/main'], { model: SONNET });
    expect([...first.drafts]).toEqual([['main/main', { model: SONNET, effort: 'xhigh' }]]);
    expect(draftPick(view, first.drafts, ['main/main'], { model: OPUS }).drafts.size).toBe(0);
  });

  it('keeps following when the pick is what it follows', () => {
    const view = board();
    expect(draftPick(view, NO_DRAFTS, ['main/raven'], { model: OPUS }).drafts.size).toBe(0);
    expect(draftPick(view, NO_DRAFTS, ['main/raven'], { effort: 'high' }).drafts.size).toBe(0);
    expect(draftPick(view, NO_DRAFTS, ['main/raven'], { effort: 'low' }).drafts.get('main/raven')).toEqual({ model: null, effort: 'low' });
  });

  it('follows again when what it followed is picked after something else', () => {
    const view = board();
    const away = draftPick(view, NO_DRAFTS, ['chat/gizmo'], { model: HAIKU, effort: 'low' });
    expect(away.drafts.get('chat/gizmo')).toEqual({ model: HAIKU, effort: 'low' });
    expect(draftPick(view, away.drafts, ['chat/gizmo'], { model: FLASH, effort: 'high' }).drafts.size).toBe(0);
    // A place that set it itself keeps saying so.
    const own = draftPick(view, draftPick(view, NO_DRAFTS, ['chat/main'], { model: HAIKU }).drafts, ['chat/main'], { model: OPUS, effort: 'max' });
    expect(own.drafts.size).toBe(0);
  });

  it('moves everything on a model without cutting what follows loose', () => {
    const view = board();
    const opus = modelsInUse(view).find(({ ref }) => ref === OPUS)!.keys;
    const { drafts } = draftPick(view, NO_DRAFTS, [...opus].reverse(), { model: SONNET });
    expect([...drafts.keys()]).toEqual([EVERYONE_MAIN, 'main/main', 'chat/main', 'cron/c1']);
    expect(effective(view, 'main/raven', drafts)).toMatchObject({ model: SONNET, modelFrom: EVERYONE_MAIN });
    expect(modelsInUse(view, drafts).find(({ ref }) => ref === OPUS)!.keys).toEqual([]);
  });

  it('moves an own effort the new model lacks, says so, and leaves an inherited one alone', () => {
    const view = board();
    const own = draftPick(view, NO_DRAFTS, ['chat/main'], { model: SONNET });
    expect(own.drafts.get('chat/main')).toEqual({ model: SONNET, effort: 'xhigh', wants: 'max' });
    expect(own.moved).toEqual({ model: SONNET, from: 'max', to: 'xhigh' });
    const inherited = draftPick(view, NO_DRAFTS, ['chat/gizmo'], { model: ZEN_OPUS });
    expect(inherited).toEqual({ drafts: new Map([['chat/gizmo', { model: ZEN_OPUS, effort: null }]]), moved: null });
    const none = draftPick(view, NO_DRAFTS, ['main/main'], { model: NEON });
    expect(none.drafts.get('main/main')).toEqual({ model: NEON, effort: null, wants: 'xhigh' });
    expect(none.moved).toEqual({ model: NEON, from: 'xhigh', to: null });
  });

  it('gets the effort back that was wanted when a later model has it', () => {
    const view = board();
    let drafts = NO_DRAFTS;
    for (const model of [NEON, HAIKU, SONNET]) ({ drafts } = draftPick(view, drafts, ['chat/main'], { model }));
    expect(drafts.get('chat/main')).toEqual({ model: SONNET, effort: 'xhigh', wants: 'max' });
    expect(draftPick(view, drafts, ['chat/main'], { model: OPUS })).toEqual({ drafts: NO_DRAFTS, moved: null });
    // An effort picked by hand is the new wish.
    ({ drafts } = draftPick(view, drafts, ['chat/main'], { effort: 'low' }));
    expect(draftPick(view, drafts, ['chat/main'], { model: OPUS }).drafts.get('chat/main')).toEqual({ model: OPUS, effort: 'low' });
  });

  it('lets a place follow again', () => {
    const { drafts } = draftPick(board(), NO_DRAFTS, ['chat/main', 'main/raven'], { model: null, effort: null });
    expect([...drafts]).toEqual([['chat/main', { model: null, effort: null }]]);
  });

  it('shows what a drafted default carries along, half by half', () => {
    const view = board();
    const { drafts } = draftPick(view, NO_DRAFTS, [EVERYONE_MAIN], { model: SONNET, effort: 'low' });
    expect(carried(view, 'main/raven', drafts)).toEqual({ model: true, effort: true });
    expect(carried(view, 'main/gizmo', drafts)).toEqual({ model: false, effort: true });
    expect(carried(view, 'main/main', drafts)).toEqual({ model: false, effort: false });
    expect(carried(view, EVERYONE_MAIN, drafts)).toEqual({ model: false, effort: false });
  });
});

describe('words', () => {
  it('say who follows and from where', () => {
    const view = board();
    expect(followsWords(view, 'main/raven', NO_DRAFTS, nameOf)).toBe('Follows everyone’s default.');
    expect(followsWords(view, 'chat/gizmo', NO_DRAFTS, nameOf)).toBe('Model from Gizmo’s default, effort from everyone’s default.');
    expect(followsWords(view, 'cron/c2', NO_DRAFTS, nameOf)).toBe('Model from Gizmo’s subagents, effort from everyone’s default.');
    expect(followsWords(view, 'sub/main', NO_DRAFTS, nameOf)).toBe('Model from everyone’s subagents, effort from the chat that starts them.');
    expect(followsWords(view, 'main/gizmo', NO_DRAFTS, nameOf)).toBe('Effort from everyone’s default.');
    expect(followsWords(view, 'main/main', NO_DRAFTS, nameOf)).toBeNull();
    const forModel = board((entry) => { entry.modelEfforts = { [FLASH]: 'low' }; });
    expect(followsWords(forModel, 'main/gizmo', NO_DRAFTS, nameOf)).toBe('Effort from the config for this model.');
  });

  it('call a cron by its name, without the agent it stands under', () => {
    const called = (name: string) => {
      const view = board((entry) => { entry.crons![0].name = name; });
      return settingWords(view.settings.get('cron/c1')!, nameOf);
    };
    expect(['Pulse (Kim)', 'Pulse (main)', 'Pulse (weekly)', '(Kim)'].map(called)).toEqual(['Pulse', 'Pulse', 'Pulse (weekly)', '(Kim)']);
    expect(settingWords(board().settings.get('sub/main')!, nameOf)).toBe('Subagents');
  });

  it('say where a value comes from, also when only the model decides', () => {
    const bare = board((entry) => { entry.everyone = { main: { model: OPUS, effort: null }, sub: { model: null, effort: null } }; });
    const from = (key: string, view = bare) => followsWords(view, key, NO_DRAFTS, nameOf);
    expect(from(EVERYONE_MAIN)).toBe('Effort from the model itself.');
    expect(from(EVERYONE_SUB)).toBe('Follows the chat that starts them.');
    const unknown = board((entry) => { entry.everyone = { main: { model: 'x/some-model', effort: null }, sub: { model: null, effort: null } }; });
    expect(from('main/raven', unknown)).toBe('Model from everyone’s default, effort from the model itself.');
    const nothing = board((entry) => { entry.everyone = { main: { model: null, effort: null }, sub: { model: null, effort: null } }; });
    expect(from(EVERYONE_MAIN, nothing)).toBeNull();
  });

  it('count the places a default reaches', () => {
    expect(followerCount(board(), EVERYONE_MAIN)).toBe(4);
    expect(followerCount(board(), 'main/main')).toBe(0);
    expect(followerCount(board(), 'sub/gizmo')).toBe(1);
  });

  it('name what a place runs on', () => {
    const view = board();
    expect(runsOnWords(view, 'main/main')).toBe('Claude Opus 5.6, xhigh');
    expect(runsOnWords(view, 'sub/main')).toBe('Claude Sonnet 5.6, the chat’s effort');
    const { drafts } = draftPick(view, NO_DRAFTS, ['main/main'], { model: SONNET });
    expect(runsOnWords(view, 'main/main', drafts)).toBe('Claude Sonnet 5.6, xhigh');
    const bare = board((entry) => { entry.everyone = { main: { model: 'x/some-model', effort: null }, sub: { model: null, effort: null } }; });
    expect(runsOnWords(bare, 'sub/main')).toBe('same as the chat');
    expect(runsOnWords(bare, 'main/raven')).toBe('some-model, its own effort');
  });
});

describe('the board', () => {
  it('takes the order of the Agents column and groups the crons by it', () => {
    const view = buildBoard(fleet(), ['gizmo', 'main']);
    expect([...view.settings.keys()]).toEqual([
      EVERYONE_MAIN, EVERYONE_SUB, 'main/gizmo', 'chat/gizmo', 'sub/gizmo', 'main/main', 'chat/main', 'sub/main', 'main/raven', 'sub/raven',
      'cron/c2', 'cron/c1', 'cron/c3',
    ]);
  });

  it('knows the models that read like another one', () => {
    expect(board().twins).toEqual(new Set());
    const shared = MODELS.find(({ id }) => id === ZEN_OPUS)!;
    const twins = board((entry) => { entry.models.push({ ...shared, id: 'opencode-eu/claude-opus-5-6' }); }).twins;
    expect(twins).toEqual(new Set([ZEN_OPUS, 'opencode-eu/claude-opus-5-6']));
  });

  it('names each place for the server', () => {
    const { settings } = board();
    expect(['main/', 'sub/main', 'chat/main', 'cron/c1'].map((key) => targetOf(settings.get(key)!))).toEqual([
      { kind: 'main', agentId: null }, { kind: 'sub', agentId: 'main' }, { kind: 'chat', agentId: 'main' }, { kind: 'cron', id: 'c1' },
    ]);
  });
});
