import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CronDialog } from './CronDialog';
import type { CronJob } from '../hooks/useCrons';

let sessions: Array<Record<string, unknown>> = [];
let defaultSessionKey: string | null;

vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({ agentName: 'Nerve', sessions, defaultSessionKey }),
}));

const MODEL_WITH_PROFILE = 'anthropic/claude-sonnet-5-5@anthropic:default';

function makeJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'job-1',
    name: 'nerve-pr-review-fix',
    label: 'nerve-pr-review-fix',
    enabled: true,
    scheduleKind: 'every',
    everyMs: 3600000,
    payloadKind: 'agentTurn',
    message: 'Review the open PRs',
    model: MODEL_WITH_PROFILE,
    sessionTarget: 'isolated',
    sessionKey: 'agent:linus:main',
    agentId: 'linus',
    delivery: { mode: 'none' },
    ...overrides,
  };
}

function renderDialog(props: { mode: 'create' | 'edit'; initialData?: CronJob | null }) {
  const onSubmit = vi.fn<(job: Record<string, unknown>) => Promise<boolean>>(async () => true);
  const onClose = vi.fn();
  render(<CronDialog open onClose={onClose} onSubmit={onSubmit} mode={props.mode} initialData={props.initialData} />);
  return { onSubmit, onClose };
}

async function save(label: RegExp) {
  await userEvent.click(screen.getByRole('button', { name: label }));
}

describe('CronDialog', () => {
  beforeEach(() => {
    sessions = [];
    defaultSessionKey = 'agent:main:main';
    // jsdom does not implement the modal dialog methods.
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
      this.removeAttribute('open');
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/gateway/models') {
        return {
          ok: true,
          json: async () => ({
            models: [{
              id: 'anthropic/claude-sonnet-5-5',
              label: 'Sonnet 5.5',
              provider: 'anthropic',
              runtime: { id: 'claude-cli', label: 'Claude Code' },
            }],
          }),
        };
      }
      if (url === '/api/channels') {
        return { ok: true, json: async () => ({ channels: [] }) };
      }
      return { ok: false, json: async () => null };
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps a Linus job on the Linus agent when it is edited', async () => {
    const { onSubmit } = renderDialog({ mode: 'edit', initialData: makeJob() });

    await save(/save changes/i);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const job = onSubmit.mock.calls[0]![0];
    expect(job.sessionKey).toBe('agent:linus:main');
    expect(job.agentId).toBe('linus');
  });

  it('keeps a Lifestyle job on the Lifestyle agent when it is edited', async () => {
    const { onSubmit } = renderDialog({
      mode: 'edit',
      initialData: makeJob({ sessionKey: 'agent:lifestyle:main', agentId: 'lifestyle' }),
    });

    await save(/save changes/i);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0]).toMatchObject({ sessionKey: 'agent:lifestyle:main', agentId: 'lifestyle' });
  });

  it('leaves a job without an explicit agent alone when it is edited', async () => {
    const { onSubmit } = renderDialog({
      mode: 'edit',
      initialData: makeJob({ sessionKey: undefined, agentId: undefined }),
    });

    await save(/save changes/i);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const job = onSubmit.mock.calls[0]![0];
    expect(job).not.toHaveProperty('sessionKey');
    expect(job).not.toHaveProperty('agentId');
  });

  it('leaves a disabled job disabled when it is edited', async () => {
    const { onSubmit } = renderDialog({ mode: 'edit', initialData: makeJob({ enabled: false }) });

    await save(/save changes/i);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0].enabled).toBe(false);
  });

  it('keeps an enabled job enabled when it is edited', async () => {
    const { onSubmit } = renderDialog({ mode: 'edit', initialData: makeJob({ enabled: true }) });

    await save(/save changes/i);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0].enabled).toBe(true);
  });

  it.each([
    '2030-01-15T09:30:42.123Z',
    '2030-11-03T06:30:00.000Z',
  ])('keeps the exact one-shot instant %s when only the prompt changes', async (at) => {
    const { onSubmit } = renderDialog({
      mode: 'edit',
      initialData: makeJob({ scheduleKind: 'at', at }),
    });

    await userEvent.type(screen.getByLabelText('Prompt'), ' today');
    await save(/save changes/i);

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ schedule: { kind: 'at', at } }));
  });

  it.each([
    ['2030-01-15T09:31', new Date(2030, 0, 15, 9, 31)],
    ['2030-01-15T09:30', new Date(2030, 0, 15, 9, 30, 42, 123)],
  ] as const)('uses the final local minute %s after retyping a one-shot time', async (value, expected) => {
    const at = new Date(2030, 0, 15, 9, 30, 42, 123).toISOString();
    const { onSubmit } = renderDialog({
      mode: 'edit',
      initialData: makeJob({ scheduleKind: 'at', at }),
    });

    const input = screen.getByLabelText('Date & time');
    expect(input).toHaveValue('2030-01-15T09:30');
    await userEvent.clear(input);
    await userEvent.type(input, value);
    await save(/save changes/i);

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      schedule: { kind: 'at', at: expected.toISOString() },
    }));
  });

  it('creates new jobs on the main agent, enabled', async () => {
    const { onSubmit } = renderDialog({ mode: 'create' });

    await userEvent.type(screen.getByLabelText('Prompt'), 'Check my inbox');
    await save(/create cron/i);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const job = onSubmit.mock.calls[0]![0];
    expect(job.sessionKey).toBe('agent:main:main');
    expect(job.enabled).toBe(true);
    expect(job).not.toHaveProperty('agentId');
  });

  it('targets the gateway default for new jobs, not the first listed chat', async () => {
    defaultSessionKey = 'agent:ops:desk';
    sessions = [{ key: 'agent:other:main' }];
    const { onSubmit } = renderDialog({ mode: 'create' });
    await userEvent.type(screen.getByLabelText('Prompt'), 'Check');
    await save(/create cron/i);
    expect(onSubmit.mock.calls[0]![0].sessionKey).toBe('agent:ops:desk');
  });

  it('lets the gateway select its default when no roster is available', async () => {
    defaultSessionKey = null;
    const { onSubmit } = renderDialog({ mode: 'create' });
    await userEvent.type(screen.getByLabelText('Prompt'), 'Check');
    await save(/create cron/i);
    expect(onSubmit.mock.calls[0]![0]).not.toHaveProperty('sessionKey');
    expect(onSubmit.mock.calls[0]![0]).not.toHaveProperty('agentId');
  });

  it('round-trips a model with an auth-profile suffix unchanged', async () => {
    const { onSubmit } = renderDialog({ mode: 'edit', initialData: makeJob() });
    // The model list loads without the suffix; the job's own value must survive it.
    await screen.findByRole('option', { name: 'Claude Code - Sonnet 5.5' });

    await save(/save changes/i);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0].payload).toMatchObject({ kind: 'agentTurn', model: MODEL_WITH_PROFILE });
  });

  it('keeps the account pin when another model from the same provider is picked', async () => {
    const claudeCode = { id: 'claude-cli', label: 'Claude Code' };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/gateway/models') {
        return {
          ok: true,
          json: async () => ({
            models: [
              { id: 'anthropic/claude-sonnet-5-5', label: 'Sonnet 5.5', provider: 'anthropic', runtime: claudeCode },
              { id: 'anthropic/claude-opus-5-5', label: 'Opus 5.5', provider: 'anthropic', runtime: claudeCode },
            ],
          }),
        };
      }
      if (url === '/api/channels') return { ok: true, json: async () => ({ channels: [] }) };
      return { ok: false, json: async () => null };
    }));
    const { onSubmit } = renderDialog({ mode: 'edit', initialData: makeJob() });

    await screen.findByRole('option', { name: 'Claude Code - Opus 5.5' });
    const select = screen.getByLabelText('Model');
    // The saved pin is not a second option beside the catalog's bare model.
    expect(Array.from(select.querySelectorAll('option')).map((option) => option.value)).toEqual([
      '',
      'anthropic/claude-sonnet-5-5',
      'anthropic/claude-opus-5-5',
    ]);

    await userEvent.selectOptions(select, 'anthropic/claude-opus-5-5');
    await save(/save changes/i);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0].payload).toMatchObject({
      kind: 'agentTurn',
      model: 'anthropic/claude-opus-5-5@anthropic:default',
    });
  });

  it('refuses to move a pinned job to another provider and explains the escape hatch', async () => {
    const claudeCode = { id: 'claude-cli', label: 'Claude Code' };
    const codex = { id: 'codex', label: 'Codex' };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/gateway/models') {
        return {
          ok: true,
          json: async () => ({
            models: [
              { id: 'anthropic/claude-sonnet-5-5', label: 'Sonnet 5.5', provider: 'anthropic', runtime: claudeCode },
              { id: 'openai/gpt-6-luna', label: 'GPT-6 Luna', provider: 'openai', runtime: codex },
            ],
          }),
        };
      }
      if (url === '/api/channels') return { ok: true, json: async () => ({ channels: [] }) };
      return { ok: false, json: async () => null };
    }));
    const { onSubmit } = renderDialog({ mode: 'edit', initialData: makeJob() });

    await screen.findByRole('option', { name: 'Codex - GPT-6 Luna' });
    await userEvent.selectOptions(screen.getByLabelText('Model'), 'openai/gpt-6-luna');
    await save(/save changes/i);

    expect(await screen.findByText(/pinned to the account "anthropic:default"/)).toBeInTheDocument();
    expect(screen.getByText(/serves only anthropic models/)).toBeInTheDocument();
    expect(screen.getByText(/openai\/gpt-6-luna is from openai/)).toBeInTheDocument();
    expect(screen.getByText(/openclaw automations edit job-1 --model openai\/gpt-6-luna@<profileId>/)).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('round-trips the pin of a saved model that the catalog does not list', async () => {
    const { onSubmit } = renderDialog({
      mode: 'edit',
      initialData: makeJob({ model: 'anthropic/claude-opus-5-5@anthropic:default' }),
    });

    expect(await screen.findByRole('option', { name: 'Anthropic - claude-opus-5-5' })).toBeInTheDocument();
    const select = screen.getByLabelText('Model');
    expect(select).toHaveValue('anthropic/claude-opus-5-5');
    // The missing saved model is added once, even though its bare ref is not a catalog row.
    expect(Array.from(select.querySelectorAll('option')).map((option) => option.value)).toEqual([
      '',
      'anthropic/claude-sonnet-5-5',
      'anthropic/claude-opus-5-5',
    ]);

    await save(/save changes/i);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0].payload).toMatchObject({
      kind: 'agentTurn',
      model: 'anthropic/claude-opus-5-5@anthropic:default',
    });
  });

  it('clears the pin when the operator picks the default model', async () => {
    const { onSubmit } = renderDialog({ mode: 'edit', initialData: makeJob() });
    await screen.findByRole('option', { name: 'Claude Code - Sonnet 5.5' });

    await userEvent.selectOptions(screen.getByLabelText('Model'), '');
    await save(/save changes/i);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0].payload).toMatchObject({ kind: 'agentTurn' });
    expect(onSubmit.mock.calls[0]![0].payload).not.toHaveProperty('model');
  });

  it('sends back thinking, timeout, best-effort delivery and the interval anchor on an edit', async () => {
    const { onSubmit } = renderDialog({
      mode: 'edit',
      initialData: makeJob({
        anchorMs: 1_700_000_000_000,
        thinking: 'high',
        timeoutSeconds: 900,
        delivery: { mode: 'none', bestEffort: true },
      }),
    });

    await userEvent.type(screen.getByLabelText('Prompt'), ' now');
    await save(/save changes/i);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const job = onSubmit.mock.calls[0]![0];
    expect(job.schedule).toEqual({ kind: 'every', everyMs: 3600000, anchorMs: 1_700_000_000_000 });
    expect(job.payload).toMatchObject({ thinking: 'high', timeoutSeconds: 900 });
    expect(job.delivery).toMatchObject({ bestEffort: true });
  });

  it('saves an edit of a job pinned to a bare model id without picking another model', async () => {
    const { onSubmit } = renderDialog({ mode: 'edit', initialData: makeJob({ model: 'claude-opus-4@anthropic:default' }) });

    await userEvent.type(screen.getByLabelText('Prompt'), ' again');
    await save(/save changes/i);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0].payload).toMatchObject({ model: 'claude-opus-4@anthropic:default' });
  });

  it('saves an edit whose name was cleared, leaving the old name in place', async () => {
    const { onSubmit } = renderDialog({ mode: 'edit', initialData: makeJob() });

    await userEvent.clear(screen.getByDisplayValue('nerve-pr-review-fix'));
    await save(/save changes/i);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0]).not.toHaveProperty('name');
  });

  it('reads every model as <Harness> - <Model>, and saves the exact provider/model id of the one picked', async () => {
    const claudeCode = { id: 'claude-cli', label: 'Claude Code' };
    const openCodeGo = { id: 'openclaw', label: 'OpenCode Go' };
    const codex = { id: 'codex', label: 'Codex' };
    const antigravity = { id: 'acp-antigravity', label: 'Antigravity' };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/gateway/models') {
        return {
          ok: true,
          json: async () => ({
            models: [
              { id: 'anthropic/claude-haiku-5-5', label: 'haiku', alias: 'haiku', name: 'Claude Haiku 5.5', provider: 'anthropic', runtime: claudeCode },
              { id: 'opencode-go/claude-haiku-5-5', label: 'Claude Haiku 5.5', provider: 'opencode-go', runtime: openCodeGo },
              { id: 'openai/gpt-6-luna', label: 'GPT-6 Luna', provider: 'openai', runtime: codex },
              { id: 'opencode-go/gpt-6-luna', label: 'go-gpt-6-luna', alias: 'go-gpt-6-luna', name: 'GPT-6 Luna', provider: 'opencode-go', runtime: openCodeGo },
              { id: 'acp-antigravity/gemini-4-neon', label: 'Gemini 4 Neon', provider: 'acp-antigravity', runtime: antigravity },
            ],
          }),
        };
      }
      if (url === '/api/channels') return { ok: true, json: async () => ({ channels: [] }) };
      return { ok: false, json: async () => null };
    }));
    const { onSubmit } = renderDialog({ mode: 'create' });

    await screen.findByRole('option', { name: 'Codex - GPT-6 Luna' });
    const select = screen.getByLabelText('Model');
    const shown = Array.from(select.querySelectorAll('option')).map((option) => option.textContent);
    expect(shown).toEqual([
      'Default model',
      'Claude Code - Claude Haiku 5.5 (haiku)',
      'OpenCode Go - Claude Haiku 5.5',
      'Codex - GPT-6 Luna',
      'OpenCode Go - GPT-6 Luna (go-gpt-6-luna)',
      'Antigravity - Gemini 4 Neon',
    ]);
    expect(new Set(shown).size).toBe(shown.length);

    await userEvent.selectOptions(select, 'OpenCode Go - Claude Haiku 5.5');
    await userEvent.type(screen.getByLabelText('Prompt'), 'Check my inbox');
    await save(/create cron/i);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0].payload).toMatchObject({ kind: 'agentTurn', model: 'opencode-go/claude-haiku-5-5' });
  });

  it('tells a saved model that is not in the catalog apart from a catalog row that reads the same', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/gateway/models') {
        return {
          ok: true,
          json: async () => ({
            models: [{ id: 'ollama/qwen2.5:7b', label: 'qwen-local', alias: 'qwen-local', provider: 'ollama' }],
          }),
        };
      }
      if (url === '/api/channels') return { ok: true, json: async () => ({ channels: [] }) };
      return { ok: false, json: async () => null };
    }));
    renderDialog({ mode: 'edit', initialData: makeJob({ model: 'ollama/qwen-local' }) });

    await screen.findByRole('option', { name: 'Ollama - qwen-local [ollama/qwen-local]' });
    const shown = Array.from(screen.getByLabelText('Model').querySelectorAll('option')).map((option) => option.textContent);
    expect(shown).toEqual([
      'Default model',
      'Ollama - qwen-local [ollama/qwen2.5:7b]',
      'Ollama - qwen-local [ollama/qwen-local]',
    ]);
  });

  it('names a job\'s saved model that is not in the catalog by its provider', async () => {
    renderDialog({ mode: 'edit', initialData: makeJob({ model: 'openrouter/xiaomi/mimo-v2-pro' }) });

    expect(await screen.findByRole('option', { name: 'Openrouter - xiaomi/mimo-v2-pro' })).toBeInTheDocument();
  });

  it("names the job's own agent in the run description", () => {
    sessions = [{ key: 'agent:linus:main', identityName: 'Linus' }];
    renderDialog({ mode: 'edit', initialData: makeJob() });

    expect(screen.getByText(/currently run under Linus's main agent/i)).toBeInTheDocument();
    expect(screen.queryByText(/Nerve's main agent/)).not.toBeInTheDocument();
  });

  it('falls back to the agent id when the agent has no identity name', () => {
    renderDialog({ mode: 'edit', initialData: makeJob({ sessionKey: 'agent:lifestyle:main', agentId: 'lifestyle' }) });

    expect(screen.getByText(/currently run under lifestyle's main agent/i)).toBeInTheDocument();
  });

  it("names the main agent for a new job", () => {
    renderDialog({ mode: 'create' });

    expect(screen.getByText(/currently run under Nerve's main agent/i)).toBeInTheDocument();
  });

  describe('channel delivery', () => {
    const SEND_LINE = '\n\nSend the result using the message tool (channel=telegram, target=@kim). Keep the message concise. After sending, respond with only: NO_REPLY';

    function stubChannels(channels: string[]) {
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (url === '/api/channels') return { ok: true, json: async () => ({ channels }) };
        return { ok: false, json: async () => null };
      }));
    }

    function countSendLines(message: unknown): number {
      return String(message).split('Send the result using the message tool').length - 1;
    }

    it('resets delivery and prompt after a successful create and after cancellation', async () => {
      stubChannels(['telegram']);
      const props = { mode: 'create' as const, onClose: vi.fn(), onSubmit: vi.fn(async () => true) };
      const view = render(<CronDialog {...props} open />);
      for (const submit of [true, false]) {
        await userEvent.type(screen.getByLabelText('Prompt'), 'Send this');
        await userEvent.selectOptions(screen.getByLabelText('Delivery mode'), 'announce');
        await userEvent.selectOptions(await screen.findByLabelText('Delivery channel'), 'telegram');
        await userEvent.type(screen.getByLabelText('Recipient / destination'), '@kim');
        expect(screen.getByText('Send to @kim via Telegram')).toBeInTheDocument();
        await save(submit ? /create cron/i : /^cancel$/i);
        expect(props.onSubmit).toHaveBeenCalledTimes(1);
        view.rerender(<CronDialog {...props} open={false} />);
        view.rerender(<CronDialog {...props} open />);
        expect(screen.getByLabelText('Prompt')).toHaveValue('');
        expect(screen.getByLabelText('Delivery mode')).toHaveValue('none');
        expect(screen.queryByDisplayValue('@kim')).toBeNull();
      }
    });

    it('reopens the latest version of a job and ignores the old submission', async () => {
      let finish!: (ok: boolean) => void;
      const props = { mode: 'edit' as const, onClose: vi.fn(), onSubmit: () => new Promise<boolean>(resolve => { finish = resolve; }) };
      const view = render(<CronDialog {...props} open initialData={makeJob()} />);
      await save(/save changes/i);
      view.rerender(<CronDialog {...props} open={false} />);
      view.rerender(<CronDialog {...props} open initialData={makeJob({ message: 'Latest prompt' })} />);
      await act(async () => { finish(true); });
      expect(props.onClose).not.toHaveBeenCalled();
      expect(screen.getByLabelText('Prompt')).toHaveValue('Latest prompt');
    });

    it('shows and keeps the channel of a job Nerve set up to send its result', async () => {
      stubChannels(['telegram', 'whatsapp']);
      const { onSubmit } = renderDialog({
        mode: 'edit',
        initialData: makeJob({ name: 'Digest', message: `Summarize my inbox${SEND_LINE}`, delivery: { mode: 'none' } }),
      });
      await screen.findByRole('option', { name: 'Telegram' });

      expect(screen.getByLabelText('Delivery mode')).toHaveValue('announce');
      expect(screen.getByLabelText('Delivery channel')).toHaveValue('telegram');
      expect(screen.getByLabelText('Recipient / destination')).toHaveValue('@kim');
      expect(screen.getByLabelText('Prompt')).toHaveValue('Summarize my inbox');

      await userEvent.type(screen.getByLabelText('Name (optional)'), ' daily');
      await save(/save changes/i);

      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      const job = onSubmit.mock.calls[0]![0];
      expect(job.name).toBe('Digest daily');
      expect(job.payload).toMatchObject({ message: `Summarize my inbox${SEND_LINE}` });
      expect(job.delivery).toEqual({ mode: 'none' });
    });

    it('keeps a recipient that holds parentheses', async () => {
      stubChannels(['irc']);
      const message = 'Post the build status\n\nSend the result using the message tool (channel=irc, target=#ops(team)). Keep the message concise. After sending, respond with only: NO_REPLY';
      const { onSubmit } = renderDialog({ mode: 'edit', initialData: makeJob({ message, delivery: { mode: 'none' } }) });
      await screen.findByRole('option', { name: 'IRC' });

      expect(screen.getByLabelText('Delivery channel')).toHaveValue('irc');
      expect(screen.getByLabelText('Recipient / destination')).toHaveValue('#ops(team)');
      expect(screen.getByLabelText('Prompt')).toHaveValue('Post the build status');

      await save(/save changes/i);

      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls[0]![0].payload).toMatchObject({ message });
    });

    it("shows the job's channel even when this host does not list it", async () => {
      stubChannels([]);
      const { onSubmit } = renderDialog({
        mode: 'edit',
        initialData: makeJob({ message: `Summarize my inbox${SEND_LINE}`, delivery: { mode: 'none' } }),
      });

      expect(screen.getByLabelText('Delivery channel')).toHaveValue('telegram');
      expect(screen.getByLabelText('Recipient / destination')).toHaveValue('@kim');

      await save(/save changes/i);

      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls[0]![0].payload).toMatchObject({ message: `Summarize my inbox${SEND_LINE}` });
    });

    it('saves a job that announces to a channel with one send line', async () => {
      stubChannels(['telegram']);
      const { onSubmit } = renderDialog({
        mode: 'edit',
        initialData: makeJob({ message: 'Summarize my inbox', delivery: { mode: 'announce', channel: 'telegram', to: '@kim' } }),
      });
      await screen.findByRole('option', { name: 'Telegram' });

      await save(/save changes/i);

      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      const job = onSubmit.mock.calls[0]![0];
      expect(job.payload).toMatchObject({ message: `Summarize my inbox${SEND_LINE}` });
      expect(countSendLines((job.payload as { message: string }).message)).toBe(1);
      expect(job.delivery).toEqual({ mode: 'none' });
    });

    it('drops the send line when the operator chooses to keep the result inside Nerve', async () => {
      stubChannels(['telegram']);
      const { onSubmit } = renderDialog({
        mode: 'edit',
        initialData: makeJob({ message: `Summarize my inbox${SEND_LINE}`, delivery: { mode: 'none' } }),
      });
      await screen.findByRole('option', { name: 'Telegram' });

      await userEvent.selectOptions(screen.getByLabelText('Delivery mode'), 'none');
      await save(/save changes/i);

      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      const job = onSubmit.mock.calls[0]![0];
      expect(job.payload).toMatchObject({ message: 'Summarize my inbox' });
      expect(job.delivery).toEqual({ mode: 'none' });
    });

    it('leaves a send line it cannot read in the prompt', async () => {
      const message = 'Summarize my inbox\n\nSend the result using the message tool to the team chat.';
      const { onSubmit } = renderDialog({ mode: 'edit', initialData: makeJob({ message, delivery: { mode: 'none' } }) });

      expect(screen.getByLabelText('Prompt')).toHaveValue(message);

      await save(/save changes/i);

      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls[0]![0].payload).toMatchObject({ message });
    });

    it('rejects announce delivery when no channel is configured or chosen and uses matching copy', async () => {
      const { onSubmit } = renderDialog({
        mode: 'create',
      });

      await userEvent.type(screen.getByLabelText('Prompt'), 'Run report');
      await userEvent.selectOptions(screen.getByLabelText('Delivery mode'), 'announce');
      await save(/create cron/i);

      expect(screen.getByText('Select a delivery channel or switch to "Keep it inside Nerve"')).toBeInTheDocument();
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it('renders a custom option for non-preset everyMs intervals when editing', () => {
      renderDialog({
        mode: 'edit',
        initialData: makeJob({ scheduleKind: 'every', everyMs: 600_000 }),
      });

      const intervalSelect = screen.getByLabelText('Interval') as HTMLSelectElement;
      expect(intervalSelect.value).toBe('600000');
      expect(screen.getByRole('option', { name: '10 minutes (custom)' })).toBeInTheDocument();
    });

    it('allows saving edits to an existing announce job whose stored channel is empty', async () => {
      const { onSubmit } = renderDialog({
        mode: 'edit',
        initialData: makeJob({
          name: 'Legacy announce',
          message: 'Original prompt',
          delivery: { mode: 'announce' },
        }),
      });

      const promptInput = screen.getByLabelText('Prompt');
      await userEvent.clear(promptInput);
      await userEvent.type(promptInput, 'Updated prompt');
      await save(/save changes/i);

      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls[0]![0]).toMatchObject({
        payload: { kind: 'agentTurn', message: 'Updated prompt' },
        delivery: { mode: 'announce' },
      });
    });
  });
});
