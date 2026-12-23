import { render, screen, fireEvent } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenUsage } from './TokenUsage';
import { fmtDollars, planName, providerName, rangePhrase, totalUnreadable, windowLabel } from './usageWords';
import type { ProviderLimits } from './useLimits';
import type { TokenData } from '@/types';

const limits = {
  codexLimits: null as ProviderLimits | null,
  claudeLimits: null as ProviderLimits | null,
  codexLastChecked: null as number | null,
  claudeLastChecked: null as number | null,
};

vi.mock('./useLimits', () => ({
  useLimits: () => limits,
}));

// The shape /api/tokens answers with for the last 30 days: a subscription provider (Claude Code,
// whose estimate is not billed), a plan provider the Gateway reports windows for (OpenAI), and
// two providers billed per token.
const data: TokenData = {
  source: 'gateway',
  range: '30d',
  startDate: '2026-11-01',
  endDate: '2026-11-30',
  totalCost: 3.5,
  subscriptionEstimate: 293.21,
  totalInput: 1_200_000,
  totalOutput: 340_000,
  totalCacheRead: 5_000_000,
  totalMessages: 2310,
  totalErrors: 3,
  incomplete: false,
  cacheStatus: 'fresh',
  missingCostEntries: 0,
  entries: [
    { source: 'claude-cli', cost: 287.17, billing: 'subscription', messageCount: 479, inputTokens: 5_000, outputTokens: 3_600_000, cacheReadTokens: 358_000_000, cacheWriteTokens: 20_800_000, totalTokens: 382_800_000, missingCostEntries: 4 },
    { source: 'openai', cost: 6.04, billing: 'subscription', messageCount: 1500, inputTokens: 1_000_000, outputTokens: 300_000, cacheReadTokens: 5_000_000, totalTokens: 6_300_000, missingCostEntries: 45 },
    { source: 'openrouter', cost: 2.5, billing: 'per-token', messageCount: 310, inputTokens: 200_000, outputTokens: 40_000, totalTokens: 240_000, missingCostEntries: 0 },
    { source: 'anthropic', cost: 1, billing: 'per-token', messageCount: 21, inputTokens: 10_000, outputTokens: 5_000, totalTokens: 15_000, missingCostEntries: 0 },
  ],
};

beforeEach(() => {
  limits.codexLimits = null;
  limits.claudeLimits = null;
  limits.codexLastChecked = null;
  limits.claudeLastChecked = null;
});

describe('words and numbers', () => {
  it('names providers in the product voice and falls back to a capitalised id', () => {
    expect(providerName('openai-codex')).toBe('OpenAI Codex');
    expect(providerName('claude-cli')).toBe('Claude Code');
    expect(providerName('anthropic')).toBe('Anthropic');
    expect(providerName('mistral-large')).toBe('Mistral large');
  });

  it('prints dollars with separators, matching the top bar', () => {
    expect(fmtDollars(2615.8084)).toBe('$2,615.81');
    expect(fmtDollars(0.00491, 4)).toBe('$0.0049');
  });

  it('treats a failed read as an unreadable total unless an earlier reading stands in for it', () => {
    expect(totalUnreadable(null)).toBe(false);
    expect(totalUnreadable({})).toBe(false);
    expect(totalUnreadable({ error: 'Gateway connection not ready' })).toBe(true);
    expect(totalUnreadable({ error: 'Gateway connection not ready', stale: true })).toBe(false);
  });

  it('names ranges, plan windows and plans', () => {
    expect(rangePhrase('today')).toBe('today');
    expect(rangePhrase('7d')).toBe('last 7 days');
    expect(rangePhrase('30d')).toBe('last 30 days');
    expect(rangePhrase('all')).toBe('all time');
    expect(windowLabel('5h')).toBe('5 hour window');
    expect(windowLabel('Week')).toBe('Weekly');
    expect(windowLabel('Sonnet')).toBe('Sonnet');
    expect(planName('plus')).toBe('Plus');
    expect(planName('Max (20x)')).toBe('Max (20x)');
  });
});

describe('TokenUsage', () => {
  it('says it is loading without a header figure', () => {
    render(<TokenUsage data={null} />);
    expect(screen.getByText('Usage')).toBeInTheDocument();
    expect(screen.getByText('Loading usage')).toBeInTheDocument();
    expect(screen.queryByText(/OpenClaw estimates/)).toBeNull();
  });

  it('puts the billed spend and its range in the header, labelled as an estimate', () => {
    render(<TokenUsage data={data} />);
    expect(screen.getByText('$3.50')).toBeInTheDocument();
    expect(screen.getByText(/OpenClaw estimates it, last 30 days/)).toBeInTheDocument();
  });

  it('shows a provider on a plan with tokens, not dollars, and keeps its estimate out of the total', () => {
    render(<TokenUsage data={data} />);
    const claude = screen.getByRole('button', { name: 'Claude Code, on a plan, 382.8M tokens' });
    expect(claude).toHaveTextContent('382.8M tokens');
    expect(claude).not.toHaveTextContent('$');
    expect(claude.querySelector('[role="meter"]')).toBeNull();

    // The estimate is said once, outside the total, as an API-price figure that is not billed.
    expect(screen.getByText(/would have cost about/)).toHaveTextContent('$293.21');
    expect(screen.getByText(/Nobody bills it/)).toBeInTheDocument();
  });

  it('shows the API-price estimate and the unpriced messages in a plan provider\'s detail', () => {
    render(<TokenUsage data={data} />);
    fireEvent.click(screen.getByRole('button', { name: 'Claude Code, on a plan, 382.8M tokens' }));
    expect(screen.getByText('Billing').nextElementSibling).toHaveTextContent('Plan');
    expect(screen.getByText('At API prices').nextElementSibling).toHaveTextContent('$287.17 estimate');
    expect(screen.getByText('Cache writes').nextElementSibling).toHaveTextContent('20.8M tokens');
  });

  it('draws shares of the per-token spend only, one meter per billed provider', () => {
    render(<TokenUsage data={data} />);
    expect(screen.getByRole('button', { name: 'OpenRouter, $2.50' })).toHaveTextContent('$2.50');
    expect(screen.getByRole('meter', { name: 'OpenRouter share of spend' })).toHaveAttribute('aria-valuenow', '71');
    expect(screen.getByRole('meter', { name: 'Anthropic share of spend' })).toHaveAttribute('aria-valuenow', '29');
    expect(screen.queryByRole('meter', { name: 'Claude Code share of spend' })).toBeNull();
  });

  it('hides the share meter when only one provider is billed', () => {
    render(<TokenUsage data={{ ...data, entries: [data.entries![2]] }} />);
    expect(screen.queryByRole('meter')).toBeNull();
  });

  it('marks a provider with errors with a red lamp (the transcript scan counts them per provider)', () => {
    const files: TokenData = {
      ...data,
      source: 'files',
      range: 'all',
      entries: [{ source: 'anthropic', cost: 2.5, billing: 'per-token', messageCount: 310, inputTokens: 200_000, outputTokens: 40_000, errorCount: 3 }],
    };
    render(<TokenUsage data={files} />);
    const row = screen.getByRole('button', { name: 'Anthropic, $2.50, 3 errors' });
    expect(row.querySelector('.lamp')).toHaveAttribute('data-state', 'error');
    fireEvent.click(row);
    expect(screen.getByText('Errors').nextElementSibling).toHaveTextContent('3');
    expect(screen.getByText('Per message').nextElementSibling).toHaveTextContent('$0.0081');
  });

  it('leads with the plan windows, open without a click, ahead of the provider rows', () => {
    limits.codexLimits = {
      available: true,
      source: 'gateway',
      plan: 'plus',
      windows: [
        { label: '5h', used_percent: 84, left_percent: 16, resets_at_epoch: Date.now() + 2 * 3_600_000 + 10_000 },
        { label: 'Week', used_percent: 12, left_percent: 88, resets_at_epoch: Date.now() + 3 * 86_400_000 },
      ],
    };
    limits.codexLastChecked = Date.now();
    const { container } = render(<TokenUsage data={data} />);

    const openai = screen.getByRole('region', { name: 'OpenAI plan limits' });
    expect(openai).toHaveTextContent('Plus');
    expect(screen.getByRole('meter', { name: '5 hour window used' })).toHaveAttribute('aria-valuenow', '84');
    expect(screen.getByRole('meter', { name: 'Weekly used' })).toHaveAttribute('aria-valuenow', '12');
    expect(screen.getByText('84%')).toHaveClass('text-operator-text');
    expect(screen.getByText('high')).toHaveClass('text-operator-text');
    expect(screen.getByText('12%')).toHaveClass('text-foreground');
    expect(screen.getByText(/^resets (tomorrow )?at \d\d:\d\d$/)).toBeInTheDocument();
    expect(screen.getAllByText(/^resets/)).toHaveLength(2);
    // A fresh reading carries no checked time.
    expect(screen.queryByText(/^read /)).toBeNull();

    // The limits come before the usage rows in the panel.
    const firstRow = screen.getByRole('button', { name: 'Claude Code, on a plan, 382.8M tokens' });
    expect(openai.compareDocumentPosition(firstRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Opening a provider row shows its counts, not the windows again.
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI, on a plan, 6.3M tokens' }));
    expect(screen.getAllByRole('meter', { name: '5 hour window used' })).toHaveLength(1);
    expect(container.querySelectorAll('section')).toHaveLength(1);
  });

  it('shows both plans, Claude first, and names a window at its limit', () => {
    limits.claudeLimits = {
      available: true,
      source: 'gateway',
      plan: 'Max (20x)',
      windows: [
        { label: '5h', used_percent: 100, left_percent: 0, resets_at_epoch: Date.now() + 40 * 60_000 },
        { label: 'Sonnet', used_percent: 3, left_percent: 97, resets_at_epoch: null },
      ],
    };
    limits.codexLimits = { available: true, source: 'gateway', plan: 'plus', windows: [{ label: 'Week', used_percent: 96, left_percent: 4, resets_at_epoch: null }] };
    limits.claudeLastChecked = Date.now();
    limits.codexLastChecked = Date.now();
    render(<TokenUsage data={data} />);

    const sections = screen.getAllByRole('region');
    expect(sections.map((s) => s.getAttribute('aria-label'))).toEqual(['Claude plan limits', 'OpenAI plan limits']);
    expect(sections[0]).toHaveTextContent('Max (20x)');
    expect(screen.getByText('used up')).toHaveClass('text-red-text');
    expect(screen.getByText(/^resets at \d\d:\d\d, in 40 minutes$/)).toBeInTheDocument();
    expect(screen.getByText('nearly used up')).toHaveClass('text-red-text');
    expect(screen.getByRole('meter', { name: 'Sonnet used' })).toHaveAttribute('aria-valuenow', '3');
  });

  it('says a reset is under way only just after its time, and only that the time passed on a held-over reading', () => {
    limits.codexLimits = {
      available: true,
      source: 'gateway',
      plan: 'plus',
      windows: [
        { label: '5h', used_percent: 40, left_percent: 60, resets_at_epoch: Date.now() - 30_000 },
        { label: 'Week', used_percent: 12, left_percent: 88, resets_at_epoch: Date.now() - 3_600_000 },
      ],
    };
    limits.codexLastChecked = Date.now();
    render(<TokenUsage data={data} />);
    expect(screen.getByText('resetting now')).toBeInTheDocument();
    expect(screen.getByText('should have reset by now')).toBeInTheDocument();
  });

  it('says how old the last report is while a new one is read, and its range once it is in', () => {
    const { rerender } = render(<TokenUsage data={{ ...data, updatedAt: Date.now() - 3 * 3_600_000 }} />);
    expect(screen.getByText(/OpenClaw estimates it, read (yesterday )?at \d\d:\d\d$/)).toBeInTheDocument();
    rerender(<TokenUsage data={{ ...data, updatedAt: Date.now() }} />);
    expect(screen.getByText(/OpenClaw estimates it, last 30 days/)).toBeInTheDocument();
  });

  it('says how old a held-over reading is', () => {
    limits.claudeLimits = { available: true, source: 'gateway', plan: null, windows: [{ label: '5h', used_percent: 10, left_percent: 90, resets_at_epoch: null }] };
    limits.claudeLastChecked = Date.now() - 5 * 60_000;
    render(<TokenUsage data={data} />);
    expect(screen.getByText(/^read at \d\d:\d\d, 5 minutes ago$/)).toBeInTheDocument();
  });

  it('says why plan limits are unavailable when a source failed, and leaves out a plan with no source', () => {
    limits.claudeLimits = { available: false, reason: 'error', error: 'Claude Code has not finished its first-run setup. Run claude once as the user that runs Nerve, then check again.' };
    limits.codexLimits = { available: false, reason: 'no-source', error: 'No Codex data found' };
    render(<TokenUsage data={data} />);

    expect(screen.getByRole('region', { name: 'Claude plan limits' })).toHaveTextContent(/first-run setup/);
    expect(screen.queryByRole('region', { name: 'OpenAI plan limits' })).toBeNull();
    expect(screen.queryByText('No Codex data found')).toBeNull();
  });

  it('hides the section when no plan has a source', () => {
    limits.claudeLimits = { available: false, reason: 'no-source' };
    limits.codexLimits = { available: false, reason: 'no-source' };
    render(<TokenUsage data={data} />);
    expect(screen.queryByRole('region')).toBeNull();
    expect(screen.queryByText(/plan limits/i)).toBeNull();
  });

  it('says it is checking while the limits load', () => {
    render(<TokenUsage data={data} />);
    expect(screen.getByText('Reading the limits of your plans')).toBeInTheDocument();
  });

  it('sums the fleet in the footer, with the error count, and names an empty range', () => {
    const { unmount } = render(<TokenUsage data={data} />);
    expect(screen.getByText('1.2M')).toBeInTheDocument();
    expect(screen.getByText('2,310')).toBeInTheDocument();
    expect(screen.getByText('errors')).toHaveTextContent('3 errors');
    unmount();

    render(<TokenUsage data={{ entries: [], range: '7d' }} />);
    expect(screen.getByText('Nothing was used in this time.')).toBeInTheDocument();
  });

  it('shows the plan windows in a range with no usage', () => {
    limits.codexLimits = {
      available: true,
      source: 'gateway',
      plan: 'plus',
      windows: [
        { label: '5h', used_percent: 20, left_percent: 80, resets_at_epoch: Date.now() + 2 * 3_600_000 },
        { label: 'Week', used_percent: 12, left_percent: 88, resets_at_epoch: Date.now() + 3 * 86_400_000 },
      ],
    };
    limits.claudeLimits = {
      available: true,
      source: 'gateway',
      plan: 'Max (20x)',
      windows: [{ label: '5h', used_percent: 41, left_percent: 59, resets_at_epoch: Date.now() + 3_600_000 }],
    };
    limits.codexLastChecked = Date.now();
    limits.claudeLastChecked = Date.now();
    render(<TokenUsage data={{ entries: [], range: 'today', totalCost: 0 }} />);

    expect(screen.getByText('Nothing was used in this time.')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'OpenAI plan limits' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Claude plan limits' })).toBeInTheDocument();
    expect(screen.getAllByRole('meter', { name: '5 hour window used' })).toHaveLength(2);
    expect(screen.getByRole('meter', { name: 'Weekly used' })).toHaveAttribute('aria-valuenow', '12');
  });

  it('marks totals incomplete while OpenClaw refreshes and when messages have no price', () => {
    const { rerender } = render(<TokenUsage data={{ ...data, incomplete: true, cacheStatus: 'refreshing' }} />);
    expect(screen.getByText(/The totals may be too low: OpenClaw is still counting\./)).toBeInTheDocument();

    rerender(<TokenUsage data={{ ...data, incomplete: true, cacheStatus: 'fresh', missingCostEntries: 46 }} />);
    expect(screen.getByText(/46 messages have no price and count as \$0\./)).toBeInTheDocument();

    rerender(<TokenUsage data={{ ...data, incomplete: true, cacheStatus: 'refreshing', missingCostEntries: 1 }} />);
    expect(screen.getByText(/still counting and 1 message has no price and counts as \$0\./)).toBeInTheDocument();

    rerender(<TokenUsage data={data} />);
    expect(screen.queryByText(/totals may be too low/)).toBeNull();
  });

  it('says what went wrong instead of an empty panel, and keeps a stale reading marked', () => {
    const { rerender } = render(<TokenUsage data={{ source: 'gateway', range: '30d', entries: [], totalCost: 0, error: 'Gateway connection not ready' }} />);
    expect(screen.getByRole('alert')).toHaveTextContent('The usage could not be read: Gateway connection not ready.');
    expect(screen.queryByText('Nothing was used in this time.')).toBeNull();
    // The failed read has no earlier one to show, so its empty total must not print as $0.00 spent.
    expect(screen.queryByText('$0.00')).toBeNull();
    expect(screen.queryByText(/OpenClaw estimates/)).toBeNull();

    rerender(<TokenUsage data={{ ...data, stale: true, error: 'Gateway RPC timeout' }} />);
    expect(screen.getByRole('alert')).toHaveTextContent('The usage could not be read: Gateway RPC timeout. These are the numbers of the last reading.');
    expect(screen.getByRole('button', { name: 'OpenRouter, $2.50' })).toBeInTheDocument();
    // A stale reading keeps its total, marked by the alert above it.
    expect(screen.getByText('$3.50')).toBeInTheDocument();
    expect(screen.getByText(/OpenClaw estimates it, last 30 days/)).toBeInTheDocument();
  });

  it('offers Today, 7 days and 30 days, with the current one pressed', () => {
    const onRangeChange = vi.fn();
    render(<TokenUsage data={data} range="30d" onRangeChange={onRangeChange} />);
    expect(screen.getByRole('radio', { name: '30 days' })).toBeChecked();
    expect(screen.getByRole('radio', { name: '7 days' })).not.toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: 'Today' }));
    expect(onRangeChange).toHaveBeenCalledWith('today');
  });

  it('leaves the range switch out when there is no range to change, as with the transcript scan', () => {
    const { rerender } = render(<TokenUsage data={data} />);
    expect(screen.queryByRole('radiogroup', { name: 'Date range' })).toBeNull();

    rerender(<TokenUsage data={{ ...data, source: 'files', range: 'all' }} onRangeChange={vi.fn()} />);
    expect(screen.queryByRole('radiogroup', { name: 'Date range' })).toBeNull();
    expect(screen.getByText(/OpenClaw estimates it, all time/)).toBeInTheDocument();
  });

  it('carries no emoji, glyph icons or tracked capitals', () => {
    const { container } = render(<TokenUsage data={data} onRangeChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'OpenRouter, $2.50' }));
    expect(container.textContent).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}◆▼↑↓]/u);
    expect(container.querySelector('.uppercase')).toBeNull();
    expect(container.querySelector('[class*="tracking-"]')).toBeNull();
  });
});
