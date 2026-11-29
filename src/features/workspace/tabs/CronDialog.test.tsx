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
});
