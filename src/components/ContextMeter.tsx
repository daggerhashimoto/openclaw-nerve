import { contextPercent, fmtK } from '@/lib/formatting';
import { CONTEXT_WARNING_THRESHOLD, CONTEXT_CRITICAL_THRESHOLD } from '@/lib/constants';

/** Props for {@link ContextMeter}. */
interface ContextMeterProps {
  /** Number of context tokens consumed so far. */
  used: number;
  /** Maximum context window size in tokens. */
  limit: number;
}

/**
 * How full the open chat's context is: a line and "24% of 200k". The line is blue, orange once the
 * window nears its limit and red when it is nearly full. The words and the tooltip say the same,
 * so color is never the only sign.
 */
export function ContextMeter({ used, limit }: ContextMeterProps) {
  const percent = Math.min(100, (used / limit) * 100);
  const roundedPercent = contextPercent(used, limit);
  if (roundedPercent == null) return null;

  const isWarning = percent >= CONTEXT_WARNING_THRESHOLD;
  const isCritical = percent >= CONTEXT_CRITICAL_THRESHOLD;

  const fillClass = isCritical ? 'bg-red' : isWarning ? 'bg-operator' : 'bg-info';
  const readoutClass = isCritical ? 'text-red-text' : isWarning ? 'text-operator-text' : '';

  const tooltipText = `Context: ${fmtK(used)} of ${fmtK(limit)} tokens (${roundedPercent}%)${
    isCritical
      ? '. Nearly full, consider starting a new session'
      : isWarning
      ? '. Approaching the context limit'
      : ''
  }`;

  return (
    <div
      className="flex shrink-0 cursor-default items-center gap-[0.6667rem]"
      role="meter"
      aria-label="Context"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={roundedPercent}
      aria-valuetext={tooltipText}
      title={tooltipText}
    >
      <span className="max-[480px]:sr-only">Context</span>
      <span className="context-line">
        <span className={fillClass} style={{ width: `${percent}%` }} />
      </span>
      <span className={`type-mono ${readoutClass}`}>
        {roundedPercent}% of {fmtK(limit)}
      </span>
    </div>
  );
}
