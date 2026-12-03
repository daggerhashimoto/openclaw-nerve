import { useState, useMemo, useEffect } from 'react';
import { ChevronRight } from 'lucide-react';
import type { TokenData, TokenEntry, TokenRange } from '@/types';
import { Pane } from '@/components/ui/Pane';
import { fmtTokens } from '@/lib/formatting';
import { useLimits } from './useLimits';
import type { ProviderLimits } from './useLimits';
import {
  LIMIT_CRITICAL_PERCENT,
  LIMIT_WARNING_PERCENT,
  USAGE_RANGES,
  fmtDollars,
  planName,
  providerName,
  rangePhrase,
  totalUnreadable,
  windowLabel,
} from './usageWords';

// ── Times ────────────────────────────────────────────────────────────

function formatResetTime(tsMs: number, opts: { withDate?: boolean } = {}): string {
  const d = new Date(tsMs);
  if (opts.withDate) {
    return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
  }
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function formatTimeAgo(tsMs: number): string {
  const seconds = Math.floor((Date.now() - tsMs) / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.floor(minutes / 60)}h ago`;
}

/** Re-render periodically so "checked 3m ago" stays honest while the panel is open. */
function useTick(intervalMs: number) {
  const [, tick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => tick((n) => n + 1), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
}

// ── Meter ────────────────────────────────────────────────────────────

/**
 * A thin track with a fill, the status bar's context meter idiom. Neutral by
 * default; a limit nearing exhaustion warms to Cantaloupe (the operator should
 * act) and turns Signal Red when it is about to bite. The readout says the same.
 */
function Meter({ percent, label, warn = false }: { percent: number; label: string; warn?: boolean }) {
  const clamped = Math.min(100, Math.max(0, percent));
  const critical = warn && clamped >= LIMIT_CRITICAL_PERCENT;
  const warning = warn && !critical && clamped >= LIMIT_WARNING_PERCENT;
  const fill = critical ? 'bg-destructive' : warning ? 'bg-operator' : 'bg-muted-foreground';
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped)}
      className="h-[2px] min-w-0 flex-1 overflow-hidden rounded-[1px] bg-border"
    >
      <div className={`h-full transition-[width,background-color] duration-[120ms] ${fill}`} style={{ width: `${clamped}%` }} />
    </div>
  );
}

function readoutClass(percent: number): string {
  if (percent >= LIMIT_CRITICAL_PERCENT) return 'text-destructive';
  if (percent >= LIMIT_WARNING_PERCENT) return 'text-operator-text';
  return 'text-foreground';
}

// ── Plan limits ──────────────────────────────────────────────────────

interface LimitRowProps {
  label: string;
  usedPercent: number;
  resetText?: string;
}

function LimitRow({ label, usedPercent, resetText }: LimitRowProps) {
  return (
    <div className="grid grid-cols-[6.4rem_1fr_auto] items-center gap-3 py-1 text-[0.8rem]">
      <span className="text-muted-foreground">{label}</span>
      <Meter percent={usedPercent} label={`${label} used`} warn />
      <span className="font-mono tabular text-right">
        <span className={readoutClass(usedPercent)}>{Math.round(usedPercent)}% used</span>
        {resetText && <span className="text-muted-foreground">, resets {resetText}</span>}
      </span>
    </div>
  );
}

/** A reset more than a day out names its date; a nearer one is a time of day. */
function resetText(epochMs: number | null): string | undefined {
  if (epochMs === null) return undefined;
  return formatResetTime(epochMs, { withDate: epochMs - Date.now() > 18 * 3_600_000 });
}

interface LimitsSectionProps {
  limits: ProviderLimits | null;
  lastChecked: number | null;
  /** Whose plan this is, when the section stands on its own and no provider row says so. */
  name?: string;
}

/**
 * The plan limits of one provider: a heading row, then one meter row per window.
 * A host with no source for them hides the section; a source that failed says why.
 */
function LimitsSection({ limits, lastChecked, name }: LimitsSectionProps) {
  useTick(10_000);
  if (limits && !limits.available && limits.reason === 'no-source') return null;

  const loading = limits === null;
  const windows = limits?.available ? limits.windows ?? [] : [];
  const plan = limits?.plan ? planName(limits.plan) : null;
  const heading = name ? `${name} plan limits${plan ? ` (${plan})` : ''}` : plan ? `Plan limits (${plan})` : 'Plan limits';

  return (
    <div className="mt-1 border-t border-border pt-1.5">
      <div className="flex items-baseline justify-between gap-3 text-[0.8rem]">
        <span className="font-medium text-foreground">{heading}</span>
        {loading ? (
          <span className="text-muted-foreground">Checking</span>
        ) : limits.available && lastChecked ? (
          <span className="font-mono tabular text-muted-foreground">checked {formatTimeAgo(lastChecked)}</span>
        ) : null}
      </div>
      {limits && !limits.available && (
        <p className="m-0 py-1 text-[0.8rem] text-muted-foreground">{limits.error ?? 'Unavailable'}</p>
      )}
      {windows.map((w) => (
        <LimitRow key={w.label} label={windowLabel(w.label)} usedPercent={w.used_percent} resetText={resetText(w.resets_at_epoch)} />
      ))}
    </div>
  );
}

// ── Provider row ─────────────────────────────────────────────────────

/** Provider ids that share one plan, best owner of its limits first. */
const CODEX_IDS = ['openai-codex', 'openai', 'codex'];
const CLAUDE_IDS = ['claude-cli', 'anthropic'];

/** The one listed provider that carries a plan's limits, so a plan seen under two ids shows them once. */
function limitsOwner(entries: TokenEntry[], ids: string[]): string | null {
  return ids.find((id) => entries.some((e) => e.source === id)) ?? null;
}

interface ProviderRowProps {
  entry: TokenEntry;
  /** Spend across the providers billed per token, for the share meter; undefined hides the meter (one provider has no share). */
  spendTotal?: number;
  /** The plan limits this row carries, when it is the owner of a plan. */
  limits?: { limits: ProviderLimits | null; lastChecked: number | null };
}

/** A detail line: label in Slate, value in mono. */
function Detail({ label, value, tone }: { label: string; value: string; tone?: 'error' }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={`m-0 font-mono tabular ${tone === 'error' ? 'text-destructive' : 'text-foreground'}`}>{value}</dd>
    </>
  );
}

function ProviderRow({ entry, spendTotal, limits }: ProviderRowProps) {
  const [expanded, setExpanded] = useState(false);
  const name = providerName(entry.source);
  const errors = entry.errorCount || 0;
  const messages = entry.messageCount || 0;
  const onPlan = entry.billing === 'subscription';
  const perMessage = messages ? entry.cost / messages : 0;
  const totalTokens = entry.totalTokens ?? (entry.inputTokens || 0) + (entry.outputTokens || 0) + (entry.cacheReadTokens || 0);
  const unpriced = entry.missingCostEntries || 0;

  // A plan's spend is not billed, so its row leads with tokens and no dollar figure.
  const value = onPlan ? `${fmtTokens(totalTokens)} tokens` : fmtDollars(entry.cost);
  const accessibleName = onPlan
    ? `${name}, on a plan, ${value}${errors > 0 ? `, ${errors} errors` : ''}`
    : `${name}, ${value}${errors > 0 ? `, ${errors} errors` : ''}`;

  return (
    <div>
      <button
        type="button"
        onClick={() => setExpanded((open) => !open)}
        aria-expanded={expanded}
        aria-label={accessibleName}
        className="group flex min-h-[var(--row-unit)] w-full cursor-pointer items-center gap-2 rounded-[2px] border-0 bg-transparent px-3 text-left transition-colors duration-[120ms] hover:bg-raised focus-visible:bg-raised focus-visible:outline-none"
      >
        <ChevronRight
          size={14}
          aria-hidden="true"
          className={`shrink-0 text-muted-foreground transition-transform duration-[120ms] ${expanded ? 'rotate-90' : ''}`}
        />
        {errors > 0 && <Pane state="error" size="sm" label={`${errors} errors`} />}
        <span className="min-w-0 truncate text-[0.867rem] text-foreground">{name}</span>
        {!onPlan && spendTotal !== undefined && (
          <Meter percent={(entry.cost / spendTotal) * 100} label={`${name} share of spend`} />
        )}
        <span
          className={`ml-auto shrink-0 font-mono text-[0.867rem] tabular ${onPlan ? 'text-muted-foreground' : 'text-foreground'}`}
        >
          {value}
        </span>
      </button>

      {expanded && (
        <div className="pb-2 pl-[2.133rem] pr-3">
          <dl className="m-0 grid grid-cols-[6.4rem_1fr] gap-x-3 gap-y-0.5 text-[0.8rem]">
            <Detail label="Input" value={`${fmtTokens(entry.inputTokens || 0)} tokens`} />
            <Detail label="Output" value={`${fmtTokens(entry.outputTokens || 0)} tokens`} />
            {(entry.cacheReadTokens || 0) > 0 && (
              <Detail label="Cached" value={`${fmtTokens(entry.cacheReadTokens || 0)} tokens`} />
            )}
            {(entry.cacheWriteTokens || 0) > 0 && (
              <Detail label="Cache writes" value={`${fmtTokens(entry.cacheWriteTokens || 0)} tokens`} />
            )}
            <Detail label="Messages" value={messages.toLocaleString('en-US')} />
            {onPlan ? (
              <>
                <Detail label="Billing" value="Plan" />
                <Detail label="At API prices" value={`${fmtDollars(entry.cost)} estimate`} />
              </>
            ) : (
              messages > 0 && <Detail label="Per message" value={fmtDollars(perMessage, 4)} />
            )}
            {!onPlan && unpriced > 0 && <Detail label="No price" value={`${unpriced.toLocaleString('en-US')} messages`} />}
            {errors > 0 && <Detail label="Errors" value={errors.toLocaleString('en-US')} tone="error" />}
          </dl>
          {limits && <LimitsSection limits={limits.limits} lastChecked={limits.lastChecked} />}
        </div>
      )}
    </div>
  );
}

// ── Panel ────────────────────────────────────────────────────────────

/** Why the totals may be short, in one sentence, or null when they are whole. */
function incompleteNote(data: TokenData): string | null {
  if (!data.incomplete) return null;
  const parts: string[] = [];
  if (data.cacheStatus && data.cacheStatus !== 'fresh') {
    parts.push('OpenClaw is still refreshing its usage cache');
  }
  const unpriced = data.missingCostEntries || 0;
  if (unpriced > 0) {
    parts.push(`${unpriced.toLocaleString('en-US')} ${unpriced === 1 ? 'message has' : 'messages have'} no price and count as $0`);
  }
  return parts.length > 0 ? `Totals may be short: ${parts.join('; ')}.` : null;
}

interface TokenUsageProps {
  data: TokenData | null;
  /** The range `data` covers. */
  range?: TokenRange;
  /** Without this the range switch is left out. */
  onRangeChange?: (range: TokenRange) => void;
}

/**
 * The usage panel: what the fleet has spent, by provider, with each
 * provider's token counts and plan limits one click away. Spend is OpenClaw's
 * estimate and counts only what is billed per token; a provider on a plan shows
 * tokens, with its API-price estimate in the detail. Sentence case, numbers in
 * mono, no decoration.
 */
export function TokenUsage({ data, range = '30d', onRangeChange }: TokenUsageProps) {
  const entries = useMemo(
    () =>
      (data?.entries || []).filter(
        (e) => e.cost > 0 || (e.messageCount || 0) > 0 || (e.errorCount || 0) > 0 || (e.totalTokens || 0) > 0,
      ),
    [data?.entries],
  );
  const billed = useMemo(() => entries.filter((e) => e.billing !== 'subscription'), [entries]);
  const spendTotal = useMemo(() => billed.reduce((sum, e) => sum + e.cost, 0), [billed]);
  const { codexLimits, claudeLimits, codexLastChecked, claudeLastChecked } = useLimits();
  const codexOwner = limitsOwner(entries, CODEX_IDS);
  const claudeOwner = limitsOwner(entries, CLAUDE_IDS);
  // A plan with windows to show but no usage row in this range (Today, early in the day) has no row to open
  // them from, so they stand on their own. A plan that has a row keeps them there, once.
  const standalonePlans = [
    { name: 'OpenAI', owner: codexOwner, limits: codexLimits, lastChecked: codexLastChecked },
    { name: 'Claude', owner: claudeOwner, limits: claudeLimits, lastChecked: claudeLastChecked },
  ].filter((plan) => plan.owner === null && plan.limits?.available && (plan.limits.windows?.length ?? 0) > 0);

  const totalCost = data?.totalCost ?? 0;
  const totalInput = data?.totalInput || 0;
  const totalOutput = data?.totalOutput || 0;
  const totalMessages = data?.totalMessages ?? 0;
  const totalErrors = data?.totalErrors ?? 0;
  const planEstimate = data?.subscriptionEstimate ?? 0;
  const note = data ? incompleteNote(data) : null;
  // A failed read with no earlier one to show answers an empty report: its $0.00 would read as nothing spent.
  const showTotal = !totalUnreadable(data);
  const showRanges = Boolean(onRangeChange) && data?.source !== 'files';

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="panel-header pr-3">
        <span className="panel-label">Usage</span>
        {data && showTotal && (
          <span className="ml-auto text-[0.867rem]">
            <span className="font-mono tabular text-foreground">{fmtDollars(totalCost)}</span>
            <span className="text-muted-foreground"> est. spend, {rangePhrase(data.range)}</span>
          </span>
        )}
      </div>

      {showRanges && (
        <div role="group" aria-label="Date range" className="flex shrink-0 items-center gap-1 border-b border-border px-3 py-1">
          {USAGE_RANGES.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              aria-pressed={range === id}
              onClick={() => onRangeChange?.(id)}
              className={`h-6 cursor-pointer rounded-[3px] border-0 px-2 text-[0.8rem] transition-colors duration-[120ms] focus-visible:outline-none focus-visible:bg-raised ${
                range === id ? 'bg-raised text-foreground' : 'bg-transparent text-muted-foreground hover:bg-raised'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {data?.error && (
        <p role="alert" className="m-0 shrink-0 border-b border-border px-3 py-1.5 text-[0.8rem] text-destructive">
          {data.stale ? 'Showing the last reading. ' : ''}Usage could not be read: {data.error}
        </p>
      )}
      {note && <p className="m-0 shrink-0 border-b border-border px-3 py-1.5 text-[0.8rem] text-operator-text">{note}</p>}

      <div className="flex-1 overflow-y-auto">
        {!data ? (
          <div className="flex min-h-[var(--row-unit)] items-center px-3 text-[0.8rem] text-muted-foreground">Loading usage</div>
        ) : entries.length === 0 ? (
          !data.error && (
            <div className="flex min-h-[var(--row-unit)] items-center px-3 text-[0.8rem] text-muted-foreground">
              {data.range === 'all' ? 'No usage recorded yet.' : 'No usage recorded in this range.'}
            </div>
          )
        ) : (
          <div className="py-1">
            {entries.map((entry) => (
              <ProviderRow
                key={entry.source}
                entry={entry}
                spendTotal={billed.length > 1 && spendTotal > 0 ? spendTotal : undefined}
                limits={
                  entry.source === codexOwner
                    ? { limits: codexLimits, lastChecked: codexLastChecked }
                    : entry.source === claudeOwner
                      ? { limits: claudeLimits, lastChecked: claudeLastChecked }
                      : undefined
                }
              />
            ))}
            {planEstimate > 0 && (
              <p className="m-0 px-3 pb-1 pt-2 text-[0.8rem] text-muted-foreground">
                Providers on a plan would have cost about{' '}
                <span className="font-mono tabular text-foreground">{fmtDollars(planEstimate)}</span> at API prices. That is not billed
                and is not in the total above.
              </p>
            )}
          </div>
        )}
        {data && standalonePlans.length > 0 && (
          <div className="px-3 pb-2">
            {standalonePlans.map((plan) => (
              <LimitsSection key={plan.name} name={plan.name} limits={plan.limits} lastChecked={plan.lastChecked} />
            ))}
          </div>
        )}
      </div>

      {data && entries.length > 0 && (
        <div className="flex min-h-[var(--row-unit)] shrink-0 items-center gap-x-3 overflow-hidden whitespace-nowrap border-t border-border px-3 font-mono text-[0.8rem] tabular text-muted-foreground">
          <span><span className="text-foreground">{fmtTokens(totalInput)}</span> in</span>
          <span><span className="text-foreground">{fmtTokens(totalOutput)}</span> out</span>
          {totalMessages > 0 && (
            <span><span className="text-foreground">{totalMessages.toLocaleString('en-US')}</span> messages</span>
          )}
          {totalErrors > 0 && (
            <span><span className="text-destructive">{totalErrors.toLocaleString('en-US')}</span> errors</span>
          )}
        </div>
      )}
    </div>
  );
}
