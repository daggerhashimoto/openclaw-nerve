import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CronDialog } from './CronDialog';
import type { CronJob } from '../hooks/useCrons';

let sessions: Array<Record<string, unknown>> = [];

vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({ agentName: 'Nerve', sessions }),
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
    // jsdom does not implement the modal dialog methods.
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
      this.removeAttribute('open');
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/gateway/models') {
        return { ok: true, json: async () => ({ models: [{ id: 'anthropic/claude-sonnet-5-5', label: 'Sonnet 5.5' }] }) };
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

  it('round-trips a model with an auth-profile suffix unchanged', async () => {
    const { onSubmit } = renderDialog({ mode: 'edit', initialData: makeJob() });
    // The model list loads without the suffix; the job's own value must survive it.
    await screen.findByRole('option', { name: 'Sonnet 5.5' });

    await save(/save changes/i);

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0].payload).toMatchObject({ kind: 'agentTurn', model: MODEL_WITH_PROFILE });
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
  });
});
