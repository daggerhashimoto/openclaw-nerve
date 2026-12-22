import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CronDialog } from './CronDialog';
import type { CronJob, CronSave } from '../hooks/useCrons';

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
  const onSubmit = vi.fn<(changes: Record<string, unknown>, revision?: string) => Promise<CronSave>>(async () => ({ ok: true }));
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

  describe('an edit', () => {
    const type = async (label: string, text: string) => {
      const field = screen.getByLabelText(label);
      await userEvent.clear(field);
      if (text) await userEvent.type(field, text);
    };
    const pick = (label: string, value: string) => userEvent.selectOptions(screen.getByLabelText(label), value);

    it.each<[string, () => Promise<void>, Record<string, unknown>]>([
      ['the name', () => type('Name (optional)', 'Reviews'), { name: 'Reviews' }],
      ['the prompt', () => type('Prompt', 'Fix them'), { payload: { kind: 'agentTurn', message: 'Fix them' } }],
      ['the interval', () => pick('Interval', '7200000'), { schedule: { kind: 'every', everyMs: 7_200_000 } }],
      ['the schedule type', async () => {
        await pick('Schedule type', 'cron');
        await type('Cron expression', '30 8 * * *');
        await type('Timezone (optional)', 'Europe/Istanbul');
      }, { schedule: { kind: 'cron', expr: '30 8 * * *', tz: 'Europe/Istanbul' } }],
      ['the kind of work', () => pick('Payload type', 'systemEvent'), { payload: { kind: 'systemEvent', text: 'Review the open PRs' }, sessionTarget: 'main' }],
      ['the delivery', async () => {
        await pick('Delivery mode', 'announce');
        await pick('Delivery channel', 'telegram');
        await type('Recipient / destination', '@kim');
      }, { delivery: { mode: 'announce', channel: 'telegram', to: '@kim' } }],
    ])('sends %s and nothing else', async (_, change, expected) => {
      const job = makeJob({ enabled: false, configRevision: 'r1', delivery: { mode: 'none', channel: 'telegram' } });
      const { onSubmit, onClose } = renderDialog({ mode: 'edit', initialData: job });
      await change();
      await save(/save changes/i);
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls).toEqual([[expected, 'r1']]);
    });

    it('shows and changes the name that the lists show', async () => {
      const { onSubmit } = renderDialog({ mode: 'edit', initialData: makeJob({ displayName: 'Daily digest' }) });
      expect(screen.getByLabelText('Name (optional)')).toHaveValue('Daily digest');
      await type('Name (optional)', 'Morning digest');
      await save(/save changes/i);
      expect(onSubmit.mock.calls[0]![0]).toEqual({ displayName: 'Morning digest' });
    });

    it('just closes when nothing was changed, or changed back', async () => {
      const { onSubmit, onClose } = renderDialog({ mode: 'edit', initialData: makeJob() });
      await type('Prompt', 'Something else');
      await type('Prompt', 'Review the open PRs');
      await pick('Schedule type', 'at');
      await pick('Schedule type', 'every');
      await save(/save changes/i);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it('goes on top of what somebody else changed meanwhile', async () => {
      const { onSubmit, onClose } = renderDialog({ mode: 'edit', initialData: makeJob({ configRevision: 'r1' }) });
      onSubmit.mockResolvedValueOnce({ ok: false, error: 'changed', latest: makeJob({ configRevision: 'r2', enabled: false, message: 'Theirs' }) });
      await type('Name (optional)', 'Mine');
      await save(/save changes/i);
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls).toEqual([[{ name: 'Mine' }, 'r1'], [{ name: 'Mine' }, 'r2']]);
    });

    it('asks before it replaces the same part that somebody else changed', async () => {
      const { onSubmit, onClose } = renderDialog({ mode: 'edit', initialData: makeJob({ configRevision: 'r1' }) });
      onSubmit.mockResolvedValueOnce({ ok: false, error: 'changed', latest: makeJob({ configRevision: 'r2', name: 'Theirs', message: 'Theirs' }) });
      await type('Prompt', 'Mine');
      await save(/save changes/i);
      expect(await screen.findByText('The prompt was changed somewhere else while this was open. Save again to replace it with yours, or cancel to keep it.')).toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
      // What the operator typed is still there, next to what the other one changed.
      expect(screen.getByLabelText('Prompt')).toHaveValue('Mine');
      expect(screen.getByLabelText('Name (optional)')).toHaveValue('Theirs');

      await save(/save changes/i);
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(onSubmit).toHaveBeenLastCalledWith({ payload: { kind: 'agentTurn', message: 'Mine' } }, 'r2');
    });

    it('stays open and says so when somebody took away the part that was changed', async () => {
      const { onSubmit, onClose } = renderDialog({ mode: 'edit', initialData: makeJob({ configRevision: 'r1' }) });
      onSubmit.mockResolvedValueOnce({ ok: false, error: 'changed', latest: makeJob({ configRevision: 'r2', payloadKind: 'command', command: 'make', message: '' }) });
      await type('Prompt', ' Mine');
      await save(/save changes/i);
      expect(await screen.findByText(/without the prompt you changed, so that change is not saved/)).toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    it('names both parts when two clash, and gives up on a job that keeps changing', async () => {
      const { onSubmit } = renderDialog({ mode: 'edit', initialData: makeJob({ configRevision: 'r1' }) });
      onSubmit.mockResolvedValueOnce({ ok: false, error: 'changed', latest: makeJob({ configRevision: 'r2', name: 'Theirs', message: 'Theirs' }) });
      await type('Prompt', 'Mine');
      await type('Name (optional)', 'My name');
      await save(/save changes/i);
      expect(await screen.findByText(/^The name and the prompt were changed somewhere else .* replace them with yours, or cancel to keep them\.$/)).toBeInTheDocument();

      onSubmit.mockClear();
      let revision = 2;
      onSubmit.mockImplementation(async () => ({ ok: false, error: 'changed', latest: makeJob({ configRevision: `r${++revision}`, name: 'Theirs', message: 'Theirs', everyMs: revision * 1_000 }) }));
      await save(/save changes/i);
      expect(await screen.findByText('This job keeps changing. Try again in a moment.')).toBeInTheDocument();
      expect(onSubmit).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('button', { name: /save changes/i })).toBeEnabled();
    });

    it('says why the gateway refused it, and keeps what was typed', async () => {
      const { onSubmit, onClose } = renderDialog({ mode: 'edit', initialData: makeJob() });
      onSubmit.mockResolvedValueOnce({ ok: false, error: 'invalid cron.update params: bad time zone' });
      await type('Name (optional)', 'Mine');
      await save(/save changes/i);
      expect(await screen.findByText('invalid cron.update params: bad time zone')).toBeInTheDocument();
      expect(screen.getByLabelText('Name (optional)')).toHaveValue('Mine');
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: /save changes/i })).toBeEnabled();
    });
  });

  describe('what the dialog has no field for', () => {
    async function rename(job: CronJob) {
      const { onSubmit } = renderDialog({ mode: 'edit', initialData: job });
      await userEvent.type(screen.getByLabelText('Name (optional)'), '!');
      await save(/save changes/i);
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls[0]![0]).toEqual({ name: 'nerve-pr-review-fix!' });
    }

    it.each([
      ['command', 'node check.mjs --all'],
      ['script', 'return { notify: 1 }'],
    ] as const)('shows what a %s job runs, instead of an empty prompt it could not save', async (payloadKind, command) => {
      await rename(makeJob({ payloadKind, command, message: '', model: undefined }));
      expect(screen.getByText(`This job runs a ${payloadKind}, without an agent.`)).toBeInTheDocument();
      expect(screen.getByText(command)).toBeInTheDocument();
      expect(screen.getByText('The result stays in the run history.')).toBeInTheDocument();
      expect(screen.queryByLabelText('Prompt')).toBeNull();
      expect(screen.queryByLabelText('Payload type')).toBeNull();
      expect(screen.queryByText('What the event should say')).toBeNull();
    });

    it.each([
      ['current', /runs with the context of the chat it was made in/],
      ['session:diary', /runs in a conversation of its own and remembers earlier runs/],
      ['main', /runs in the agent's main session and shares its context/],
    ])('says where a job with sessionTarget %s runs', async (sessionTarget, text) => {
      await rename(makeJob({ sessionTarget }));
      expect(screen.getByText(text)).toBeInTheDocument();
      expect(screen.queryByText(/own private cron session/)).toBeNull();
    });

    it.each([
      ['on-exit', /runs when a command has ended/],
      ['stream', /runs when a watched command reports something/],
      ['event', /runs when an event arrives/],
    ] as const)('says when a job with the schedule %s runs', async (scheduleKind, text) => {
      await rename(makeJob({ scheduleKind }));
      expect(screen.getByText(text)).toBeInTheDocument();
      expect(screen.queryByLabelText('Schedule type')).toBeNull();
    });

    it('names the channel of a job that answers where it was last spoken to', () => {
      renderDialog({ mode: 'edit', initialData: makeJob({ delivery: { mode: 'announce', channel: 'last' } }) });
      expect(screen.getByRole('option', { name: 'Last used channel' })).toBeInTheDocument();
      expect(screen.getByText('Send to the default recipient via the last used channel')).toBeInTheDocument();
    });

    it('keeps a webhook, and offers it only to a job that has one', async () => {
      await rename(makeJob({ delivery: { mode: 'webhook', to: 'https://example.com/hook' } }));
      expect(screen.getByLabelText('Delivery mode')).toHaveValue('webhook');
      expect(screen.getByText('Send to a web address')).toBeInTheDocument();
      cleanup();
      renderDialog({ mode: 'edit', initialData: makeJob() });
      expect(screen.queryByRole('option', { name: 'Send result to a web address' })).toBeNull();
    });
  });

  it('keeps a paused job and the exact instant of a one-shot job when the time was not changed', async () => {
    const at = new Date(2030, 0, 15, 9, 30, 42, 123).toISOString();
    const { onSubmit } = renderDialog({ mode: 'edit', initialData: makeJob({ scheduleKind: 'at', at, enabled: false }) });
    const input = screen.getByLabelText('Date & time');
    expect(input).toHaveValue('2030-01-15T09:30');
    await userEvent.type(screen.getByLabelText('Prompt'), ' today');
    await userEvent.clear(input);
    await userEvent.type(input, '2030-01-15T09:30');
    await save(/save changes/i);
    expect(onSubmit.mock.calls[0]![0]).toEqual({ payload: { kind: 'agentTurn', message: 'Review the open PRs today' } });
  });

  it('uses the local minute the operator picked for a one-shot job', async () => {
    const { onSubmit } = renderDialog({ mode: 'edit', initialData: makeJob({ scheduleKind: 'at', at: new Date(2030, 0, 15, 9, 30, 42).toISOString() }) });
    const input = screen.getByLabelText('Date & time');
    await userEvent.clear(input);
    await userEvent.type(input, '2030-01-15T09:31');
    await save(/save changes/i);
    expect(onSubmit.mock.calls[0]![0]).toEqual({ schedule: { kind: 'at', at: new Date(2030, 0, 15, 9, 31).toISOString() } });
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
    expect(onSubmit.mock.calls[0]![0]).toEqual({ payload: { kind: 'agentTurn', model: 'anthropic/claude-opus-5-5@anthropic:default' } });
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

  it('lists a saved model that the catalog does not have, without its pin, and leaves it alone', async () => {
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

    await userEvent.type(screen.getByLabelText('Prompt'), '!');
    await save(/save changes/i);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0]).toEqual({ payload: { kind: 'agentTurn', message: 'Review the open PRs!' } });
  });

  it('clears the pin when the operator picks the default model', async () => {
    const { onSubmit } = renderDialog({ mode: 'edit', initialData: makeJob() });
    await screen.findByRole('option', { name: 'Claude Code - Sonnet 5.5' });

    await userEvent.selectOptions(screen.getByLabelText('Model'), '');
    await save(/save changes/i);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    // Null clears it. A field that is left out keeps the old model.
    expect(onSubmit.mock.calls[0]![0]).toEqual({ payload: { kind: 'agentTurn', model: null } });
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

    it('resets delivery and prompt after a successful create and after cancellation', async () => {
      stubChannels(['telegram']);
      const props = { mode: 'create' as const, onClose: vi.fn(), onSubmit: vi.fn(async (): Promise<CronSave> => ({ ok: true })) };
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
      let finish!: (result: CronSave) => void;
      const props = { mode: 'edit' as const, onClose: vi.fn(), onSubmit: () => new Promise<CronSave>(resolve => { finish = resolve; }) };
      const view = render(<CronDialog {...props} open initialData={makeJob()} />);
      await userEvent.type(screen.getByLabelText('Prompt'), '!');
      await save(/save changes/i);
      view.rerender(<CronDialog {...props} open={false} />);
      view.rerender(<CronDialog {...props} open initialData={makeJob({ message: 'Latest prompt' })} />);
      await act(async () => { finish({ ok: true }); });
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
      expect(onSubmit.mock.calls[0]![0]).toEqual({ name: 'Digest daily' });
    });

    it('keeps the send line of such a job when only its prompt changes', async () => {
      const { onSubmit } = renderDialog({ mode: 'edit', initialData: makeJob({ message: `Summarize my inbox${SEND_LINE}`, delivery: { mode: 'none' } }) });
      await userEvent.type(screen.getByLabelText('Prompt'), ' twice');
      await save(/save changes/i);
      expect(onSubmit.mock.calls[0]![0]).toEqual({ payload: { kind: 'agentTurn', message: `Summarize my inbox twice${SEND_LINE}` } });
    });

    it('keeps a recipient that holds parentheses', async () => {
      stubChannels(['irc']);
      const message = 'Post the build status\n\nSend the result using the message tool (channel=irc, target=#ops(team)). Keep the message concise. After sending, respond with only: NO_REPLY';
      renderDialog({ mode: 'edit', initialData: makeJob({ message, delivery: { mode: 'none' } }) });
      await screen.findByRole('option', { name: 'IRC' });

      expect(screen.getByLabelText('Delivery channel')).toHaveValue('irc');
      expect(screen.getByLabelText('Recipient / destination')).toHaveValue('#ops(team)');
      expect(screen.getByLabelText('Prompt')).toHaveValue('Post the build status');
    });

    it("shows the job's channel even when this host does not list it", async () => {
      stubChannels([]);
      renderDialog({
        mode: 'edit',
        initialData: makeJob({ message: `Summarize my inbox${SEND_LINE}`, delivery: { mode: 'none' } }),
      });

      expect(screen.getByLabelText('Delivery channel')).toHaveValue('telegram');
      expect(screen.getByLabelText('Recipient / destination')).toHaveValue('@kim');
    });

    it('leaves the sending to OpenClaw for a new job', async () => {
      stubChannels(['telegram']);
      const { onSubmit } = renderDialog({ mode: 'create' });
      await userEvent.type(screen.getByLabelText('Prompt'), 'Summarize my inbox');
      await userEvent.selectOptions(screen.getByLabelText('Delivery mode'), 'announce');
      await userEvent.selectOptions(await screen.findByLabelText('Delivery channel'), 'telegram');
      await userEvent.type(screen.getByLabelText('Recipient / destination'), '@kim');
      await save(/create cron/i);
      expect(onSubmit.mock.calls[0]![0]).toMatchObject({
        payload: { kind: 'agentTurn', message: 'Summarize my inbox' }, delivery: { mode: 'announce', channel: 'telegram', to: '@kim' },
      });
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
      expect(onSubmit.mock.calls[0]![0]).toEqual({ payload: { kind: 'agentTurn', message: 'Summarize my inbox' }, delivery: { mode: 'none' } });
    });

    it('leaves a send line it cannot read in the prompt', async () => {
      const message = 'Summarize my inbox\n\nSend the result using the message tool to the team chat.';
      renderDialog({ mode: 'edit', initialData: makeJob({ message, delivery: { mode: 'none' } }) });

      expect(screen.getByLabelText('Prompt')).toHaveValue(message);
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
      expect(onSubmit.mock.calls[0]![0]).toEqual({ payload: { kind: 'agentTurn', message: 'Updated prompt' } });
    });
  });
});
