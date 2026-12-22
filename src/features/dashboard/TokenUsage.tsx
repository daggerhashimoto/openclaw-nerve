import { LoadingStatus } from '@/components/ui/LoadingStatus';
import { useState, useMemo, useEffect } from 'react';
import { ChevronRight } from 'lucide-react';
import type { TokenData, TokenEntry, TokenRange } from '@/types';
import { Pane } from '@/components/ui/Pane';
import { fmtTokens } from '@/lib/formatting';
import { useLimits } from './useLimits';
import type { ProviderLimits } from './useLimits';
import { GatewayUnavailable } from '@/components/GatewayUnavailable';
import { isGatewayUnsupported } from '@/lib/gatewayPolicy';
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

function formatTimeAgo(tsMs: number, now: number): string {
  const seconds = Math.floor((now - tsMs) / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.floor(minutes / 60)}h ago`;
}

function fmtDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

/** A reset this recently passed is under way: the next reading, a minute off at most, brings the new window. */
const RESET_UNDER_WAY_MS = 120_000;

/** When a window resets: a countdown within the day, a date beyond it. A reset long past means the reading is held over, so it says only that. */
function resetPhrase(epochMs: number | null, now: number): string | undefined {
  if (epochMs === null) return undefined;
  const left = epochMs - now;
  if (left <= 0) return left > -RESET_UNDER_WAY_MS ? 'resetting now' : 'reset time passed';
  if (left < 18 * 3_600_000) return `resets in ${fmtDuration(left)}`;
  return `resets ${formatResetTime(epochMs, { withDate: true })}`;
}

/** The state a window is in, in words, or null at rest. */
function limitState(percent: number): string | null {
  if (percent >= 100) return 'limit reached';
  if (percent >= LIMIT_CRITICAL_PERCENT) return 'critical';
  if (percent >= LIMIT_WARNING_PERCENT) return 'high';
  return null;
}

/** The current time, refreshed periodically so countdowns and "last reading 3m ago" stay honest while the panel is open. */
function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

// ── Meter ────────────────────────────────────────────────────────────

/**
 * A track with a fill, the status bar's context meter idiom. Neutral by
 * default; a limit nearing exhaustion warms to Cantaloupe (the operator should
 * act) and turns Signal Red when it is about to bite. The readout says the same.
 * `bar` is the plan limit weight; `thin` is the share-of-spend hairline.
 */
function Meter({
  percent,
  label,
  warn = false,
  size = 'thin',
}: {
  percent: number;
  label: string;
  warn?: boolean;
  size?: 'thin' | 'bar';
}) {
  const clamped = Math.min(100, Math.max(0, percent));
  const critical = warn && clamped >= LIMIT_CRITICAL_PERCENT;
  const warning = warn && !critical && clamped >= LIMIT_WARNING_PERCENT;
  const fill = critical ? 'bg-destructive' : warning ? 'bg-operator' : 'bg-muted-foreground';
  const track = size === 'bar' ? 'h-[4px] w-full rounded-[2px]' : 'h-[2px] min-w-0 flex-1 rounded-[1px]';
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped)}
      className={`overflow-hidden bg-border ${track}`}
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

/** A reading older than this is held over: refreshes failed, or the panel was closed since. */
const HELD_OVER_MS = 150_000;

interface LimitRowProps {
  label: string;
  usedPercent: number;
  resetsAt: number | null;
  now: number;
}

/** One quota window: its name, how much is used and in what state, when it resets, and the meter under it. */
function LimitRow({ label, usedPercent, resetsAt, now }: LimitRowProps) {
  const state = limitState(usedPercent);
  const reset = resetPhrase(resetsAt, now);
  const tone = readoutClass(usedPercent);
  return (
    <div className="py-1">
      <div className="flex items-baseline gap-2 text-[0.867rem]">
        <span className="text-muted-foreground">{label}</span>
        <span className="font-mono tabular">
          <span className={`text-[1.067rem] ${tone}`}>{Math.round(usedPercent)}%</span>
          <span className="text-muted-foreground"> used</span>
        </span>
        {state && <span className={`text-[0.8rem] ${tone}`}>{state}</span>}
        {reset && (
          <span
            className="ml-auto shrink-0 font-mono text-[0.8rem] tabular text-muted-foreground"
            title={resetsAt !== null ? `Resets ${formatResetTime(resetsAt, { withDate: true })}` : undefined}
          >
            {reset}
          </span>
        )}
      </div>
      <div className="mt-1">
        <Meter percent={usedPercent} label={`${label} used`} warn size="bar" />
      </div>
    </div>
  );
}

interface PlanLimitsProps {
  name: string;
  limits: ProviderLimits;
  lastChecked: number | null;
  now: number;
}

/** One subscription's windows under its name and plan. A failed source says why. */
function PlanLimits({ name, limits, lastChecked, now }: PlanLimitsProps) {
  const windows = limits.available ? limits.windows ?? [] : [];
  const plan = limits.plan ? planName(limits.plan) : null;
  // The Default Chrome Rule: a fresh reading carries no checked time; a held-over one says how old it is.
  const stale = limits.available && lastChecked !== null && now - lastChecked > HELD_OVER_MS;

  return (
    <section aria-label={`${name} plan limits`} className="py-1">
      <div className="flex items-baseline gap-2 text-[0.867rem]">
        <span className="font-medium text-foreground">{name}</span>
        {plan && <span className="text-muted-foreground">{plan}</span>}
        {stale && lastChecked !== null && (
          <span className="ml-auto font-mono text-[0.8rem] tabular text-operator-text">last reading {formatTimeAgo(lastChecked, now)}</span>
        )}
      </div>
      {!limits.available && <p className="m-0 py-1 text-[0.8rem] text-muted-foreground">{limits.error ?? 'Unavailable'}</p>}
      {limits.available && windows.length === 0 && (
        <p className="m-0 py-1 text-[0.8rem] text-muted-foreground">No limit windows reported.</p>
      )}
      {windows.map((w) => (
        <LimitRow key={w.label} label={windowLabel(w.label)} usedPercent={w.used_percent} resetsAt={w.resets_at_epoch} now={now} />
      ))}
    </section>
  );
}

interface PlanLimitsSectionProps {
  plans: Array<{ name: string; limits: ProviderLimits | null; lastChecked: number | null }>;
}

/**
 * The subscription limits, first in the panel and outside the usage range: they
 * are what stops work. A plan this host has no source for is left out; when no
 * plan has one, the section is gone.
 */
function PlanLimitsSection({ plans }: PlanLimitsSectionProps) {
  const now = useNow(10_000);
  const shown = plans.filter(
    (p): p is { name: string; limits: ProviderLimits; lastChecked: number | null } =>
      p.limits !== null && !(!p.limits.available && p.limits.reason === 'no-source'),
  );
  const checking = plans.some((p) => p.limits === null);
  if (shown.length === 0 && !checking) return null;

  return (
    <div className="shrink-0 border-b border-border px-3 pb-1.5 pt-1">
      {shown.length === 0 ? (
        <p className="m-0 py-1 text-[0.8rem] text-muted-foreground">Checking plan limits</p>
      ) : (
        <div className="divide-y divide-border">
          {shown.map((p) => (
            <PlanLimits key={p.name} name={p.name} limits={p.limits} lastChecked={p.lastChecked} now={now} />
          ))}
        </div>
      )}
    </div>
  );
}

// ── Provider row ─────────────────────────────────────────────────────

interface ProviderRowProps {
  entry: TokenEntry;
  /** Spend across the providers billed per token, for the share meter; undefined hides the meter (one provider has no share). */
  spendTotal?: number;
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

function ProviderRow({ entry, spendTotal }: ProviderRowProps) {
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
 * The usage panel: the subscription limits first (5 hour and weekly windows per
 * plan, always open), then what the fleet has used, by provider, with each
 * provider's token and message counts one click away. Spend is OpenClaw's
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
  const plans = [
    { name: 'Claude', limits: claudeLimits, lastChecked: claudeLastChecked },
    { name: 'OpenAI', limits: codexLimits, lastChecked: codexLastChecked },
  ];

  const totalCost = data?.totalCost ?? 0;
  const totalInput = data?.totalInput || 0;
  const totalOutput = data?.totalOutput || 0;
  const totalMessages = data?.totalMessages ?? 0;
  const totalErrors = data?.totalErrors ?? 0;
  const planEstimate = data?.subscriptionEstimate ?? 0;
  const note = data ? incompleteNote(data) : null;
  const now = useNow(10_000);
  // The panel opens with the last report while a new one is read. An old one says its age where a fresh
  // one names its range; the switch below shows the range either way.
  const readAt = data?.updatedAt;
  const covers = readAt !== undefined && now - readAt > HELD_OVER_MS ? `read ${formatTimeAgo(readAt, now)}` : rangePhrase(data?.range);
  // A failed read with no earlier one to show answers an empty report: its $0.00 would read as nothing spent.
  const showTotal = !totalUnreadable(data);
  // The gateway offers no usage report: the panel says so once, and shows no spend or ranges.
  const unavailable = isGatewayUnsupported(data);
  const showRanges = Boolean(onRangeChange) && data?.source !== 'files' && !unavailable;

  return (
    // Shrinks to the panel's height so only the rows scroll; on a short screen it keeps its full height and the panel scrolls it whole.
    <div className="flex h-full min-h-0 flex-col [@media(max-height:520px)]:shrink-0">
      <div className="panel-header pr-3">
        <span className="panel-label">Usage</span>
        {data && showTotal && !unavailable && (
          <span className="ml-auto text-[0.867rem]">
            <span className="font-mono tabular text-foreground">{fmtDollars(totalCost)}</span>
            <span className="text-muted-foreground"> est. spend, {covers}</span>
          </span>
        )}
      </div>

      <PlanLimitsSection plans={plans} />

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

      {data?.error && !unavailable && (
        <p role="alert" className="m-0 shrink-0 border-b border-border px-3 py-1.5 text-[0.8rem] text-destructive">
          {data.stale ? 'Showing the last reading. ' : ''}Usage could not be read: {data.error}
        </p>
      )}
      {note && <p className="m-0 shrink-0 border-b border-border px-3 py-1.5 text-[0.8rem] text-operator-text">{note}</p>}

      <div className="flex-1 overflow-y-auto">
        {unavailable ? (
          <GatewayUnavailable what="usage" className="text-left" />
        ) : !data ? (
          <LoadingStatus label="Loading usage" />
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
