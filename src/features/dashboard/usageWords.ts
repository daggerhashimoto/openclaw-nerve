/** Words and numbers for the usage panel, kept out of the component file so fast refresh stays whole. */

import type { TokenData, TokenRange } from '@/types';

/** Provider ids as the gateway reports them, in the product's own words. */
const PROVIDER_NAMES: Record<string, string> = {
  anthropic: 'Anthropic',
  'claude-cli': 'Claude Code',
  'opencode-go': 'OpenCode Go',
  openrouter: 'OpenRouter',
  'openai-codex': 'OpenAI Codex',
  openai: 'OpenAI',
  google: 'Google',
  gemini: 'Gemini',
};

export function providerName(source: string): string {
  return PROVIDER_NAMES[source] ?? source.charAt(0).toUpperCase() + source.slice(1).replace(/-/g, ' ');
}

/** Dollars with thousands separators and two decimals, the same shape the top bar prints. */
export function fmtDollars(n: number, digits = 2): string {
  return '$' + n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/**
 * Whether a usage read failed with no earlier reading to fall back on. Its totals are an empty report, so a
 * spend figure printed from it ($0.00) would read as nothing spent. A stale reading keeps its figure.
 */
export function totalUnreadable(data: Pick<TokenData, 'error' | 'stale'> | null | undefined): boolean {
  return Boolean(data?.error && !data.stale);
}

/** A rate limit the operator should start watching, and one that is about to bite. */
export const LIMIT_WARNING_PERCENT = 80;
export const LIMIT_CRITICAL_PERCENT = 95;

/** The date ranges the panel offers, in the order of its switch. */
export const USAGE_RANGES: ReadonlyArray<{ id: TokenRange; label: string }> = [
  { id: 'today', label: 'Today' },
  { id: '7d', label: '7 days' },
  { id: '30d', label: '30 days' },
];

/** A range as it reads after a figure: "est. spend, last 30 days". */
export function rangePhrase(range: TokenRange | 'all' | undefined): string {
  switch (range) {
    case 'today':
      return 'today';
    case '7d':
      return 'last 7 days';
    case '30d':
      return 'last 30 days';
    default:
      return 'all time';
  }
}

/** A plan window the way the panel names it: `5h` is the 5 hour window, `Week` is Weekly, anything else (a model) as given. */
export function windowLabel(label: string): string {
  if (/^5\s*-?\s*h/i.test(label)) return '5 hour window';
  if (/^(week|7\s*-?\s*d)/i.test(label)) return 'Weekly';
  return label;
}

/** `plus` as `Plus`; a plan already written with capitals (`Max (20x)`) as given. */
export function planName(plan: string): string {
  return plan === plan.toLowerCase() ? plan.charAt(0).toUpperCase() + plan.slice(1) : plan;
}
