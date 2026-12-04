import { useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import type { PaneActivity, PaneState } from '@/lib/paneState';
import { RATE_FLOOR, decayRateLevel, nextRateLevel } from '@/lib/tokenRate';

/**
 * The agents column's pane: the lit pane that also says what the work is. It is one element that
 * morphs and never cuts, set in a 14x14 slot (the pane's own 10x14 stays centred in it):
 *
 *   thinking   an 8x8 square that turns in quarter steps
 *   writing    a 6px pill, 10 to 14 wide, that stretches with the token rate and keeps a writing rhythm
 *   tool       a narrow bar whose gauge keeps filling while a call runs, and pops when the next call starts
 *   otherwise  the 10x14 pane: Cantaloupe waits on you, red failed, family hue when off
 *
 * Width and height ride two springs (index.css, .pane-morph) and only transform and opacity move.
 * Nothing here renders per frame: the activity, the call count and the token total are the only
 * inputs, and the token rate reaches the pill as one CSS variable per report.
 */
interface MorphPaneProps {
  state: PaneState;
  /** What the work is while the pane is live; null keeps the plain pane (cron rows have no granular status). */
  activity: PaneActivity | null;
  /** Tool calls started in this run, carried through the results and text between calls; each new call restarts the gauge, and every call after the first pops the bar. */
  toolSeq?: number;
  /** The session's token count, from whose growth the pill's stretch is read while it writes: its total plus what the run has streamed so far. */
  tokens: number;
  /** Accessible name for the state when no visible text says it. */
  label?: string;
  /** Identity hue of the agent family; shows in the glass while the pane is off. */
  hue?: string;
}

/** The pill widens for a while after the count grows, then eases back. */
const RATE_HOLD_MS = 1600;
const RATE_EASE_MS = 400;

export function MorphPane({ state, activity, toolSeq, tokens, label, hue }: MorphPaneProps) {
  const slotRef = useRef<HTMLSpanElement>(null);
  const shown = state === 'live' ? activity : null;
  const writing = shown === 'streaming';

  // The gauge restarts on every call; the bar pops on a call that follows an earlier one in the same run,
  // also when a result or some text came between (never on a run's first call, nor when the count resets).
  // Derived while rendering, so a call is one render and no effect has to catch up.
  const [seen, setSeen] = useState({ activity: shown, toolSeq });
  const [calls, setCalls] = useState(0);
  const [pops, setPops] = useState(0);
  if (seen.activity !== shown || seen.toolSeq !== toolSeq) {
    setSeen({ activity: shown, toolSeq });
    const before = seen.toolSeq ?? 0;
    if (seen.toolSeq !== toolSeq) setCalls((n) => n + 1);
    if (shown !== 'tool') {
      if (pops !== 0) setPops(0);
    } else if (before > 0 && (toolSeq ?? 0) > before) {
      setPops((n) => n + 1);
    }
  }

  // Token rate: one style write per report plus a few while it eases back; no state, no rAF.
  const rate = useRef({ active: false, tokens, at: 0, level: RATE_FLOOR, timer: 0 as ReturnType<typeof setTimeout> | 0 });
  useEffect(() => {
    const el = slotRef.current;
    const r = rate.current;
    if (!el) return;
    const stop = () => {
      if (r.timer) clearTimeout(r.timer);
      r.timer = 0;
    };
    if (!writing) {
      stop();
      r.active = false;
      r.level = RATE_FLOOR;
      r.tokens = tokens;
      el.style.removeProperty('--pane-rate');
      return;
    }
    const now = performance.now();
    if (!r.active) {
      r.active = true;
      r.level = RATE_FLOOR;
      r.tokens = tokens;
      r.at = now;
    } else if (tokens > r.tokens) {
      r.level = nextRateLevel(r.level, tokens - r.tokens, now - r.at);
      r.tokens = tokens;
      r.at = now;
      el.style.setProperty('--pane-rate', r.level.toFixed(3));
    } else {
      r.tokens = tokens;
    }
    stop();
    const ease = () => {
      r.level = decayRateLevel(r.level);
      el.style.setProperty('--pane-rate', r.level.toFixed(3));
      r.timer = r.level > RATE_FLOOR ? setTimeout(ease, RATE_EASE_MS) : 0;
    };
    if (r.level > RATE_FLOOR) r.timer = setTimeout(ease, RATE_HOLD_MS);
    return stop;
  }, [writing, tokens]);

  return (
    <span
      ref={slotRef}
      className="pane-morph"
      data-state={state}
      data-activity={shown ?? undefined}
      {...(label
        ? { role: 'img', 'aria-label': label, title: label }
        : { 'aria-hidden': true })}
    >
      <span className="pane-sx">
        <span className="pane-pop" data-pop={shown === 'tool' && pops > 0 ? (pops % 2 ? 'a' : 'b') : undefined}>
          <span className="pane-sy">
            <span className="pane-turn">
              <span
                className={cn('pane pane-body', hue && 'pane-hued')}
                style={hue ? ({ '--pane-hue': hue } as React.CSSProperties) : undefined}
                data-state={state}
              />
              <span className="pane-track">
                <span key={calls} className="pane-fill" />
              </span>
            </span>
          </span>
        </span>
      </span>
    </span>
  );
}
