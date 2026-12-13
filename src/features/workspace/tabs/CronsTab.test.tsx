import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CronsTab } from './CronsTab';
import { normalizeCronJob, type CronJob } from '../hooks/useCrons';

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

    render(<CronsTab crons={mockUseCrons()} focusCronId="cron-2" />);

    const focused = screen.getByRole('button', { name: 'Weekly review' });
    await waitFor(() => expect(focused).toHaveAttribute('aria-expanded', 'true'));
    expect(screen.getByRole('button', { name: 'Nightly digest' })).toHaveAttribute('aria-expanded', 'false');
    expect(fetchRuns).toHaveBeenCalledTimes(1);
    expect(fetchRuns).toHaveBeenCalledWith('cron-2');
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
});
