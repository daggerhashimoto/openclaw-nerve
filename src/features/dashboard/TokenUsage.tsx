import { useState, useMemo, useEffect } from 'react';
import { ChevronRight } from 'lucide-react';
import './usage.css';
import type { TokenData, TokenEntry, TokenRange } from '@/types';
import { Choice } from '@/components/ui/Choice';
import { Lamp } from '@/components/ui/Lamp';
import { LoadingStatus } from '@/components/ui/LoadingStatus';
import { Meter, type MeterTone } from '@/components/ui/Meter';
import { fmtTokens } from '@/lib/formatting';
import { joinWords } from '@/lib/text/lists';
import { timeInWords } from '@/lib/timeWords';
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

/** A reset this recently passed is under way: the next reading, a minute off at most, brings the new window. */
const RESET_UNDER_WAY_MS = 120_000;

/** When a window resets, in words. A reset long past means the reading is held over, so it says only that. */
function resetPhrase(epochMs: number | null, now: number): string | undefined {
  if (epochMs === null) return undefined;
  const left = epochMs - now;
  if (left > 0) return `resets ${timeInWords(epochMs, now)}`;
  return left > -RESET_UNDER_WAY_MS ? 'resetting now' : 'should have reset by now';
}

/** The state a window is in, in words, or null at rest. */
function limitState(percent: number): string | null {
  if (percent >= 100) return 'used up';
  if (percent >= LIMIT_CRITICAL_PERCENT) return 'nearly used up';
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

/** Grey at rest. A limit that nears its end warms to orange, and turns red when it is about to bite. */
function limitTone(percent: number): MeterTone {
  if (percent >= LIMIT_CRITICAL_PERCENT) return 'red';
  if (percent >= LIMIT_WARNING_PERCENT) return 'operator';
  return 'ran';
}

const TONE_WORDS: Record<MeterTone, string> = { red: 'text-red-text', operator: 'text-operator-text', ran: '', info: '' };

// ── Plan limits ──────────────────────────────────────────────────────

/** A reading older than this is held over: refreshes failed, or the panel was closed since. */
const HELD_OVER_MS = 150_000;

interface LimitRowProps {
  label: string;
  usedPercent: number;
  resetsAt: number | null;
  now: number;
}

/** One quota window: its name, how much is used and in what state, when it starts over, and a line under them. */
function LimitRow({ label, usedPercent, resetsAt, now }: LimitRowProps) {
  const state = limitState(usedPercent);
  const reset = resetPhrase(resetsAt, now);
  const tone = limitTone(usedPercent);
  return (
    <div className="usage-limit">
      <div className="usage-line">
        <span>{label}</span>
        <span className={`type-mono ${TONE_WORDS[tone] || 'text-foreground'}`}>{Math.round(usedPercent)}%</span>
        {state && <span className={`type-small ${TONE_WORDS[tone]}`}>{state}</span>}
        {reset && (
          <span className="type-small ml-auto text-right">{reset}</span>
        )}
      </div>
      <Meter percent={usedPercent} tone={tone} label={`${label} used`} />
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
    <section aria-label={`${name} plan limits`} className="usage-plan">
      <div className="usage-line">
        <span className="type-card">{name}</span>
        {plan && <span className="type-small">{plan}</span>}
        {stale && lastChecked !== null && (
          <span className="type-small ml-auto">read {timeInWords(lastChecked, now)}</span>
        )}
      </div>
      {!limits.available && <p className="type-small">{limits.error ?? 'Its limits cannot be read.'}</p>}
      {limits.available && windows.length === 0 && <p className="type-small">It reported no limits.</p>}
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
    <div className="usage-plans">
      {shown.length === 0
        ? <p className="usage-plan type-small">Reading the limits of your plans</p>
        : shown.map((p) => <PlanLimits key={p.name} name={p.name} limits={p.limits} lastChecked={p.lastChecked} now={now} />)}
    </div>
  );
}

// ── Provider row ─────────────────────────────────────────────────────

interface ProviderRowProps {
  entry: TokenEntry;
  /** Spend across the providers billed per token, for the share meter; undefined hides the meter (one provider has no share). */
  spendTotal?: number;
}

/** A detail line: what it is, and the number. */
function Detail({ label, value, tone }: { label: string; value: string; tone?: 'error' }) {
  return (
    <>
      <dt className="type-small">{label}</dt>
      <dd className={`type-mono ${tone === 'error' ? 'text-red-text' : 'text-foreground'}`}>{value}</dd>
    </>
  );
}

function ProviderRow({ entry, spendTotal }: ProviderRowProps) {
  const [expanded, setExpanded] = useState(false);
  const name = providerName(entry.source);
  const errors = entry.errorCount || 0;
  const errorWords = errors > 0 ? `${errors} ${errors === 1 ? 'error' : 'errors'}` : '';
  const messages = entry.messageCount || 0;
  const onPlan = entry.billing === 'subscription';
  const perMessage = messages ? entry.cost / messages : 0;
  const totalTokens = entry.totalTokens ?? (entry.inputTokens || 0) + (entry.outputTokens || 0) + (entry.cacheReadTokens || 0);
  const unpriced = entry.missingCostEntries || 0;

  // A plan's spend is not billed, so its row leads with tokens and no dollar figure.
  const value = onPlan ? `${fmtTokens(totalTokens)} tokens` : fmtDollars(entry.cost);
  const accessibleName = onPlan
    ? `${name}, on a plan, ${value}${errorWords && `, ${errorWords}`}`
    : `${name}, ${value}${errorWords && `, ${errorWords}`}`;

  return (
    <div>
      <button
        type="button"
        onClick={() => setExpanded((open) => !open)}
        aria-expanded={expanded}
        aria-label={accessibleName}
        className="usage-row focus-inside"
      >
        <ChevronRight aria-hidden="true" />
        {errors > 0 && <Lamp state="error" label={errorWords} />}
        <span className="min-w-0 truncate">{name}</span>
        {!onPlan && spendTotal !== undefined && (
          <Meter percent={(entry.cost / spendTotal) * 100} tone="ran" label={`${name} share of spend`} className="min-w-0 flex-1" />
        )}
        <span className={`type-mono ml-auto shrink-0 ${onPlan ? '' : 'text-foreground'}`}>{value}</span>
      </button>

      {expanded && (
        <div className="usage-details">
          <dl>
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
    parts.push('OpenClaw is still counting');
  }
  const unpriced = data.missingCostEntries || 0;
  if (unpriced > 0) {
    parts.push(`${unpriced.toLocaleString('en-US')} ${unpriced === 1 ? 'message has no price and counts' : 'messages have no price and count'} as $0`);
  }
  return parts.length > 0 ? `The totals may be too low: ${joinWords(parts)}.` : null;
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
  const covers = readAt !== undefined && now - readAt > HELD_OVER_MS ? `read ${timeInWords(readAt, now)}` : rangePhrase(data?.range);
  // A failed read with no earlier one to show answers an empty report: its $0.00 would read as nothing spent.
  const showTotal = !totalUnreadable(data);
  // The gateway offers no usage report: the panel says so once, and shows no spend or ranges.
  const unavailable = isGatewayUnsupported(data);
  const showRanges = Boolean(onRangeChange) && data?.source !== 'files' && !unavailable;

  return (
    // Shrinks to the panel's height so only the rows scroll; on a short screen it keeps its full height and the panel scrolls it whole.
    <div className="usage [@media(max-height:520px)]:shrink-0">
      <div className="usage-head">
        <h2 className="type-title">Usage</h2>
        {data && showTotal && !unavailable && (
          <p className="type-small">
            <span className="type-mono text-foreground">{fmtDollars(totalCost)}</span> spent, as OpenClaw estimates it, {covers}
          </p>
        )}
      </div>

      <PlanLimitsSection plans={plans} />

      {showRanges && (
        <div className="usage-ranges">
          <Choice
            label="Date range"
            value={range}
            onChange={(next) => onRangeChange?.(next)}
            options={USAGE_RANGES.map(({ id, label }) => ({ value: id, label }))}
          />
        </div>
      )}

      {data?.error && !unavailable && (
        <p role="alert" className="usage-note type-small text-red-text">
          The usage could not be read: {data.error.replace(/\.$/, '')}.{data.stale ? ' These are the numbers of the last reading.' : ''}
        </p>
      )}
      {note && <p className="usage-note type-small text-operator-text">{note}</p>}

      <div className="usage-list">
        {unavailable ? (
          <GatewayUnavailable what="usage" className="text-left" />
        ) : !data ? (
          <LoadingStatus label="Loading usage" />
        ) : entries.length === 0 ? (
          !data.error && (
            <p className="usage-note type-small">{data.range === 'all' ? 'Nothing was used yet.' : 'Nothing was used in this time.'}</p>
          )
        ) : (
          <>
            {entries.map((entry) => (
              <ProviderRow
                key={entry.source}
                entry={entry}
                spendTotal={billed.length > 1 && spendTotal > 0 ? spendTotal : undefined}
              />
            ))}
            {planEstimate > 0 && (
              <p className="usage-note type-small">
                What runs on a plan would have cost about <span className="type-mono text-foreground">{fmtDollars(planEstimate)}</span> at
                API prices. Nobody bills it, and it is not in the total above.
              </p>
            )}
          </>
        )}
      </div>

      {data && entries.length > 0 && (
        <div className="usage-foot type-mono">
          <span><b>{fmtTokens(totalInput)}</b> in</span>
          <span><b>{fmtTokens(totalOutput)}</b> out</span>
          {totalMessages > 0 && <span><b>{totalMessages.toLocaleString('en-US')}</b> messages</span>}
          {totalErrors > 0 && <span><b className="text-red-text">{totalErrors.toLocaleString('en-US')}</b> {totalErrors === 1 ? 'error' : 'errors'}</span>}
        </div>
      )}
    </div>
  );
}
