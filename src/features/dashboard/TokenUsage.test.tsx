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
    expect(screen.queryByText(/est\. spend/)).toBeNull();
  });

  it('puts the billed spend and its range in the header, labelled as an estimate', () => {
    render(<TokenUsage data={data} />);
    expect(screen.getByText('$3.50')).toBeInTheDocument();
    expect(screen.getByText(/est\. spend, last 30 days/)).toBeInTheDocument();
  });

  it('shows a provider on a plan with tokens, not dollars, and keeps its estimate out of the total', () => {
    render(<TokenUsage data={data} />);
    const claude = screen.getByRole('button', { name: 'Claude Code, on a plan, 382.8M tokens' });
    expect(claude).toHaveTextContent('382.8M tokens');
    expect(claude).not.toHaveTextContent('$');
    expect(claude.querySelector('[role="meter"]')).toBeNull();

    // The estimate is said once, outside the total, as an API-price figure that is not billed.
    expect(screen.getByText(/would have cost about/)).toHaveTextContent('$293.21');
    expect(screen.getByText(/not billed/)).toBeInTheDocument();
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

  it('marks a provider with errors with a red pane (the transcript scan counts them per provider)', () => {
    const files: TokenData = {
      ...data,
      source: 'files',
      range: 'all',
      entries: [{ source: 'anthropic', cost: 2.5, billing: 'per-token', messageCount: 310, inputTokens: 200_000, outputTokens: 40_000, errorCount: 3 }],
    };
    render(<TokenUsage data={files} />);
    const row = screen.getByRole('button', { name: 'Anthropic, $2.50, 3 errors' });
    expect(row.querySelector('.pane')).toHaveAttribute('data-state', 'error');
    fireEvent.click(row);
    expect(screen.getByText('Errors').nextElementSibling).toHaveTextContent('3');
    expect(screen.getByText('Per message').nextElementSibling).toHaveTextContent('$0.0081');
  });

  it('shows the plan windows the Gateway reports, once, under the provider that owns the plan', () => {
    limits.codexLimits = {
      available: true,
      source: 'gateway',
      plan: 'plus',
      windows: [
        { label: '5h', used_percent: 84, left_percent: 16, resets_at_epoch: Date.now() + 2 * 3_600_000 },
        { label: 'Week', used_percent: 12, left_percent: 88, resets_at_epoch: Date.now() + 3 * 86_400_000 },
      ],
    };
    limits.codexLastChecked = Date.now() - 3 * 60_000;
    render(<TokenUsage data={data} />);
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI, on a plan, 6.3M tokens' }));

    expect(screen.getByText('Plan limits (Plus)')).toBeInTheDocument();
    expect(screen.getByText('checked 3m ago')).toBeInTheDocument();
    expect(screen.getByRole('meter', { name: '5 hour window used' })).toHaveAttribute('aria-valuenow', '84');
    expect(screen.getByRole('meter', { name: 'Weekly used' })).toHaveAttribute('aria-valuenow', '12');
    expect(screen.getByText('84% used')).toHaveClass('text-operator-text');
    expect(screen.getByText('12% used')).toHaveClass('text-foreground');
    expect(screen.getAllByText(/resets/)).toHaveLength(2);
    // The Anthropic row does not also open with these windows.
    fireEvent.click(screen.getByRole('button', { name: 'Anthropic, $1.00' }));
    expect(screen.getAllByText('Plan limits (Plus)')).toHaveLength(1);
  });

  it('puts Claude windows under Claude Code when the Gateway or the CLI provides them', () => {
    limits.claudeLimits = {
      available: true,
      source: 'gateway',
      plan: 'Max (20x)',
      windows: [
        { label: '5h', used_percent: 41, left_percent: 59, resets_at_epoch: Date.now() + 3_600_000 },
        { label: 'Sonnet', used_percent: 3, left_percent: 97, resets_at_epoch: null },
      ],
    };
    limits.claudeLastChecked = Date.now();
    render(<TokenUsage data={data} />);
    fireEvent.click(screen.getByRole('button', { name: 'Claude Code, on a plan, 382.8M tokens' }));
    expect(screen.getByText('Plan limits (Max (20x))')).toBeInTheDocument();
    expect(screen.getByRole('meter', { name: 'Sonnet used' })).toHaveAttribute('aria-valuenow', '3');
  });

  it('says why plan limits are unavailable when a source failed, and hides the section when there is none', () => {
    limits.claudeLimits = { available: false, reason: 'error', error: 'Claude Code has not finished its first-run setup. Run claude once as the user that runs Nerve, then check again.' };
    limits.codexLimits = { available: false, reason: 'no-source', error: 'No Codex data found' };
    render(<TokenUsage data={data} />);

    fireEvent.click(screen.getByRole('button', { name: 'Claude Code, on a plan, 382.8M tokens' }));
    expect(screen.getByText(/first-run setup/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'OpenAI, on a plan, 6.3M tokens' }));
    expect(screen.queryByText('No Codex data found')).toBeNull();
    expect(screen.getAllByText(/Plan limits/)).toHaveLength(1);
  });

  it('says it is checking while the limits load', () => {
    render(<TokenUsage data={data} />);
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI, on a plan, 6.3M tokens' }));
    expect(screen.getByText('Checking')).toBeInTheDocument();
  });

  it('sums the fleet in the footer, with the error count, and names an empty range', () => {
    const { unmount } = render(<TokenUsage data={data} />);
    expect(screen.getByText('1.2M')).toBeInTheDocument();
    expect(screen.getByText('2,310')).toBeInTheDocument();
    expect(screen.getByText('errors')).toHaveTextContent('3 errors');
    unmount();

    render(<TokenUsage data={{ entries: [], range: '7d' }} />);
    expect(screen.getByText('No usage recorded in this range.')).toBeInTheDocument();
  });

  it('shows the plan windows in a range with no usage, where no provider row can carry them', () => {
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

    expect(screen.getByText('No usage recorded in this range.')).toBeInTheDocument();
    expect(screen.getByText('OpenAI plan limits (Plus)')).toBeInTheDocument();
    expect(screen.getByText('Claude plan limits (Max (20x))')).toBeInTheDocument();
    expect(screen.getAllByRole('meter', { name: '5 hour window used' })).toHaveLength(2);
    expect(screen.getByRole('meter', { name: 'Weekly used' })).toHaveAttribute('aria-valuenow', '12');
  });

  it('keeps a plan\'s windows under its provider row when there is one, and gives only the other plan its own section', () => {
    const window = { label: '5h', used_percent: 20, left_percent: 80, resets_at_epoch: null };
    limits.codexLimits = { available: true, source: 'gateway', plan: 'plus', windows: [window] };
    limits.claudeLimits = { available: true, source: 'gateway', plan: 'Max (20x)', windows: [window] };
    const onlyClaude: TokenData = { ...data, entries: data.entries.filter((e) => e.source === 'claude-cli') };
    render(<TokenUsage data={onlyClaude} />);

    // OpenAI has no row here, so its windows stand alone; Claude Code has one, so its windows wait inside it.
    expect(screen.getByText('OpenAI plan limits (Plus)')).toBeInTheDocument();
    expect(screen.queryByText(/Claude plan limits/)).toBeNull();
    expect(screen.getAllByRole('meter', { name: '5 hour window used' })).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Claude Code, on a plan, 382.8M tokens' }));
    expect(screen.getByText('Plan limits (Max (20x))')).toBeInTheDocument();
    expect(screen.getAllByRole('meter', { name: '5 hour window used' })).toHaveLength(2);
  });

  it('leaves out a plan whose limits are still loading, failed or have no source when no row carries them', () => {
    limits.codexLimits = { available: false, reason: 'error', error: 'The Gateway could not report plan limits: not connected' };
    render(<TokenUsage data={{ entries: [], range: 'today', totalCost: 0 }} />);

    expect(screen.getByText('No usage recorded in this range.')).toBeInTheDocument();
    expect(screen.queryByText(/plan limits/i)).toBeNull();
  });

  it('marks totals incomplete while OpenClaw refreshes and when messages have no price', () => {
    const { rerender } = render(<TokenUsage data={{ ...data, incomplete: true, cacheStatus: 'refreshing' }} />);
    expect(screen.getByText(/Totals may be short: OpenClaw is still refreshing its usage cache\./)).toBeInTheDocument();

    rerender(<TokenUsage data={{ ...data, incomplete: true, cacheStatus: 'fresh', missingCostEntries: 46 }} />);
    expect(screen.getByText(/46 messages have no price and count as \$0\./)).toBeInTheDocument();

    rerender(<TokenUsage data={{ ...data, incomplete: true, cacheStatus: 'refreshing', missingCostEntries: 1 }} />);
    expect(screen.getByText(/refreshing its usage cache; 1 message has no price/)).toBeInTheDocument();

    rerender(<TokenUsage data={data} />);
    expect(screen.queryByText(/Totals may be short/)).toBeNull();
  });

  it('says what went wrong instead of an empty panel, and keeps a stale reading marked', () => {
    const { rerender } = render(<TokenUsage data={{ source: 'gateway', range: '30d', entries: [], totalCost: 0, error: 'Gateway connection not ready' }} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Usage could not be read: Gateway connection not ready');
    expect(screen.queryByText('No usage recorded in this range.')).toBeNull();
    // The failed read has no earlier one to show, so its empty total must not print as $0.00 spent.
    expect(screen.queryByText('$0.00')).toBeNull();
    expect(screen.queryByText(/est\. spend/)).toBeNull();

    rerender(<TokenUsage data={{ ...data, stale: true, error: 'Gateway RPC timeout' }} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Showing the last reading. Usage could not be read: Gateway RPC timeout');
    expect(screen.getByRole('button', { name: 'OpenRouter, $2.50' })).toBeInTheDocument();
    // A stale reading keeps its total, marked by the alert above it.
    expect(screen.getByText('$3.50')).toBeInTheDocument();
    expect(screen.getByText(/est\. spend, last 30 days/)).toBeInTheDocument();
  });

  it('offers Today, 7 days and 30 days, with the current one pressed', () => {
    const onRangeChange = vi.fn();
    render(<TokenUsage data={data} range="30d" onRangeChange={onRangeChange} />);
    expect(screen.getByRole('button', { name: '30 days' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '7 days' })).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Today' }));
    expect(onRangeChange).toHaveBeenCalledWith('today');
  });

  it('leaves the range switch out when there is no range to change, as with the transcript scan', () => {
    const { rerender } = render(<TokenUsage data={data} />);
    expect(screen.queryByRole('group', { name: 'Date range' })).toBeNull();

    rerender(<TokenUsage data={{ ...data, source: 'files', range: 'all' }} onRangeChange={vi.fn()} />);
    expect(screen.queryByRole('group', { name: 'Date range' })).toBeNull();
    expect(screen.getByText(/est\. spend, all time/)).toBeInTheDocument();
  });

  it('carries no emoji, glyph icons or tracked capitals', () => {
    const { container } = render(<TokenUsage data={data} onRangeChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'OpenRouter, $2.50' }));
    expect(container.textContent).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}◆▼↑↓]/u);
    expect(container.querySelector('.uppercase')).toBeNull();
    expect(container.querySelector('[class*="tracking-"]')).toBeNull();
  });
});
