/** A small fleet for the Models view's tests. */

import type { ModelSettingsView, SettingsModel } from './types';

export const OPUS = 'anthropic/claude-opus-5-6';
export const SONNET = 'anthropic/claude-sonnet-5-6';
export const HAIKU = 'anthropic/claude-haiku-5-5';
export const FLASH = 'opencode-go/deepseek-v4.1-flash';
export const ZEN_OPUS = 'opencode/claude-opus-5-6';
export const NEON = 'acp-antigravity/gemini-4-neon';

const model = (id: string, name: string, harness: string, levels: string[], extra: Partial<SettingsModel> = {}): SettingsModel => (
  { id, label: name, name, provider: id.split('/')[0], runtime: { id: harness, label: harness }, levels, ...extra }
);

export const MODELS: SettingsModel[] = [
  model(OPUS, 'Claude Opus 5.6', 'Claude Code', ['low', 'medium', 'high', 'xhigh', 'max'], { thinkingDefault: 'medium' }),
  model(SONNET, 'Claude Sonnet 5.6', 'Claude Code', ['off', 'low', 'medium', 'high', 'xhigh'], { thinkingDefault: 'high' }),
  model(HAIKU, 'Claude Haiku 5.5', 'Claude Code', ['off', 'low', 'high'], { thinkingDefault: 'high' }),
  model(FLASH, 'DeepSeek V4.1 Flash', 'OpenCode Go', ['off', 'low', 'high', 'max', 'ultra'], { thinkingDefault: 'high' }),
  model(ZEN_OPUS, 'Claude Opus 5.6', 'OpenCode Zen', ['low', 'high'], { thinkingDefault: 'high' }),
  model(NEON, 'Gemini 4 Neon', 'Antigravity', [], { agents: ['main'] }),
];

export function fleet(change: (view: ModelSettingsView) => void = () => {}): ModelSettingsView {
  const nothing = { model: null, effort: null };
  const view: ModelSettingsView = {
    everyone: { main: { model: OPUS, effort: 'high' }, sub: { model: SONNET, effort: null } },
    agents: [
      { id: 'main', name: 'Kim', main: { model: OPUS, effort: 'xhigh' }, sub: { ...nothing }, chat: { key: 'agent:main:main', model: OPUS, effort: 'max' }, modelEfforts: {} },
      { id: 'gizmo', name: 'Gizmo', main: { model: FLASH, effort: null }, sub: { model: FLASH, effort: 'high' }, chat: { key: 'agent:gizmo:main', ...nothing }, modelEfforts: {} },
      { id: 'raven', name: 'Raven', main: { ...nothing }, sub: { ...nothing }, chat: null, modelEfforts: {} },
    ],
    crons: [
      { id: 'c1', name: 'Pulse', agentId: 'main', model: OPUS, effort: 'high', enabled: true, running: false, lastStatus: 'ok', schedule: { kind: 'every', everyMs: 1_200_000 }, nextRunAtMs: null },
      { id: 'c2', name: 'Plain', agentId: 'gizmo', ...nothing, enabled: true, running: false, lastStatus: 'error', schedule: { kind: 'cron', expr: '30 8 * * *', tz: 'Europe/Istanbul' }, nextRunAtMs: null },
      { id: 'c3', name: 'Collector', agentId: 'main', model: HAIKU, effort: 'low', enabled: false, running: false, lastStatus: null, schedule: null, nextRunAtMs: null },
    ],
    otherCrons: 2,
    models: structuredClone(MODELS),
    modelEfforts: {},
    settled: true,
    partial: false,
  };
  change(view);
  return view;
}
