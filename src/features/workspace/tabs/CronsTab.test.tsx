import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CronsTab } from './CronsTab';
import { normalizeCronJob, type CronJob } from '../hooks/useCrons';
import { learnModels } from '@/lib/knownModels';

const mockUseCrons = vi.fn(() => ({
  jobs: [] as CronJob[],
  activeCount: 0,
  isLoading: false,
  error: null as string | null,
  fetchJobs: vi.fn(),
  toggleJob: vi.fn(),
  runJob: vi.fn(),
  fetchRuns: vi.fn(),
  addJob: vi.fn(),
  updateJob: vi.fn(),
  deleteJob: vi.fn(),
}));

vi.mock('./CronDialog', () => ({
  CronDialog: () => null,
}));

vi.mock('@/contexts/SessionContext', () => ({
  useSessionContext: () => ({ refreshSessions: vi.fn() }),
}));

const scrollIntoView = vi.fn();

function makeJob(id: string, name: string): CronJob {
  return { id, name, enabled: true, scheduleKind: 'every', everyMs: 3_600_000, payloadKind: 'agentTurn' };
}

describe('CronsTab', () => {
  beforeEach(() => {
    scrollIntoView.mockClear();
    Element.prototype.scrollIntoView = scrollIntoView;
  });

  afterEach(() => {
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });

  it('filters locally but reveals a job when the Desk opens its run history', async () => {
    const crons = { ...mockUseCrons(), fetchRuns: vi.fn(async () => []), jobs: [
      makeJob('one', 'Morning briefing'), { ...makeJob('two', 'Weekly review'), enabled: false },
    ] };
    const { rerender } = render(<CronsTab crons={crons} />);
    const search = screen.getByRole('textbox', { name: 'Search crons' });
    fireEvent.change(search, { target: { value: 'MORNING' } });
    expect(screen.queryByText('Weekly review')).toBeNull();
    expect(screen.getByText('Morning briefing')).toBeVisible();
    expect(crons.fetchJobs).not.toHaveBeenCalled();
    fireEvent.change(search, { target: { value: 'missing' } });
    expect(screen.getByText('No matching crons')).toBeVisible();
    rerender(<CronsTab crons={crons} focusCronId="two" focusNonce={3} />);
    expect(search).toHaveValue('');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Weekly review' })).toHaveAttribute('aria-expanded', 'true'));
    const toggle = screen.getByRole('switch', { name: 'Schedule Weekly review' });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(crons.toggleJob).toHaveBeenCalledWith('two', true);
    expect(crons.runJob).not.toHaveBeenCalled();

    fireEvent.change(search, { target: { value: 'Morning' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(screen.getByRole('button', { name: 'Weekly review' })).toHaveAttribute('aria-expanded', 'false');
    expect(crons.fetchRuns).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('keeps Run disabled while a pending job is filtered out and back in', async () => {
    let finish!: (ok: boolean) => void;
    const runJob = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const crons = { ...mockUseCrons(), runJob, jobs: [makeJob('one', 'Brief'), makeJob('two', 'Digest')] };
    render(<CronsTab crons={crons} />);
    const run = () => screen.getByRole('button', { name: 'Run Brief' });
    fireEvent.click(run());
    fireEvent.change(screen.getByRole('textbox', { name: 'Search crons' }), { target: { value: 'Digest' } });
    expect(screen.getByRole('button', { name: 'Run Digest' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(run()).toBeDisabled();
    fireEvent.click(run());
    expect(runJob).toHaveBeenCalledTimes(1);
    finish(false);
    await waitFor(() => expect(run()).toBeEnabled());
  });

  it('reflects an externally started run, then releases Run when polling sees it finish', () => {
    const job = { id: 'brief', name: 'Daily brief', schedule: { everyMs: 86400000 } };
    const crons = mockUseCrons();
    const { rerender } = render(<CronsTab crons={{ ...crons, jobs: [
      normalizeCronJob({ ...job, state: { runningAtMs: 100, lastStatus: 'error' } }),
    ] }} />);
    expect(screen.getByText('Running now.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Run Daily brief' })).toBeDisabled();
    rerender(<CronsTab crons={{ ...crons, jobs: [
      normalizeCronJob({ ...job, state: { lastStatus: 'ok', lastRunAtMs: 200 } }),
    ] }} />);
    expect(screen.queryByText('Running now.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Run Daily brief' })).toBeEnabled();
  });

  it('shows the error banner and hides the empty state when fetching crons fails', () => {
    mockUseCrons.mockReturnValue({
      jobs: [],
      activeCount: 0,
      isLoading: false,
      error: 'Failed to fetch crons',
      fetchJobs: vi.fn(),
      toggleJob: vi.fn(),
      runJob: vi.fn(),
      fetchRuns: vi.fn(),
      addJob: vi.fn(),
      updateJob: vi.fn(),
      deleteJob: vi.fn(),
    });

    render(<CronsTab crons={mockUseCrons()} />);

    expect(screen.getByText('Failed to fetch crons')).toBeInTheDocument();
    expect(screen.queryByText(/no scheduled tasks yet/i)).not.toBeInTheDocument();
  });

  it('closes the cron settings menu on Escape before the panel it sits in', () => {
    mockUseCrons.mockReturnValue({
      jobs: [makeJob('cron-1', 'Nightly digest')],
      activeCount: 0,
      isLoading: false,
      error: null,
      fetchJobs: vi.fn(),
      toggleJob: vi.fn(),
      runJob: vi.fn(),
      fetchRuns: vi.fn(),
      addJob: vi.fn(),
      updateJob: vi.fn(),
      deleteJob: vi.fn(),
    });
    // The top bar's workspace panel, open before the menu: it closes on an Escape nothing used.
    const closePanel = vi.fn();
    const panel = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) closePanel();
    };
    document.addEventListener('keydown', panel);
    try {
      render(<CronsTab crons={mockUseCrons()} />);
      const settings = screen.getByRole('button', { name: 'Cron settings for Nightly digest' });
      fireEvent.click(settings);
      expect(settings).toHaveAttribute('aria-expanded', 'true');

      fireEvent.keyDown(settings, { key: 'Escape' });
      expect(settings).toHaveAttribute('aria-expanded', 'false');
      expect(closePanel).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', panel);
    }
  });

  it('focusCronId expands that cron row', async () => {
    const fetchRuns = vi.fn(async () => [
      { timestamp: new Date().toISOString(), status: 'ok', completionStatus: 'failed', deliveryStatus: 'not-delivered', result: { outcome: 'blocked' } },
      { timestamp: new Date().toISOString(), status: 'skipped', triggerFired: false },
    ]);
    mockUseCrons.mockReturnValue({
      jobs: [makeJob('cron-1', 'Nightly digest'), makeJob('cron-2', 'Weekly review')],
      activeCount: 0,
      isLoading: false,
      error: null,
      fetchJobs: vi.fn(),
      toggleJob: vi.fn(),
      runJob: vi.fn(),
      fetchRuns,
      addJob: vi.fn(),
      updateJob: vi.fn(),
      deleteJob: vi.fn(),
    });

    render(<CronsTab crons={mockUseCrons()} focusCronId="cron-2" />);

    const focused = screen.getByRole('button', { name: 'Weekly review' });
    await waitFor(() => expect(focused).toHaveAttribute('aria-expanded', 'true'));
    expect(screen.getByRole('button', { name: 'Nightly digest' })).toHaveAttribute('aria-expanded', 'false');
    expect(fetchRuns).toHaveBeenCalledTimes(1);
    expect(fetchRuns).toHaveBeenCalledWith('cron-2', expect.any(Function));
    expect(screen.getByText('Completed')).toBeInTheDocument();
    expect(screen.getByText('Result: Reported blocked · unverified')).toBeInTheDocument();
    expect(screen.getByText('Scheduler delivery: Not delivered')).toBeInTheDocument();
    expect(screen.getByText('Scheduler delivery: Unknown')).toBeInTheDocument();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect((scrollIntoView.mock.contexts[0] as Element).contains(focused)).toBe(true);
  });

  it('a second request with a new nonce for the same cron expands and scrolls to it again', async () => {
    const fetchRuns = vi.fn(async () => [{ timestamp: new Date().toISOString(), status: 'ok' }]);
    mockUseCrons.mockReturnValue({
      jobs: [makeJob('cron-1', 'Nightly digest'), makeJob('cron-2', 'Weekly review')],
      activeCount: 0,
      isLoading: false,
      error: null,
      fetchJobs: vi.fn(),
      toggleJob: vi.fn(),
      runJob: vi.fn(),
      fetchRuns,
      addJob: vi.fn(),
      updateJob: vi.fn(),
      deleteJob: vi.fn(),
    });

    const { rerender } = render(<CronsTab crons={mockUseCrons()} focusCronId="cron-2" focusNonce={1} />);
    const row = screen.getByRole('button', { name: 'Weekly review' });
    await waitFor(() => expect(row).toHaveAttribute('aria-expanded', 'true'));
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    fireEvent.click(row);
    expect(row).toHaveAttribute('aria-expanded', 'false');

    // The same request again changes nothing.
    rerender(<CronsTab crons={mockUseCrons()} focusCronId="cron-2" focusNonce={1} />);
    expect(row).toHaveAttribute('aria-expanded', 'false');

    rerender(<CronsTab crons={mockUseCrons()} focusCronId="cron-2" focusNonce={2} />);
    await waitFor(() => expect(row).toHaveAttribute('aria-expanded', 'true'));
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
  });

  it('shows what a job runs on and opens it in the Models view', () => {
    learnModels([{ id: 'anthropic/claude-haiku-5-5', label: 'haiku', name: 'Claude Haiku 5.5', levels: ['low', 'high'] }]);
    const jobs = [
      normalizeCronJob({ id: 'one', name: 'price-watch', displayName: 'Price watcher', payload: { kind: 'agentTurn', model: 'anthropic/claude-haiku-5-5@anthropic:default', thinking: 'low' } }),
      normalizeCronJob({ id: 'two', name: 'plain', payload: { kind: 'agentTurn' } }),
      normalizeCronJob({ id: 'three', name: 'backup', payload: { kind: 'command' } }),
      normalizeCronJob({ id: 'four', name: 'reminder', payload: { kind: 'systemEvent', text: 'x' } }),
      normalizeCronJob({ id: 'five', name: 'counter', payload: { kind: 'script', script: 'return 1' } }),
    ];
    const onOpenModels = vi.fn();
    const { rerender } = render(<CronsTab crons={{ ...mockUseCrons(), jobs }} onOpenModels={onOpenModels} />);
    expect(screen.getByText('Price watcher')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Price watcher runs on Claude Haiku 5.5, low. Change' }));
    expect(onOpenModels).toHaveBeenCalledWith('one');
    expect(screen.getByRole('button', { name: 'plain runs on Default model. Change' })).toBeInTheDocument();
    expect(screen.getByText('Command')).toBeInTheDocument();
    expect(screen.getByText('Script')).toBeInTheDocument();
    expect(screen.getByText('Main thread event')).toBeInTheDocument();
    // Without the Models view the model still shows, as text.
    rerender(<CronsTab crons={{ ...mockUseCrons(), jobs }} />);
    expect(screen.queryByRole('button', { name: 'Price watcher runs on Claude Haiku 5.5, low. Change' })).not.toBeInTheDocument();
    expect(screen.getByText('Claude Haiku 5.5')).toBeInTheDocument();
  });

  it('does not call a job failed whose check went well after its last run failed', () => {
    const ranAt = Date.now() - 3 * 3_600_000;
    const job = (id: string, state: Record<string, unknown>) => normalizeCronJob({
      id, name: id, enabled: true, payload: { kind: 'agentTurn' }, state: { lastStatus: 'error', lastError: 'check timed out', lastRunAtMs: ranAt, ...state },
    });
    const jobs = [
      job('well-again', { consecutiveErrors: 0, lastTriggerEvalAtMs: ranAt + 60_000 }),
      job('still-failing', { consecutiveErrors: 2, lastTriggerEvalAtMs: ranAt - 60_000 }),
    ];
    render(<CronsTab crons={{ ...mockUseCrons(), jobs }} />);
    expect(screen.getByText('1 failed')).toBeInTheDocument();
  });
});
