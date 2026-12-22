/** What `/api/model-settings` answers and takes. The server's side is `server/lib/model-settings.ts`. */

import type { ModelLabelSource } from '@/lib/modelLabels';

/** What one place sets for itself; null follows its default. A model is a `provider/model` ref. */
export interface ModelChoice {
  model: string | null;
  effort: string | null;
}

export interface AgentModelSettings {
  id: string;
  name: string | null;
  main: ModelChoice;
  sub: ModelChoice;
  chat: (ModelChoice & { key: string }) | null;
  /** Efforts this agent's config sets for single models, by ref. */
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
  /** When it runs next; null while it is paused. */
  nextRunAtMs: number | null;
}

/** A model that at least one agent can use. */
export interface SettingsModel extends ModelLabelSource {
  /** The effort levels it offers, lowest first. */
  levels: string[];
  /** The effort it runs at when nothing sets one. */
  thinkingDefault?: string;
  /** The agents that can use it, when not all of them can. */
  agents?: string[];
}

export interface ModelSettingsView {
  everyone: { main: ModelChoice; sub: ModelChoice };
  agents: AgentModelSettings[];
  /** Null when the gateway has no crons. */
  crons: CronModelSettings[] | null;
  /** Active crons that run no agent, so they have no model. */
  otherCrons: number;
  models: SettingsModel[];
  /** Efforts the config sets for single models, for every agent, by ref. */
  modelEfforts: Record<string, string>;
  /** False while a newer catalog is on its way: worth asking again. */
  settled: boolean;
  /** The gateway held values back because Nerve's connection has no admin access. */
  partial: boolean;
}

export type SettingTarget =
  | { kind: 'main' | 'sub'; agentId: string | null }
  | { kind: 'chat'; agentId: string }
  | { kind: 'cron'; id: string };

export type ChangeResult =
  /** `now` is what the place holds when that is not what was asked for word by word. */
  | { ok: true; note?: string; now?: ModelChoice }
  | { ok: false; code: string; error: string };

/** What another part of Nerve asks the view to open on. Each new `nonce` is applied once. */
export type OpenSettingsRequest = { nonce: number } & ({ agentId: string } | { cronId: string });
