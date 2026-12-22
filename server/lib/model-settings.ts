/**
 * Every model and effort an operator can set, in one place: everyone's defaults, each agent's
 * default, main chat and subagents, and the crons that run an agent.
 *
 * Reading builds one trimmed view from the gateway. A value is either set in that place or null,
 * which means the place follows its default; what it follows is worked out by the page
 * (`src/features/models/settings.ts`), because it has to show the same for changes nobody saved yet.
 * Nothing else from the config leaves the server.
 *
 * Writing takes a list of changes, each with what the page showed (`from`) and what it should
 * become (`to`). A change whose place no longer holds `from` is refused, so nothing somebody else
 * set meanwhile is overwritten. All config changes of a list go out as one `config.patch`, so the
 * gateway reloads once. Every change gets its own answer: one that fails does not stop the others.
 * @module
 */

import { gatewayRpcCall } from './gateway-rpc.js';
import { gatewayConnection, unsupportedRequirement } from './gateway-support.js';
import { buildCatalogFromModelsList, isRecord, type GatewayModelInfo, type ModelConfigHints } from './model-catalog.js';
import { createMutex } from './mutex.js';

// ── What the page gets ───────────────────────────────────────────────

/** What one place sets for itself; null follows its default. A model is `provider/model`, without an account. */
export interface ModelChoice {
  model: string | null;
  effort: string | null;
}

export interface AgentModelSettings {
  id: string;
  /** The name in the config, for an agent whose own identity name the page does not know. */
  name: string | null;
  main: ModelChoice;
  sub: ModelChoice;
  /** The agent's main chat, or null when it has none yet. */
  chat: (ModelChoice & { key: string }) | null;
  /** Efforts this agent's config sets for single models. They come before everyone's default effort. */
  modelEfforts: Record<string, string>;
}

export interface CronSchedule {
  kind: string;
  everyMs?: number;
  expr?: string;
  tz?: string;
  at?: string;
}

export interface CronModelSettings extends ModelChoice {
  id: string;
  name: string;
  agentId: string;
  enabled: boolean;
  running: boolean;
  lastStatus: string | null;
  schedule: CronSchedule | null;
  /** When it runs next; null while it is paused. Tells a time zone apart that the schedule does not name. */
  nextRunAtMs: number | null;
}

/** A model that at least one agent can use. */
export interface SettingsModel extends Pick<GatewayModelInfo, 'id' | 'label' | 'name' | 'alias' | 'provider' | 'providerName' | 'runtime' | 'thinkingDefault'> {
  /** The effort levels it offers, lowest first, in the gateway's order. */
  levels: string[];
  /** The agents that can use it, when not all of them can. */
  agents?: string[];
}

export interface ModelSettingsView {
  everyone: { main: ModelChoice; sub: ModelChoice };
  agents: AgentModelSettings[];
  /** Null when this gateway has no crons. */
  crons: CronModelSettings[] | null;
  /** Active crons that run no agent (a command, a script, a chat event), so they have no model. */
  otherCrons: number;
  models: SettingsModel[];
  /** Efforts the config sets for single models, for every agent. They come before everyone's default effort. */
  modelEfforts: Record<string, string>;
  /** False while the gateway is still finding models or a newer catalog is being read: worth asking again. */
  settled: boolean;
  /** True when the gateway held config values back because Nerve's connection has no admin access. */
  partial: boolean;
}

// ── What the page sends ──────────────────────────────────────────────

/** One place on the page. For `main` and `sub`, `agentId: null` is everyone. */
export type SettingTarget =
  | { kind: 'main' | 'sub'; agentId: string | null }
  | { kind: 'chat'; agentId: string }
  | { kind: 'cron'; id: string };

export interface SettingChange {
  target: SettingTarget;
  /** What the page showed for this place. */
  from: ModelChoice;
  to: ModelChoice;
}

export type ChangeResult =
  /**
   * `note` says what else came of it, such as another account. `now` is what the place holds when that
   * is not what was asked for word by word: a chat's pick of its agent's default is stored as following it.
   */
  | { ok: true; note?: string; now?: ModelChoice }
  /** `changed`: the place no longer held `from`. `refused`: not something this place can be set to. `failed`: the gateway. */
  | { ok: false; code: 'changed' | 'refused' | 'failed'; error: string };

/** A change that cannot be made, in words for the operator. */
class Refusal extends Error {
  readonly code: 'changed' | 'refused';

  constructor(message: string, code: 'changed' | 'refused' = 'refused') {
    super(message);
    this.name = 'Refusal';
    this.code = code;
  }
}

const CHANGED = 'This was changed somewhere else meanwhile. It now shows the new value.';

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

function changeFailure(err: unknown): ChangeResult {
  if (err instanceof Refusal) return { ok: false, code: err.code, error: err.message };
  return { ok: false, code: 'failed', error: messageOf(err) };
}

// ── The config ───────────────────────────────────────────────────────

type Dict = Record<string, unknown>;

/** The implicit agent of a config that lists none. */
const IMPLICIT_AGENT = 'main';

export interface GatewayConfig {
  source: Dict;
  hash: string | null;
  /** False while the gateway has not applied the config it holds yet; true when it does not say. */
  applied: boolean;
  partial: boolean;
}

function dict(value: unknown): Dict {
  return isRecord(value) ? value : {};
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** A config model is a ref, or an object whose `primary` is one, beside its fallbacks. */
function primaryOf(value: unknown): string | null {
  return text(isRecord(value) ? value.primary : value);
}

/** The effort a model entry sets, `params.thinking`; `false` and `disabled` mean off. */
function paramsEffort(entry: unknown): string | null {
  const value = dict(dict(entry).params).thinking;
  if (value === false) return 'off';
  const level = text(value)?.toLowerCase() ?? null;
  return level === 'disabled' ? 'off' : level;
}

function modelEfforts(models: unknown): Record<string, string> {
  const efforts: Record<string, string> = {};
  for (const [ref, entry] of Object.entries(dict(models))) {
    const effort = paramsEffort(entry);
    if (effort) efforts[splitPin(ref).model] = effort;
  }
  return efforts;
}

function agentDefaults(source: Dict): Dict {
  return dict(dict(source.agents).defaults);
}

function agentEntries(source: Dict): Dict {
  return dict(dict(source.agents).entries);
}

function agentIdsOf(source: Dict): string[] {
  const ids = Object.keys(agentEntries(source));
  return ids.length > 0 ? ids : [IMPLICIT_AGENT];
}

/** A config from before agents had entries: its list can be read, but not patched one agent at a time. */
function hasAgentList(source: Dict): boolean {
  const { list, entries } = dict(source.agents);
  return Array.isArray(list) && list.length > 0 && !isRecord(entries);
}

export function readConfig(reply: unknown): GatewayConfig {
  const snapshot = dict(reply);
  const revision = snapshot.configRevisionHash;
  const applied = snapshot.appliedConfigHash;
  return {
    source: dict(snapshot.sourceConfig ?? snapshot.parsed),
    hash: text(snapshot.hash),
    applied: !revision || !applied || revision === applied,
    partial: snapshot.parsed === null,
  };
}

/** The part of the config that holds a place's own values: the defaults or an agent's entry, or its `subagents`. */
function holderOf(source: Dict, target: { kind: 'main' | 'sub'; agentId: string | null }): Dict {
  const base = target.agentId === null ? agentDefaults(source) : dict(agentEntries(source)[target.agentId]);
  return target.kind === 'sub' ? dict(base.subagents) : base;
}

const effortKey = (kind: 'main' | 'sub') => (kind === 'sub' ? 'thinking' : 'thinkingDefault');

function configChoice(source: Dict, target: { kind: 'main' | 'sub'; agentId: string | null }, catalogs: Catalogs): ModelChoice {
  const holder = holderOf(source, target);
  const ref = primaryOf(holder.model);
  return { model: ref && plainModel(ref, catalogs, target.agentId), effort: text(holder[effortKey(target.kind)]) };
}

// ── Accounts ─────────────────────────────────────────────────────────

/** What can follow an `@` and still belong to the model: a release date or a quantization, as `@20241022` or `@q4_k_m`. */
const MODEL_SUFFIX = /^(?:\d{8}|i?q\d+(?:_[a-z0-9]+)*|\d+bit)(?=@|$)/i;

/**
 * Split `provider/model@<account>` the way OpenClaw does: at the first `@` after the last slash
 * that does not belong to the model. The account can hold another `@`, for example in an e-mail address.
 */
export function splitPin(ref: string): { model: string; pin: string | null } {
  let at = ref.indexOf('@', ref.lastIndexOf('/') + 1);
  while (at > 0 && MODEL_SUFFIX.test(ref.slice(at + 1))) at = ref.indexOf('@', at + 1);
  const pin = at > 0 ? ref.slice(at + 1).trim() : '';
  return pin ? { model: ref.slice(0, at).trim(), pin } : { model: ref, pin: null };
}

const providerOf = (ref: string) => splitPin(ref).model.split('/')[0];

/** Which providers each account serves. */
type Accounts = ReadonlyMap<string, ReadonlySet<string>>;

/** Read them from `models.authStatus`. */
export function accountIndex(status: unknown): Accounts {
  const index = new Map<string, Set<string>>();
  const providers = dict(status).providers;
  for (const row of Array.isArray(providers) ? providers : []) {
    const { provider, authProvider, profiles } = dict(row);
    for (const profile of Array.isArray(profiles) ? profiles : []) {
      const id = text(dict(profile).profileId);
      if (!id) continue;
      const serves = index.get(id) ?? new Set<string>();
      for (const name of [provider, authProvider]) if (typeof name === 'string' && name) serves.add(name);
      index.set(id, serves);
    }
  }
  return index;
}

function accountServes(pin: string, model: string, accounts: Accounts | null): boolean {
  const provider = providerOf(model);
  return pin.startsWith(`${provider}:`) || Boolean(accounts?.get(pin)?.has(provider));
}

/**
 * The ref to store when `model` replaces `current`. A pinned account stays while it serves the new
 * model. When it cannot, or a place without one changes provider, the first of `others` that serves
 * it is taken; whatever that changes about the account is said in `note`.
 */
export function withAccount({ current, ranOn, model, accounts, others = [] }: {
  current: string | null;
  /** The model it ran on until now: its own, or the one it followed. */
  ranOn: string | null;
  model: string;
  /** Null when the gateway could not say. */
  accounts: Accounts | null;
  others?: readonly string[];
}): { ref: string; note?: string } {
  const pin = current && splitPin(current).pin;
  const sameProvider = ranOn !== null && providerOf(ranOn) === providerOf(model);
  if (pin && (sameProvider || accountServes(pin, model, accounts))) return { ref: `${model}@${pin}` };
  if (!pin && sameProvider) return { ref: model };
  if (pin && !accounts) {
    throw new Refusal(`It is pinned to the account ${pin}, and Nerve could not read whether that serves ${model}. Try again.`);
  }
  const other = others.find((candidate) => accountServes(candidate, model, accounts));
  const ref = other ? `${model}@${other}` : model;
  if (pin) return { ref, note: `It used the account ${pin}, which does not serve ${model}. It now uses ${other ?? 'the usual account'}.` };
  return other ? { ref, note: `It now uses the account ${other}, as other crons of its agent do.` } : { ref };
}

/**
 * The ref each place held before its last save here, with its account or as the alias it was. The
 * page never sees either, so a place that goes back to that model, by Undo or by hand, gets exactly
 * this back.
 */
const replacedRefs = new Map<string, string>();

function placeOf(target: SettingTarget): string {
  return target.kind === 'cron' ? `cron/${target.id}` : `${target.kind}/${target.agentId ?? ''}`;
}

// ── The catalog ──────────────────────────────────────────────────────

/** Rows carry their own alias and tags here, so the config adds nothing to them. */
const NO_HINTS: ModelConfigHints = { primary: null, fallbacks: [], aliases: new Map(), allowlisted: new Set() };

export type Catalogs = ReadonlyMap<string, readonly SettingsModel[]>;

/**
 * The `provider/model` a config ref stands for, without its account. Like OpenClaw it can also be an
 * alias, alone or behind its provider, or a model's name that only one provider has.
 */
export function plainModel(ref: string, catalogs: Catalogs, agentId: string | null): string {
  const { model } = splitPin(ref);
  const rows = agentId === null ? [...catalogs.values()].flat() : catalogs.get(agentId) ?? [];
  if (rows.some((row) => row.id === model)) return model;
  const name = model.toLowerCase();
  const aliased = rows.find(({ alias, provider }) => alias && [alias, `${provider}/${alias}`].some((text) => text.toLowerCase() === name));
  if (aliased) return aliased.id;
  const named = new Set(rows.map(({ id }) => id).filter((id) => [id, id.slice(id.indexOf('/') + 1)].some((text) => text.toLowerCase() === name)));
  return named.size === 1 ? [...named][0] : model;
}

export function readCatalog(reply: unknown): SettingsModel[] {
  const rows = dict(reply).models;
  return buildCatalogFromModelsList(Array.isArray(rows) ? rows : [], NO_HINTS).map((row) => ({
    id: row.id,
    label: row.label,
    provider: row.provider,
    ...(row.name ? { name: row.name } : {}),
    ...(row.alias ? { alias: row.alias } : {}),
    ...(row.providerName ? { providerName: row.providerName } : {}),
    ...(row.runtime ? { runtime: row.runtime } : {}),
    ...(row.thinkingDefault ? { thinkingDefault: row.thinkingDefault } : {}),
    levels: (row.thinkingLevels ?? []).map((level) => level.id),
  }));
}

/**
 * An agent's catalog with only the default efforts that are the models' own. The gateway reports one
 * after what the config sets, for this agent, for the model or for everyone, and where one of them
 * does it says nothing about the model.
 */
export function withOwnDefaults(rows: readonly SettingsModel[], source: Dict, agentId: string): SettingsModel[] {
  const entry = dict(agentEntries(source)[agentId]);
  const defaults = agentDefaults(source);
  const isSet = text(entry.thinkingDefault) !== null || text(defaults.thinkingDefault) !== null;
  const byModel = { ...modelEfforts(defaults.models), ...modelEfforts(entry.models) };
  return rows.map(({ thinkingDefault, ...row }) => (
    thinkingDefault && !isSet && !(row.id in byModel) ? { ...row, thinkingDefault } : row
  ));
}

/** Every model any agent can use, once. */
export function mergeCatalogs(catalogs: Catalogs): SettingsModel[] {
  const merged = new Map<string, SettingsModel & { agents: string[] }>();
  for (const [agentId, rows] of catalogs) {
    for (const { thinkingDefault, ...row } of rows) {
      const known = merged.get(row.id) ?? { ...row, agents: [] };
      known.agents.push(agentId);
      if (thinkingDefault) known.thinkingDefault ??= thinkingDefault;
      merged.set(row.id, known);
    }
  }
  return [...merged.values()].map(({ agents, ...row }) => (agents.length === catalogs.size ? row : { ...row, agents }));
}

// ── Chats and crons ──────────────────────────────────────────────────

/** An agent's main chat is always `main`: OpenClaw ignores a `session.mainKey` in the config. */
const mainChatKey = (agentId: string) => `agent:${agentId}:main`;

/** What a chat's row sets for itself. A model the gateway fell back to (`auto`) is not the operator's choice. */
export function chatChoice(row: Dict): ModelChoice {
  const model = text(row.model);
  const provider = text(row.modelProvider);
  const ref = model && provider && !model.startsWith(`${provider}/`) ? `${provider}/${model}` : model;
  return { model: row.modelOverrideSource === 'user' ? ref : null, effort: text(row.thinkingLevel) };
}

function runsAgent(job: Dict): boolean {
  return dict(job.payload).kind === 'agentTurn';
}

function cronAgentId(job: Dict): string {
  return text(job.effectiveAgentId) ?? text(job.agentId) ?? IMPLICIT_AGENT;
}

export function cronChoice(job: Dict, catalogs: Catalogs): ModelChoice {
  const payload = dict(job.payload);
  const ref = text(payload.model);
  return { model: ref && plainModel(ref, catalogs, cronAgentId(job)), effort: text(payload.thinking) };
}

function cronView(job: Dict, catalogs: Catalogs): CronModelSettings {
  const state = dict(job.state);
  const schedule = isRecord(job.schedule) && typeof job.schedule.kind === 'string'
    ? Object.fromEntries(Object.entries(job.schedule).filter(([key]) => ['kind', 'everyMs', 'expr', 'tz', 'at'].includes(key)))
    : null;
  return {
    ...cronChoice(job, catalogs),
    id: String(job.id),
    name: text(job.displayName) ?? text(job.name) ?? String(job.id),
    agentId: cronAgentId(job),
    enabled: job.enabled !== false,
    running: typeof state.runningAtMs === 'number' && state.runningAtMs > 0,
    lastStatus: text(state.lastRunStatus) ?? text(state.lastStatus),
    schedule: schedule as CronSchedule | null,
    nextRunAtMs: typeof state.nextRunAtMs === 'number' ? state.nextRunAtMs : null,
  };
}

// ── The view ─────────────────────────────────────────────────────────

export function buildView(input: {
  config: GatewayConfig;
  catalogs: Catalogs;
  settled: boolean;
  /** Each agent's main chat row, by agent id. */
  chats: ReadonlyMap<string, Dict>;
  /** Null when this gateway has no crons. */
  jobs: readonly Dict[] | null;
}): ModelSettingsView {
  const { source, partial } = input.config;
  const { catalogs } = input;
  const entries = agentEntries(source);
  return {
    everyone: {
      main: configChoice(source, { kind: 'main', agentId: null }, catalogs),
      sub: configChoice(source, { kind: 'sub', agentId: null }, catalogs),
    },
    agents: agentIdsOf(source).map((id) => {
      const entry = dict(entries[id]);
      const row = input.chats.get(id);
      return {
        id,
        name: text(dict(entry.identity).name) ?? text(entry.name),
        main: configChoice(source, { kind: 'main', agentId: id }, catalogs),
        sub: configChoice(source, { kind: 'sub', agentId: id }, catalogs),
        chat: row ? { ...chatChoice(row), key: mainChatKey(id) } : null,
        modelEfforts: modelEfforts(entry.models),
      };
    }),
    crons: input.jobs && input.jobs.filter(runsAgent).map((job) => cronView(job, catalogs)),
    otherCrons: (input.jobs ?? []).filter((job) => job.enabled !== false && !runsAgent(job)).length,
    models: mergeCatalogs(catalogs),
    modelEfforts: modelEfforts(agentDefaults(source).models),
    settled: input.settled,
    partial,
  };
}

// ── Changing the config ──────────────────────────────────────────────

type ConfigTarget = Extract<SettingTarget, { kind: 'main' | 'sub' }>;
type ConfigChange = SettingChange & { target: ConfigTarget };

const sameChoice = (a: ModelChoice, b: ModelChoice) => a.model === b.model && a.effort === b.effort;

/** `patch` applied the way `config.patch` does it: objects merge, null removes. */
export function mergePatch(base: unknown, patch: unknown): unknown {
  if (!isRecord(patch)) return patch;
  const next: Dict = { ...dict(base) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete next[key];
    else next[key] = mergePatch(next[key], value);
  }
  return next;
}

/** The model a place runs on once `source` is in force, as far as the config alone decides it. */
function configModel(source: Dict, { kind, agentId }: ConfigTarget, catalogs: Catalogs): string | null {
  const own = (target: ConfigTarget) => configChoice(source, target, catalogs).model;
  const main = (agentId !== null && own({ kind: 'main', agentId })) || own({ kind: 'main', agentId: null });
  if (kind === 'main') return main;
  // Subagents with no model anywhere take the chat's, for which the agent's default stands in.
  return (agentId !== null && own({ kind: 'sub', agentId })) || own({ kind: 'sub', agentId: null }) || main;
}

const nameOf = (row: SettingsModel) => row.name ?? row.label;

/** Refuse an effort the model does not offer. */
function checkEffort(effort: string, model: string | null, models: readonly SettingsModel[]): void {
  const row = models.find((candidate) => candidate.id === model);
  if (!row) throw new Refusal('Its model is not in the catalog, so its effort cannot be set. Pick a model first.');
  if (row.levels.includes(effort)) return;
  throw new Refusal(row.levels.length > 0
    ? `${nameOf(row)} has no ${effort}. It has ${row.levels.join(', ')}.`
    : `${nameOf(row)} has no effort to set.`);
}

function checkModel(model: string, models: readonly SettingsModel[]): void {
  if (splitPin(model).pin) throw new Refusal('Pick a model without an account; the account it is pinned to is kept.');
  if (!models.some((row) => row.id === model)) throw new Refusal(`${model} is not a model this agent can use.`);
}

/** The config keys one change writes. */
function configPaths({ target, from, to }: ConfigChange): string[] {
  const at = `agents.${target.agentId === null ? 'defaults' : `entries.${target.agentId}`}${target.kind === 'sub' ? '.subagents' : ''}`;
  return [
    ...(to.model !== from.model ? [`${at}.model`] : []),
    ...(to.effort !== from.effort ? [`${at}.${effortKey(target.kind)}`] : []),
  ];
}

interface PlanContext {
  catalogs: Catalogs;
  accounts: Accounts | null;
}

/** The ref to store for a new model, back to what the place held before when that is the model it had. */
function nextRef(target: SettingTarget, model: string, agentId: string | null, context: PlanContext, choose: () => { ref: string; note?: string }): { ref: string; note?: string } {
  const before = replacedRefs.get(placeOf(target));
  return before && plainModel(before, context.catalogs, agentId) === model ? { ref: before } : choose();
}

/** The patch for one place, before its effort is checked. */
function configPatch(source: Dict, change: ConfigChange, context: PlanContext): { patch: Dict; note?: string } {
  const { target, from, to } = change;
  const saved = holderOf(source, target).model;
  const own: Dict = {};
  let note: string | undefined;
  if (to.model !== from.model) {
    if (to.model === null) {
      // Fallbacks beside the primary stay; without them the whole key goes.
      const keepsMore = isRecord(saved) && Object.keys(saved).some((key) => key !== 'primary');
      own.model = keepsMore ? { primary: null } : null;
    } else {
      const { model } = to;
      const next = nextRef(target, model, target.agentId, context, () => withAccount({
        current: primaryOf(saved), ranOn: configModel(source, target, context.catalogs), model, accounts: context.accounts,
      }));
      own.model = isRecord(saved) ? { primary: next.ref } : next.ref;
      note = next.note;
    }
  }
  if (to.effort !== from.effort) own[effortKey(target.kind)] = to.effort;
  const nested = target.kind === 'sub' ? { subagents: own } : own;
  return {
    patch: { agents: target.agentId === null ? { defaults: nested } : { entries: { [target.agentId]: nested } } },
    note,
  };
}

export interface ConfigPlan {
  /** What to send, or null when no change is left to make. */
  patch: Dict | null;
  results: Map<ConfigChange, ChangeResult>;
}

/** Where a place stands in OpenClaw's order: what it runs on can only come from places with a lower rank. */
const rankOf = ({ target: { kind, agentId } }: ConfigChange) => (kind === 'sub' ? 2 : 0) + (agentId === null ? 0 : 1);

/**
 * One patch for every config change that can be made, and an answer for each. Models go first,
 * then efforts are checked against the models that will be in force, so a new default and an
 * effort that only fits it can be saved together.
 */
export function planConfigChanges(
  source: Dict,
  changes: readonly ConfigChange[],
  context: PlanContext & { needsRestart?: (path: string) => boolean },
): ConfigPlan {
  const { catalogs, needsRestart } = context;
  const results = new Map<ConfigChange, ChangeResult>();
  const everyModel = mergeCatalogs(catalogs);
  const modelsFor = (agentId: string | null) => (agentId === null ? everyModel : catalogs.get(agentId) ?? []);
  /** Run a check and answer the change when it is refused. */
  const passes = (change: ConfigChange, check: () => void): boolean => {
    try {
      check();
      return true;
    } catch (err) {
      results.set(change, changeFailure(err));
      return false;
    }
  };
  let open = changes.filter((change) => passes(change, () => {
    const { target, from, to } = change;
    if (target.agentId !== null && !agentIdsOf(source).includes(target.agentId)) throw new Refusal('This agent is gone.', 'changed');
    if (!sameChoice(configChoice(source, target, catalogs), from)) throw new Refusal(CHANGED, 'changed');
    if (to.model !== null && to.model !== from.model) checkModel(to.model, modelsFor(target.agentId));
    if (to.model === null && target.kind === 'main' && target.agentId === null && from.model !== null) {
      throw new Refusal('Everyone needs a default model.');
    }
    if (needsRestart && configPaths(change).some(needsRestart)) {
      throw new Refusal('This gateway would have to restart for this change, so it is not made here.');
    }
  }));

  // A refused change comes out of the patch, which can change what another effort is checked against. So
  // the refused ones that decide most go first, and what they decided is looked at again without them.
  for (;;) {
    let next: unknown = source;
    let patch: unknown = {};
    const planned = open.filter((change) => passes(change, () => {
      const step = configPatch(source, change, context);
      patch = mergeNulls(patch, step.patch);
      next = mergePatch(next, step.patch);
      results.set(change, step.note ? { ok: true, note: step.note } : { ok: true });
    }));
    const refused = planned.filter((change) => !passes(change, () => {
      const { target, from, to } = change;
      if (to.effort !== null && !sameChoice(from, to)) checkEffort(to.effort, configModel(dict(next), target, catalogs), modelsFor(target.agentId));
    }));
    const first = Math.min(...refused.map(rankOf));
    const kept = planned.filter((change) => !refused.includes(change) || rankOf(change) > first);
    if (kept.length === open.length) return { patch: open.length > 0 ? dict(patch) : null, results };
    open = kept;
  }
}

/** Two merge patches as one: unlike `mergePatch`, a null stays, because it still has to remove something. */
function mergeNulls(base: unknown, patch: unknown): unknown {
  if (!isRecord(patch)) return patch;
  const next: Dict = { ...dict(base) };
  for (const [key, value] of Object.entries(patch)) next[key] = mergeNulls(next[key], value);
  return next;
}

// ── Changing crons and chats ─────────────────────────────────────────

/** The model and effort part of a cron's payload to send for one change. */
export function planCronChange(
  job: Dict | null,
  change: SettingChange,
  context: PlanContext & { source: Dict; jobs: readonly Dict[] },
): { payload: Dict; note?: string } {
  if (!job) throw new Refusal('This cron is gone.', 'changed');
  if (!runsAgent(job)) throw new Refusal('This cron runs no agent any more, so it has no model.', 'changed');
  const { target, from, to } = change;
  const { source, catalogs } = context;
  if (!sameChoice(cronChoice(job, catalogs), from)) throw new Refusal(CHANGED, 'changed');
  const agentId = cronAgentId(job);
  const models = catalogs.get(agentId) ?? [];
  // A cron with no model of its own runs on its agent's subagent model (OpenClaw's own order).
  const followed = configModel(source, { kind: 'sub', agentId }, catalogs);
  const payload: Dict = { kind: 'agentTurn' };
  let note: string | undefined;
  if (to.model !== from.model) {
    if (to.model === null) {
      payload.model = null;
    } else {
      const { model } = to;
      checkModel(model, models);
      // Another provider needs another account: the one this agent's other crons use for it.
      const others = context.jobs
        .filter((other) => other.id !== job.id && other.enabled !== false && cronAgentId(other) === agentId)
        .map((other) => splitPin(text(dict(other.payload).model) ?? '').pin)
        .filter((pin): pin is string => pin !== null);
      const next = nextRef(target, model, agentId, context, () => withAccount({
        current: text(dict(job.payload).model), ranOn: from.model ?? followed, model, accounts: context.accounts, others,
      }));
      payload.model = next.ref;
      note = next.note;
    }
  }
  if (to.effort !== from.effort) payload.thinking = to.effort;
  if (to.effort !== null && !sameChoice(from, to)) checkEffort(to.effort, to.model ?? followed, models);
  return { payload, note };
}

/** The `sessions.patch` parameters for one change to a main chat. */
export function planChatChange(
  row: Dict | null,
  change: SettingChange & { target: { kind: 'chat'; agentId: string } },
  context: { source: Dict; catalogs: Catalogs },
): Dict {
  if (!row) throw new Refusal('This chat is gone.', 'changed');
  const { target: { agentId }, from, to } = change;
  const { source, catalogs } = context;
  const models = catalogs.get(agentId) ?? [];
  if (!sameChoice(chatChoice(row), from)) throw new Refusal(CHANGED, 'changed');
  const params: Dict = { key: mainChatKey(agentId) };
  if (to.model !== from.model) {
    if (to.model !== null) checkModel(to.model, models);
    params.model = to.model;
  }
  if (to.effort !== from.effort) params.thinkingLevel = to.effort;
  if (to.effort !== null && !sameChoice(from, to)) {
    checkEffort(to.effort, to.model ?? configModel(source, { kind: 'main', agentId }, catalogs), models);
  }
  return params;
}

// ── The gateway ──────────────────────────────────────────────────────

const CATALOG_TIMEOUT_MS = 15_000;
const WRITE_TIMEOUT_MS = 30_000;
/** A catalog this old is read again, behind the answer that still uses it. */
const CATALOG_TTL_MS = 5 * 60_000;
const CRON_PAGE = 200;
const CRON_MAX_PAGES = 50;
const APPLY_WAIT_MS = 5_000;
const APPLY_POLL_MS = 250;

interface CachedCatalog {
  rows: SettingsModel[];
  /** The gateway connection it came over: another one can be another gateway, or an updated one. */
  generation: number;
  /** The config it was read under, which decides which models an agent may use. */
  configHash: string | null;
  at: number;
  /** The gateway said it was still finding models. */
  pending: boolean;
}

const catalogCache = new Map<string, CachedCatalog>();
const catalogReads = new Map<string, Promise<CachedCatalog>>();
/** Whether a config path needs a restart, by path with the agent id taken out. */
const restartPaths = new Map<string, boolean>();
const writing = createMutex();

/** Forget what was read before, for tests. */
export function resetModelSettings(): void {
  catalogCache.clear();
  catalogReads.clear();
  restartPaths.clear();
  replacedRefs.clear();
}

function fetchCatalog(agentId: string, { source, hash }: GatewayConfig): Promise<CachedCatalog> {
  const running = catalogReads.get(agentId);
  if (running) return running;
  const read = (async () => {
    const reply = await gatewayRpcCall('models.list', { includeDetails: true, agentId }, CATALOG_TIMEOUT_MS);
    const pending = dict(reply).pendingProviders;
    const catalog: CachedCatalog = {
      rows: withOwnDefaults(readCatalog(reply), source, agentId),
      generation: gatewayConnection().generation,
      configHash: hash,
      at: Date.now(),
      pending: Array.isArray(pending) && pending.length > 0,
    };
    catalogCache.set(agentId, catalog);
    return catalog;
  })().finally(() => { catalogReads.delete(agentId); });
  catalogReads.set(agentId, read);
  return read;
}

/**
 * Each agent's catalog. One already read over this connection is used at once; when the config
 * changed since or it is old, a newer one is read behind it and `settled` is false.
 */
async function catalogsFor(ids: readonly string[], config: GatewayConfig): Promise<{ catalogs: Map<string, SettingsModel[]>; settled: boolean }> {
  const { generation } = gatewayConnection();
  let settled = true;
  const rows = await Promise.all(ids.map(async (id) => {
    const known = catalogCache.get(id);
    if (!known || known.generation !== generation) {
      const fresh = await fetchCatalog(id, config);
      if (fresh.pending) settled = false;
      return fresh.rows;
    }
    if (known.pending || known.configHash !== config.hash || Date.now() - known.at > CATALOG_TTL_MS) {
      settled = false;
      fetchCatalog(id, config).catch((err: unknown) => {
        console.warn('[model-settings] models.list failed:', messageOf(err));
      });
    }
    return known.rows;
  }));
  return { catalogs: new Map(ids.map((id, index) => [id, rows[index]])), settled };
}

const readGatewayConfig = async () => readConfig(await gatewayRpcCall('config.get', {}));

async function readChat(agentId: string): Promise<Dict | null> {
  const reply = await gatewayRpcCall('sessions.describe', { key: mainChatKey(agentId) });
  const { session } = dict(reply);
  return isRecord(session) ? session : null;
}

async function readJobs(): Promise<Dict[]> {
  const jobs = new Map<unknown, Dict>();
  let offset = 0;
  for (let page = 0; page < CRON_MAX_PAGES; page += 1) {
    const reply = dict(await gatewayRpcCall('cron.list', { includeDisabled: true, limit: CRON_PAGE, offset }));
    for (const job of Array.isArray(reply.jobs) ? reply.jobs : []) if (isRecord(job)) jobs.set(job.id, job);
    if (reply.hasMore !== true || typeof reply.nextOffset !== 'number') break;
    offset = reply.nextOffset;
  }
  return [...jobs.values()];
}

async function readJob(id: string): Promise<Dict | null> {
  try {
    const reply = dict(await gatewayRpcCall('cron.get', { id }));
    return isRecord(reply.job) ? reply.job : 'id' in reply ? reply : null;
  } catch (err) {
    const reason = messageOf(err);
    // A gateway from before cron.get still lists its crons.
    if (unsupportedRequirement(err) || /^unknown method/i.test(reason)) return (await readJobs()).find((job) => job.id === id) ?? null;
    if (/not found/i.test(reason)) return null;
    throw err;
  }
}

/** An OpenClaw whose agents this page cannot set one at a time. */
export class AgentListError extends Error {
  constructor() {
    super('This OpenClaw keeps its agents in an older form. Update OpenClaw to set their models here.');
    this.name = 'AgentListError';
  }
}

export async function readModelSettings(options: { crons: boolean }): Promise<ModelSettingsView> {
  const [config, jobs] = await Promise.all([readGatewayConfig(), options.crons ? readJobs() : null]);
  if (hasAgentList(config.source)) throw new AgentListError();
  const ids = agentIdsOf(config.source);
  const [{ catalogs, settled }, rows] = await Promise.all([
    catalogsFor(ids, config),
    Promise.all(ids.map(readChat)),
  ]);
  const chats = new Map(ids.flatMap((id, index) => (rows[index] ? [[id, rows[index]] as const] : [])));
  return buildView({ config, catalogs, settled, chats, jobs });
}

/** Look up which of these paths the gateway can only apply by restarting. */
async function learnRestartPaths(paths: Iterable<string>): Promise<(path: string) => boolean> {
  const general = (path: string) => path.replace(/^(agents\.entries\.)[^.]+/, '$1*');
  const unknown = new Map([...paths].map((path) => [general(path), path] as const).filter(([key]) => !restartPaths.has(key)));
  await Promise.all([...unknown].map(async ([key, path]) => {
    try {
      const { reloadKind } = dict(await gatewayRpcCall('config.schema.lookup', { path }));
      restartPaths.set(key, reloadKind === 'restart');
    } catch {
      // A gateway that cannot say is asked again next time; agent settings apply live by its docs.
    }
  }));
  return (path) => restartPaths.get(general(path)) === true;
}

/** The accounts and what they serve, read only when a model is about to change; null when the gateway cannot say. */
async function readAccounts(needed: boolean): Promise<Accounts | null> {
  if (!needed) return null;
  try {
    return accountIndex(await gatewayRpcCall('models.authStatus', {}));
  } catch {
    return null;
  }
}

/** Read the config until the gateway has applied it, or until it has had long enough. */
async function readAppliedConfig(): Promise<GatewayConfig> {
  const deadline = Date.now() + APPLY_WAIT_MS;
  let config = await readGatewayConfig();
  while (!config.applied && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, APPLY_POLL_MS));
    config = await readGatewayConfig();
  }
  return config;
}

const NOT_APPLIED = 'Saved, but the gateway has not applied it yet.';

/** Keep what a save replaced, for the way back. */
function remember(target: SettingTarget, ref: string | null): void {
  if (ref) replacedRefs.set(placeOf(target), ref);
}

/** Plan and make the config changes. */
async function saveConfigChanges(changes: readonly ConfigChange[]): Promise<Map<ConfigChange, ChangeResult>> {
  for (let attempt = 0; ; attempt += 1) {
    const config = await readGatewayConfig();
    if (hasAgentList(config.source)) throw new AgentListError();
    const { catalogs } = await freshCatalogs(agentIdsOf(config.source), config, changes.flatMap(({ target, from, to }) => (
      to.model !== null && to.model !== from.model ? [{ agentId: target.agentId, model: to.model }] : []
    )));
    const [accounts, needsRestart] = await Promise.all([
      readAccounts(changes.some(({ from, to }) => to.model !== null && to.model !== from.model)),
      learnRestartPaths(changes.flatMap(configPaths)),
    ]);
    const { patch, results } = planConfigChanges(config.source, changes, { catalogs, accounts, needsRestart });
    if (!patch) return results;
    let failure: unknown = null;
    try {
      await gatewayRpcCall('config.patch', {
        raw: JSON.stringify(patch),
        ...(config.hash ? { baseHash: config.hash } : {}),
        note: 'Nerve: model settings',
      }, WRITE_TIMEOUT_MS);
    } catch (err) {
      failure = err;
    }
    const after = await readAppliedConfig();
    // What the config holds now decides, not the answer: a write can land although its answer was lost.
    const landed = (change: ConfigChange) => sameChoice(configChoice(after.source, change.target, catalogs), change.to);
    const allLanded = [...results].every(([change, result]) => !result.ok || landed(change));
    // These changes do not decide which models an agent may use, so what is known of them stays current.
    // Once a default effort is gone, the gateway can say what the models' own are, so then it is asked again.
    const uncovers = changes.some(({ target, from, to }) => target.kind === 'main' && from.effort !== null && to.effort === null);
    if (allLanded && !failure && !uncovers) for (const catalog of catalogCache.values()) if (catalog.configHash === config.hash) catalog.configHash = after.hash;
    // Somebody else changed the config between the read and the write: plan once more on what it is now.
    if (failure && !allLanded && attempt === 0 && after.hash !== config.hash) continue;
    for (const [change, result] of results) {
      if (!result.ok) continue;
      if (!landed(change)) {
        results.set(change, changeFailure(failure ?? new Error('The gateway took the change but does not show it. Check it before trying again.')));
      } else {
        if (change.to.model !== change.from.model) remember(change.target, primaryOf(holderOf(config.source, change.target).model));
        if (!after.applied) results.set(change, { ok: true, note: NOT_APPLIED });
      }
    }
    return results;
  }
}

/** Catalogs to check a write against: a model the known one lacks may be new, so that agent's is read again. */
async function freshCatalogs(
  ids: readonly string[],
  config: GatewayConfig,
  wanted: ReadonlyArray<{ agentId: string | null; model: string }>,
): Promise<{ catalogs: Map<string, SettingsModel[]> }> {
  const { catalogs } = await catalogsFor(ids, config);
  const lacks = (id: string, model: string) => !catalogs.get(id)?.some((row) => row.id === model);
  const stale = ids.filter((id) => wanted.some(({ agentId, model }) => (
    agentId === id ? lacks(id, model) : agentId === null && ids.every((any) => lacks(any, model))
  )));
  await Promise.all(stale.map(async (id) => { catalogs.set(id, (await fetchCatalog(id, config)).rows); }));
  return { catalogs };
}

/** Run a write and settle it by what the gateway shows afterwards, so a lost answer is not called a failure. */
async function confirmed(write: () => Promise<unknown>, landed: () => Promise<boolean>): Promise<void> {
  try {
    await write();
  } catch (err) {
    if (!(await landed().catch(() => false))) throw err;
    return;
  }
  if (!(await landed())) throw new Error('The gateway took the change but does not show it. Check it before trying again.');
}

type CronChange = SettingChange & { target: { kind: 'cron'; id: string } };
type ChatChange = SettingChange & { target: { kind: 'chat'; agentId: string } };

/** The model a change switches to, for the agent whose catalog has to know it. */
function wantedModel(agentId: string, { from, to }: SettingChange): { agentId: string; model: string }[] {
  return to.model !== null && to.model !== from.model ? [{ agentId, model: to.model }] : [];
}

async function saveCronChange(change: CronChange, config: GatewayConfig): Promise<ChangeResult> {
  const { target: { id }, from, to } = change;
  const known = await readJob(id);
  const agentId = known ? cronAgentId(known) : IMPLICIT_AGENT;
  const wanted = wantedModel(agentId, change);
  const [{ catalogs }, accounts, jobs] = await Promise.all([
    freshCatalogs([agentId], config, wanted),
    readAccounts(wanted.length > 0),
    wanted.length > 0 ? readJobs() : [],
  ]);
  for (let attempt = 0; ; attempt += 1) {
    // Read last, and held to by its revision, so nothing set meanwhile is overwritten.
    const job = await readJob(id);
    const { payload, note } = planCronChange(job, change, { source: config.source, catalogs, accounts, jobs });
    const revision = text(job?.configRevision);
    try {
      await confirmed(
        () => gatewayRpcCall('cron.update', { id, patch: { payload }, ...(revision ? { expectedConfigRevision: revision } : {}) }, WRITE_TIMEOUT_MS),
        async () => {
          const after = await readJob(id);
          return after !== null && sameChoice(cronChoice(after, catalogs), to);
        },
      );
    } catch (err) {
      // Something about the cron changed in between. Looking again tells whether it was this place.
      if (attempt === 0 && /no longer matches/i.test(messageOf(err))) continue;
      throw err;
    }
    if (to.model !== from.model) remember(change.target, text(dict(job?.payload).model));
    return note ? { ok: true, note } : { ok: true };
  }
}

async function saveChatChange(change: ChatChange, config: GatewayConfig): Promise<ChangeResult> {
  const { target: { agentId }, to } = change;
  if (!agentIdsOf(config.source).includes(agentId)) throw new Refusal('This agent is gone.', 'changed');
  const { catalogs } = await freshCatalogs([agentId], config, wantedModel(agentId, change));
  const agentModel = configModel(config.source, { kind: 'main', agentId }, catalogs);
  // Read last, so nothing set meanwhile is overwritten.
  const params = planChatChange(await readChat(agentId), change, { source: config.source, catalogs });
  let now: ModelChoice = to;
  await confirmed(
    () => gatewayRpcCall('sessions.patch', params, WRITE_TIMEOUT_MS),
    async () => {
      const after = await readChat(agentId);
      if (!after) return false;
      now = chatChoice(after);
      // The gateway stores a pick of the agent's own default as following it.
      return now.effort === to.effort && (now.model === to.model || (now.model === null && to.model === agentModel));
    },
  );
  return sameChoice(now, to) ? { ok: true } : { ok: true, now };
}

const isConfigChange = (change: SettingChange): change is ConfigChange => change.target.kind === 'main' || change.target.kind === 'sub';

const isCronChange = (change: SettingChange): change is CronChange => change.target.kind === 'cron';
const isChatChange = (change: SettingChange): change is ChatChange => change.target.kind === 'chat';

/**
 * Make every change that can be made and answer each in the order given. All config changes go out
 * together, and the gateway takes seconds over them, so crons go out beside them. Only a cron whose
 * effort has to fit a model it follows waits, because a default saved with it can change that model
 * or can be refused. Main chats wait too: the gateway compares one with the default it has right then.
 */
export async function saveModelSettings(changes: readonly SettingChange[]): Promise<ChangeResult[]> {
  return writing(async () => {
    const results = new Map<SettingChange, ChangeResult>();
    const inConfig = changes.filter(isConfigChange);
    const crons = changes.filter(isCronChange);
    const waits = ({ to }: CronChange) => inConfig.length > 0 && to.model === null && to.effort !== null;

    /** Make these changes beside each other, against the config as it is now. */
    const each = async <T extends SettingChange>(some: readonly T[], save: (change: T, config: GatewayConfig) => Promise<ChangeResult>) => {
      if (some.length === 0) return;
      const config = readGatewayConfig();
      await Promise.all(some.map(async (change) => {
        try {
          results.set(change, await save(change, await config));
        } catch (err) {
          results.set(change, changeFailure(err));
        }
      }));
    };
    const configFirst = async () => {
      try {
        if (inConfig.length > 0) for (const [change, result] of await saveConfigChanges(inConfig)) results.set(change, result);
      } catch (err) {
        for (const change of inConfig) results.set(change, changeFailure(err));
      }
      await Promise.all([each(crons.filter(waits), saveCronChange), each(changes.filter(isChatChange), saveChatChange)]);
    };

    await Promise.all([each(crons.filter((change) => !waits(change)), saveCronChange), configFirst()]);
    return changes.map((change) => results.get(change) ?? { ok: false, code: 'failed', error: 'Not saved.' });
  });
}
