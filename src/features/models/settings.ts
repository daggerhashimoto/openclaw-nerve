/**
 * What runs on which model, and how hard it thinks: the rules behind the Models view, without React.
 *
 * Everything that can be set is one {@link Setting} with its own choice, saved or drafted. What it
 * runs on follows from OpenClaw's own order, which is not the same for every kind:
 *
 * - An agent's default takes everyone's default.
 * - Its main chat takes the agent's default.
 * - Its subagents take everyone's subagents, else whatever the chat that starts them runs on.
 * - A cron takes the model of its agent's subagents before the agent's default, and its effort from
 *   the agent's default.
 * - An effort the config sets for one model comes before everyone's default effort.
 */

import { modelDisplay, modelRefDisplay } from '@/lib/modelLabels';
import { THINKING_LEVELS } from '@/lib/thinkingLevels';
import type { CronModelSettings, ModelChoice, ModelSettingsView, SettingsModel, SettingTarget } from './types';

export type SettingKind = 'main' | 'chat' | 'sub' | 'cron';

/** One place on the page that has a model and an effort. */
export interface Setting {
  key: string;
  kind: SettingKind;
  /** Null for everyone. */
  agentId: string | null;
  own: ModelChoice;
  /** The main chat's session key. */
  chatKey?: string;
  cron?: CronModelSettings;
}

/** A change nobody saved yet. */
export interface Draft extends ModelChoice {
  /** The effort that was last asked for, when the drafted model does not have it: another model may. */
  wants?: string;
}

export type Drafts = ReadonlyMap<string, Draft>;
export const NO_DRAFTS: Drafts = new Map();

/** Everything on the page, with what is needed to work out what each place runs on. */
export interface Board {
  /** In the order they depend on each other: a default always comes before what follows it. */
  settings: ReadonlyMap<string, Setting>;
  models: ReadonlyMap<string, SettingsModel>;
  /** The models that read like another one, with the same name and harness: only their refs tell them apart. */
  twins: ReadonlySet<string>;
  view: ModelSettingsView;
}

/** What a place runs on, and which place decides it. */
export interface Effective {
  /** Null for subagents that take their chat's. */
  model: string | null;
  /** Null when it is the chat's, or when nothing says. */
  effort: string | null;
  /** The key of the place that sets the model; the place's own when it sets it itself. */
  modelFrom: string | null;
  /** The same for the effort; `config` when the config sets one for the model, `model` when it is the model's own. */
  effortFrom: string | null;
}

const NOTHING: ModelChoice = { model: null, effort: null };

export function settingKey(kind: SettingKind, id: string | null): string {
  return `${kind}/${id ?? ''}`;
}

export const EVERYONE_MAIN = settingKey('main', null);
export const EVERYONE_SUB = settingKey('sub', null);

export function sameChoice(a: ModelChoice, b: ModelChoice): boolean {
  return a.model === b.model && a.effort === b.effort;
}

/** The view as settings. `agentOrder` puts the agents in the order of the Agents column. */
export function buildBoard(view: ModelSettingsView, agentOrder: readonly string[] = []): Board {
  const settings = new Map<string, Setting>();
  const add = (kind: SettingKind, id: string | null, setting: Omit<Setting, 'key' | 'kind'>) => {
    const key = settingKey(kind, id);
    settings.set(key, { key, kind, ...setting });
  };
  const place = (id: string) => {
    const at = agentOrder.indexOf(id);
    return at < 0 ? agentOrder.length : at;
  };
  const agents = [...view.agents].sort((a, b) => place(a.id) - place(b.id));
  add('main', null, { agentId: null, own: view.everyone.main });
  add('sub', null, { agentId: null, own: view.everyone.sub });
  for (const agent of agents) {
    add('main', agent.id, { agentId: agent.id, own: agent.main });
    if (agent.chat) {
      const { key, ...own } = agent.chat;
      add('chat', agent.id, { agentId: agent.id, own, chatKey: key });
    }
    add('sub', agent.id, { agentId: agent.id, own: agent.sub });
  }
  const order = new Map(agents.map((agent, index) => [agent.id, index]));
  const crons = [...(view.crons ?? [])].sort((a, b) => (order.get(a.agentId) ?? agents.length) - (order.get(b.agentId) ?? agents.length));
  for (const cron of crons) add('cron', cron.id, { agentId: cron.agentId, own: { model: cron.model, effort: cron.effort }, cron });
  const byText = new Map<string, string[]>();
  for (const model of view.models) {
    const text = modelDisplay(model).full;
    byText.set(text, [...(byText.get(text) ?? []), model.id]);
  }
  const twins = new Set([...byText.values()].filter((ids) => ids.length > 1).flat());
  return { settings, models: new Map(view.models.map((model) => [model.id, model])), twins, view };
}

export function targetOf(setting: Setting): SettingTarget {
  if (setting.kind === 'cron') return { kind: 'cron', id: setting.cron?.id ?? '' };
  if (setting.kind === 'chat') return { kind: 'chat', agentId: setting.agentId ?? '' };
  return { kind: setting.kind, agentId: setting.agentId };
}

// ── Efforts ──────────────────────────────────────────────────────────

/** How far up the ladder an effort is; 0 for off, for adaptive (which has no height) and for one Nerve does not know. */
export function effortHeight(effort: string | null | undefined): number {
  if (effort === 'adaptive') return 0;
  const at = LADDER.indexOf(effort ?? '');
  return at < 0 ? 0 : at;
}

const LADDER: readonly string[] = THINKING_LEVELS.filter((level) => level !== 'adaptive');

/**
 * What an effort becomes on a model that does not offer it, as the gateway fits it: the next one
 * down that thinks at all, else the lowest one up. Null when the model has none.
 */
export function fitEffort(model: SettingsModel | undefined, effort: string | null): string | null {
  if (!model || effort === null || model.levels.includes(effort)) return effort;
  const { levels, thinkingDefault } = model;
  if ((effort === 'persistent' || effort === 'adaptive') && thinkingDefault && levels.includes(thinkingDefault)) return thinkingDefault;
  const thinking = levels.filter((level) => effortHeight(level) > 0).sort((a, b) => effortHeight(b) - effortHeight(a));
  const want = effortHeight(effort);
  return thinking.find((level) => effortHeight(level) <= want) ?? thinking.at(-1) ?? levels[0] ?? null;
}

// ── What a place runs on ─────────────────────────────────────────────

export function choiceOf(board: Board, key: string, drafts: Drafts = NO_DRAFTS): Draft {
  return drafts.get(key) ?? board.settings.get(key)?.own ?? NOTHING;
}

/** The first of `keys` that sets `field`, with its value. */
function firstSet(board: Board, drafts: Drafts, keys: readonly string[], field: keyof ModelChoice): { value: string; from: string } | null {
  for (const key of keys) {
    const value = choiceOf(board, key, drafts)[field];
    if (value !== null) return { value, from: key };
  }
  return null;
}

/** The places that can decide a setting's model, nearest first. */
function modelChain({ key, kind, agentId }: Setting): string[] {
  const main = [settingKey('main', agentId), EVERYONE_MAIN];
  const sub = [settingKey('sub', agentId), EVERYONE_SUB];
  if (kind === 'main') return main;
  if (kind === 'chat') return [key, ...main];
  return kind === 'sub' ? sub : [key, ...sub, ...main];
}

export function effective(board: Board, key: string, drafts: Drafts = NO_DRAFTS): Effective {
  const setting = board.settings.get(key);
  if (!setting) return { model: null, effort: null, modelFrom: null, effortFrom: null };
  const model = firstSet(board, drafts, modelChain(setting), 'model');
  const row = model ? board.models.get(model.value) : undefined;
  const base = { model: model?.value ?? null, modelFrom: model?.from ?? null };
  if (setting.kind === 'sub') {
    const effort = firstSet(board, drafts, modelChain(setting), 'effort');
    return { ...base, effort: fitEffort(row, effort?.value ?? null), effortFrom: effort?.from ?? null };
  }
  const own = firstSet(board, drafts, setting.agentId === null ? [key] : [key, settingKey('main', setting.agentId)], 'effort');
  if (own) return { ...base, effort: fitEffort(row, own.value), effortFrom: own.from };
  const agent = board.view.agents.find((entry) => entry.id === setting.agentId);
  const forModel = model && (agent?.modelEfforts[model.value] ?? board.view.modelEfforts[model.value]);
  if (forModel) return { ...base, effort: fitEffort(row, forModel), effortFrom: 'config' };
  const everyone = firstSet(board, drafts, [EVERYONE_MAIN], 'effort');
  if (everyone) return { ...base, effort: fitEffort(row, everyone.value), effortFrom: everyone.from };
  return { ...base, effort: row?.thinkingDefault ?? null, effortFrom: model && 'model' };
}

/** The model a setting's effort is chosen for: its own, or for subagents of a chat the one the agent's default stands in for. */
export function effortModel(board: Board, key: string, drafts: Drafts = NO_DRAFTS): SettingsModel | undefined {
  const { model } = effective(board, key, drafts);
  const setting = board.settings.get(key);
  const ref = model ?? (setting?.kind === 'sub' ? effective(board, settingKey('main', setting.agentId), drafts).model : null);
  return ref === null ? undefined : board.models.get(ref);
}

/** What changes for a place although nobody drafted it: a default it follows was drafted. */
export function carried(board: Board, key: string, drafts: Drafts): { model: boolean; effort: boolean } {
  if (drafts.size === 0 || drafts.has(key)) return { model: false, effort: false };
  const now = effective(board, key, drafts);
  const before = effective(board, key);
  return { model: now.model !== before.model, effort: now.effort !== before.effort };
}

/** A paused cron runs nothing until it is resumed, so it does not count as using a model. */
export const isActive = (setting: Setting) => setting.cron?.enabled !== false;

/** How many active places take their model or effort from this one. */
export function followerCount(board: Board, key: string, drafts: Drafts = NO_DRAFTS): number {
  let count = 0;
  for (const setting of board.settings.values()) {
    if (setting.key === key || !isActive(setting)) continue;
    const { modelFrom, effortFrom } = effective(board, setting.key, drafts);
    if (modelFrom === key || effortFrom === key) count += 1;
  }
  return count;
}

export interface ModelUse {
  ref: string;
  keys: string[];
}

/**
 * Every model something runs on, most used first, with the places that run on it. With drafts, the
 * order stays the saved one and a model that lost its last place stays in the list, so nothing jumps
 * or disappears before the change is saved.
 */
export function modelsInUse(board: Board, drafts: Drafts = NO_DRAFTS): ModelUse[] {
  const read = (from: Drafts) => {
    const uses = new Map<string, string[]>();
    for (const setting of board.settings.values()) {
      const { model } = effective(board, setting.key, from);
      if (model !== null && isActive(setting)) uses.set(model, [...(uses.get(model) ?? []), setting.key]);
    }
    return uses;
  };
  const saved = [...read(NO_DRAFTS)].sort((a, b) => b[1].length - a[1].length).map(([ref]) => ref);
  const now = drafts.size > 0 ? read(drafts) : null;
  const refs = now ? [...saved, ...[...now.keys()].filter((ref) => !saved.includes(ref))] : saved;
  const uses = now ?? read(NO_DRAFTS);
  return refs.map((ref) => ({ ref, keys: uses.get(ref) ?? [] }));
}

export function canUse(setting: Setting, model: SettingsModel): boolean {
  return !model.agents || setting.agentId === null || model.agents.includes(setting.agentId);
}

// ── Drafting ─────────────────────────────────────────────────────────

/** An effort that had to give way to the model picked with it. */
export interface MovedEffort {
  model: string;
  from: string;
  to: string | null;
}

/**
 * Draft one pick for every given place. Picking what a place already follows keeps it following,
 * an own effort the new model lacks moves to the nearest one it has and comes back with a model that
 * has it, and a draft that says what is saved is no draft.
 */
export function draftPick(board: Board, drafts: Drafts, keys: Iterable<string>, pick: Partial<ModelChoice>): { drafts: Drafts; moved: MovedEffort | null } {
  const next = new Map<string, Draft>(drafts);
  const wanted = new Set(keys);
  let moved: MovedEffort | null = null;
  for (const setting of board.settings.values()) {
    const { key, own } = setting;
    if (!wanted.has(key)) continue;
    const current = choiceOf(board, key, next);
    const wants = pick.effort === undefined ? current.wants ?? current.effort : pick.effort;
    const choice: Draft = { model: current.model, ...pick, effort: wants };
    // It follows, or did before it was drafted: picking what it follows is no choice of its own.
    for (const field of ['model', 'effort'] as const) {
      if (!pick[field] || (current[field] !== null && own[field] !== null)) continue;
      next.set(key, { ...choice, [field]: null });
      if (effective(board, key, next)[field] === pick[field]) choice[field] = null;
    }
    next.set(key, choice);
    if (choice.effort !== null) {
      const model = effortModel(board, key, next);
      const fitted = fitEffort(model, choice.effort);
      if (model && fitted !== choice.effort) {
        moved = { model: model.id, from: choice.effort, to: fitted };
        choice.wants = choice.effort;
        choice.effort = fitted;
      }
    }
    if (sameChoice(choice, own)) next.delete(key);
    else next.set(key, choice);
  }
  return { drafts: next, moved };
}

// ── Words ────────────────────────────────────────────────────────────

export function modelName(board: Board, ref: string): string {
  const model = board.models.get(ref);
  return (model ? modelDisplay(model) : modelRefDisplay(ref)).name;
}

export function modelHarness(board: Board, ref: string): string | null {
  const model = board.models.get(ref);
  return (model ? modelDisplay(model) : modelRefDisplay(ref)).harness;
}

const KIND_WORDS: Record<Exclude<SettingKind, 'cron'>, string> = { main: 'Default', chat: 'Main chat', sub: 'Subagents' };

export type AgentNamer = (agentId: string) => string;

/** What a setting is called beside its owner's name: `Subagents`, or the cron's name without that owner in it. */
export function settingWords(setting: Setting, nameOf: AgentNamer): string {
  const { kind, cron } = setting;
  if (kind !== 'cron') return KIND_WORDS[kind];
  if (!cron) return '';
  const suffix = /^(.+?)\s*\(([^()]+)\)$/.exec(cron.name);
  const owner = suffix?.[2].toLowerCase();
  return suffix && (owner === nameOf(cron.agentId).toLowerCase() || owner === cron.agentId.toLowerCase()) ? suffix[1] : cron.name;
}

export function ownerWords(setting: Setting, nameOf: AgentNamer): string {
  return setting.agentId === null ? 'Everyone' : nameOf(setting.agentId);
}

/** What a place runs on: `Claude Opus 5.6, high`, or what subagents take from the chat that starts them. */
export function runsOnWords(board: Board, key: string, drafts: Drafts = NO_DRAFTS): string {
  const { model, effort } = effective(board, key, drafts);
  const isSub = board.settings.get(key)?.kind === 'sub';
  if (model === null && effort === null) return isSub ? 'same as the chat' : 'no model';
  const name = model === null ? 'the chat’s model' : modelName(board, model);
  return `${name}, ${effort ?? (isSub ? 'the chat’s effort' : 'its own effort')}`;
}

/** The place a value comes from, in a sentence: `everyone's default`, `Kim's subagents`. */
function sourceWords(board: Board, from: string | null, nameOf: AgentNamer): string {
  if (from === null) return 'the chat that starts them';
  if (from === 'config') return 'the config for this model';
  if (from === 'model') return 'the model itself';
  const setting = board.settings.get(from);
  const owner = !setting || setting.agentId === null ? 'everyone' : nameOf(setting.agentId);
  return `${owner}’s ${setting?.kind === 'sub' ? 'subagents' : 'default'}`;
}

/** Where a place's values come from when it does not set them itself, or null when it sets both. */
export function followsWords(board: Board, key: string, drafts: Drafts, nameOf: AgentNamer): string | null {
  const { modelFrom, effortFrom } = effective(board, key, drafts);
  // Only subagents have a chat to take from. Anything else without a source has no model at all.
  const isSub = board.settings.get(key)?.kind === 'sub';
  const words = (from: string | null) => (from === key || (from === null && !isSub) ? null : sourceWords(board, from, nameOf));
  const model = words(modelFrom);
  const effort = words(effortFrom);
  if (model === null && effort === null) return null;
  if (model === null) return `Effort from ${effort}.`;
  if (effort === null) return `Model from ${model}.`;
  return model === effort ? `Follows ${model}.` : `Model from ${model}, effort from ${effort}.`;
}
