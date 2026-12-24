import { describe, expect, it } from 'vitest';
import { modelDisplay, modelOptionLabels, modelRefDisplay, type ModelLabelSource, shortModelName } from './modelLabels';

const claudeCode = { id: 'claude-cli', label: 'Claude Code' };
const codex = { id: 'codex', label: 'Codex' };
const openclaw = { id: 'openclaw', label: 'OpenCode Go' };
const antigravity = { id: 'acp-antigravity', label: 'Antigravity' };

/** Rows as `/api/gateway/models` returns them on the VPS: the names that exist on two harnesses, and Antigravity. */
const CATALOG: ModelLabelSource[] = [
  { id: 'anthropic/claude-opus-5-5', label: 'opus', alias: 'opus', name: 'Claude Opus 5.5', provider: 'anthropic', runtime: claudeCode },
  { id: 'anthropic/claude-haiku-5-5', label: 'haiku', alias: 'haiku', name: 'Claude Haiku 5.5', provider: 'anthropic', runtime: claudeCode },
  { id: 'opencode-go/claude-haiku-5-5', label: 'Claude Haiku 5.5', provider: 'opencode-go', providerName: 'OpenCode Go', runtime: openclaw },
  { id: 'openai/gpt-6-luna', label: 'GPT-6 Luna', provider: 'openai', runtime: codex },
  { id: 'opencode-go/gpt-6-luna', label: 'go-gpt-6-luna', alias: 'go-gpt-6-luna', name: 'GPT-6 Luna', provider: 'opencode-go', runtime: openclaw },
  { id: 'openai/gpt-5.6-luna', label: 'GPT-5.6 Luna', provider: 'openai', runtime: codex },
  { id: 'opencode-go/gpt-5.6-luna', label: 'go-gpt-5.6-luna', alias: 'go-gpt-5.6-luna', name: 'GPT-5.6 Luna', provider: 'opencode-go', runtime: openclaw },
  { id: 'acp-antigravity/gemini-4-neon', label: 'Gemini 4 Neon', provider: 'acp-antigravity', runtime: antigravity },
  { id: 'acp-antigravity/gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', provider: 'acp-antigravity', runtime: antigravity },
  { id: 'acp-antigravity/gemini-4-carbon', label: 'Gemini 4 Carbon', provider: 'acp-antigravity', runtime: antigravity },
  { id: 'opencode-go/gemini-4-argon', label: 'Gemini 4 Argon', provider: 'opencode-go', runtime: openclaw },
];

describe('modelDisplay', () => {
  it('reads <Harness> - <Model name>', () => {
    expect(modelDisplay(CATALOG[3]).short).toBe('Codex - GPT-6 Luna');
    expect(modelDisplay(CATALOG[7]).short).toBe('Antigravity - Gemini 4 Neon');
    expect(modelDisplay(CATALOG[2]).short).toBe('OpenCode Go - Claude Haiku 5.5');
  });

  it('puts the alias after the name as a hint instead of replacing the name', () => {
    expect(modelDisplay(CATALOG[0])).toMatchObject({
      harness: 'Claude Code',
      name: 'Claude Opus 5.5',
      alias: 'opus',
      short: 'Claude Code - Claude Opus 5.5',
      full: 'Claude Code - Claude Opus 5.5 (opus)',
    });
  });

  it('leaves the alias out when it only repeats the name', () => {
    const row: ModelLabelSource = { id: 'a/hy3', label: 'Hy3', alias: 'hy3', name: 'Hy3', provider: 'a', runtime: openclaw };
    expect(modelDisplay(row).full).toBe('OpenCode Go - Hy3');
    // A config-only row has no name: its label is the alias, so there is no hint either.
    expect(modelDisplay({ id: 'zai/glm-4.7', label: 'glm', alias: 'glm', provider: 'zai' }).full).toBe('Zai - glm');
  });

  it('falls back to the gateway\'s provider name, then to the provider id, when there is no runtime', () => {
    expect(modelDisplay({ id: 'opencode-go/x', label: 'X', provider: 'opencode-go', providerName: 'OpenCode Go' }).short)
      .toBe('OpenCode Go - X');
    expect(modelDisplay({ id: 'ollama/qwen', label: 'qwen-local', provider: 'ollama' }).short).toBe('Ollama - qwen-local');
    expect(modelDisplay({ id: 'opencode-go/x', label: 'X', provider: 'opencode-go' }).short).toBe('Opencode Go - X');
  });

  it('does not throw on a runtime without a label', () => {
    const row = { id: 'a/b', label: 'B', provider: 'a', runtime: { id: 'x' } } as unknown as ModelLabelSource;
    expect(modelDisplay(row).short).toBe('A - B');
  });

  it('shows the bare name when nothing says what runs the model', () => {
    expect(modelDisplay({ id: 'solo', label: 'solo', provider: 'unknown' })).toMatchObject({ harness: null, short: 'solo', full: 'solo' });
    expect(modelDisplay({ id: 'solo', label: 'solo' }).short).toBe('solo');
  });
});

describe('modelRefDisplay', () => {
  it('names a model that is not in the catalog from its ref', () => {
    expect(modelRefDisplay('anthropic/claude-haiku-5-5').full).toBe('Anthropic - claude-haiku-5-5');
    expect(modelRefDisplay('openrouter/xiaomi/mimo-v2-pro').full).toBe('Openrouter - xiaomi/mimo-v2-pro');
    expect(modelRefDisplay('haiku').full).toBe('haiku');
  });
});

describe('modelOptionLabels', () => {
  it('gives no two models of the real catalog the same text', () => {
    const labels = [...modelOptionLabels(CATALOG).values()];
    expect(new Set(labels).size).toBe(CATALOG.length);
  });

  it('tells the names that exist on two harnesses apart', () => {
    const labels = modelOptionLabels(CATALOG);
    expect(labels.get('anthropic/claude-haiku-5-5')).toBe('Claude Code - Claude Haiku 5.5 (haiku)');
    expect(labels.get('opencode-go/claude-haiku-5-5')).toBe('OpenCode Go - Claude Haiku 5.5');
    expect(labels.get('openai/gpt-6-luna')).toBe('Codex - GPT-6 Luna');
    expect(labels.get('opencode-go/gpt-6-luna')).toBe('OpenCode Go - GPT-6 Luna (go-gpt-6-luna)');
    expect(labels.get('openai/gpt-5.6-luna')).toBe('Codex - GPT-5.6 Luna');
    expect(labels.get('opencode-go/gpt-5.6-luna')).toBe('OpenCode Go - GPT-5.6 Luna (go-gpt-5.6-luna)');
  });

  it('lists Antigravity models under their own harness, beside the same family on OpenCode Go', () => {
    const labels = modelOptionLabels(CATALOG);
    expect(labels.get('acp-antigravity/gemini-4-neon')).toBe('Antigravity - Gemini 4 Neon');
    expect(labels.get('acp-antigravity/gemini-4-hydrogen')).toBe('Antigravity - Gemini 4 Hydrogen');
    expect(labels.get('acp-antigravity/gemini-4-carbon')).toBe('Antigravity - Gemini 4 Carbon');
    expect(labels.get('opencode-go/gemini-4-argon')).toBe('OpenCode Go - Gemini 4 Argon');
  });

  it('gives a model that would read like an option the picker adds its id, and keeps that option\'s text', () => {
    const rows: ModelLabelSource[] = [
      { id: 'opencode-go/glm-5', label: 'GLM 5', provider: 'opencode-go', runtime: openclaw },
      { id: 'opencode-go/glm-5-eu', label: 'primary', alias: 'primary', name: 'GLM 5', provider: 'opencode-go', runtime: openclaw },
    ];
    const reserved = ['OpenCode Go - GLM 5 (primary)'];

    const labels = modelOptionLabels(rows, reserved);
    expect(labels.get('opencode-go/glm-5')).toBe('OpenCode Go - GLM 5');
    expect(labels.get('opencode-go/glm-5-eu')).toBe('OpenCode Go - GLM 5 (primary) [opencode-go/glm-5-eu]');
    // Without the option beside them the same rows read apart.
    expect(modelOptionLabels(rows).get('opencode-go/glm-5-eu')).toBe('OpenCode Go - GLM 5 (primary)');
  });

  it('keeps two rows that would still read alike apart by their id', () => {
    const twins: ModelLabelSource[] = [
      { id: 'opencode-go/glm-5', label: 'GLM 5', provider: 'opencode-go', runtime: openclaw },
      { id: 'opencode-go-eu/glm-5', label: 'GLM 5', provider: 'opencode-go-eu', runtime: openclaw },
    ];
    const labels = modelOptionLabels(twins);
    expect(labels.get('opencode-go/glm-5')).toBe('OpenCode Go - GLM 5 [opencode-go/glm-5]');
    expect(labels.get('opencode-go-eu/glm-5')).toBe('OpenCode Go - GLM 5 [opencode-go-eu/glm-5]');
  });
});

describe('shortModelName', () => {
  it.each([
    ['anthropic/claude-sonnet-5-5', 'Sonnet 5.5'],
    ['claude-opus-4-6', 'Opus 4.6'],
    ['anthropic/claude-haiku-4-5-20251001', 'Haiku 4.5'],
    ['openai/gpt-6-luna', 'GPT-6 Luna'],
    ['openai-codex/gpt-5.2-codex', 'GPT-5.2 Codex'],
    ['opencode-go/glm-5.3', 'GLM-5.3'],
    ['opencode-go/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash'],
    ['google/gemini-3-pro', 'Gemini 3 Pro'],
    ['claude', 'Claude'],
  ])('reads %s as %s', (ref, name) => {
    expect(shortModelName(ref)).toBe(name);
  });

  it('takes the name the catalog gives', () => {
    expect(shortModelName('anthropic/claude-sonnet-5-5', { name: 'Claude Sonnet 5.5' })).toBe('Sonnet 5.5');
    expect(shortModelName('local/x', { name: 'House model' })).toBe('House model');
    expect(shortModelName('local/x-1', { name: ' ' })).toBe('X 1');
  });
});
