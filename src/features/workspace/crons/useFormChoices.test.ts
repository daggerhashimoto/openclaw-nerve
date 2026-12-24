import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useFormChoices } from './useFormChoices';

const CLAUDE = { id: 'claude-cli', label: 'Claude Code' };
const GO = { id: 'openclaw', label: 'OpenCode Go' };

async function choices(models: unknown[], saved = { model: '', channel: '' }, channels: string[] = []) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({ ok: true, status: 200, json: async () => (url === '/api/channels' ? { channels } : { models }) })));
  const { result } = renderHook(() => useFormChoices("Atlas's usual model", saved));
  await waitFor(() => expect(result.current.channels).not.toBeNull());
  await waitFor(() => expect(result.current.models.length).toBeGreaterThan(models.length));
  return result.current;
}
const labels = ({ models }: Awaited<ReturnType<typeof choices>>) => models.map(({ label }) => label);

afterEach(() => vi.unstubAllGlobals());

it('reads every model as harness and model, each in its own way', async () => {
  const shown = await choices([
    { id: 'anthropic/claude-haiku-5-5', label: 'haiku', alias: 'haiku', name: 'Claude Haiku 5.5', provider: 'anthropic', runtime: CLAUDE },
    { id: 'opencode-go/claude-haiku-5-5', label: 'Claude Haiku 5.5', provider: 'opencode-go', runtime: GO },
  ]);
  expect(labels(shown)).toEqual(["Atlas's usual model", 'Claude Code - Claude Haiku 5.5 (haiku)', 'OpenCode Go - Claude Haiku 5.5']);
  expect(shown.modelName('anthropic/claude-haiku-5-5')).toBe('Claude Haiku 5.5');
});

it('lists the cron’s own model once, also when the catalog lacks it, and apart from one that reads the same', async () => {
  expect(labels(await choices([{ id: 'ollama/qwen2.5:7b', label: 'qwen-local', alias: 'qwen-local', provider: 'ollama' }], { model: 'ollama/qwen-local', channel: '' })))
    .toEqual(["Atlas's usual model", 'Ollama - qwen-local [ollama/qwen2.5:7b]', 'Ollama - qwen-local [ollama/qwen-local]']);
  const known = await choices([{ id: 'a/b', label: 'B', provider: 'a' }], { model: 'a/b', channel: '' });
  expect(known.models.map(({ value }) => value)).toEqual(['', 'a/b']);
});

it('offers the efforts of the model, else of what the agent runs on, and none to an agent that chooses its own', async () => {
  const { efforts } = await choices([
    { id: 'a/b', label: 'B', provider: 'a', thinkingLevels: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] },
  ]);
  expect(efforts('a/b', undefined)).toEqual([{ value: 'low', label: 'low' }, { value: 'high', label: 'high' }]);
  expect(efforts('', { key: 'x', thinkingLevels: [{ id: 'max' }] })).toEqual([{ value: 'max', label: 'max' }]);
});

it('keeps the channel of a cron that this host does not name', async () => {
  expect((await choices([], { model: '', channel: 'telegram' }, ['slack'])).channels).toEqual(['slack', 'telegram']);
});
