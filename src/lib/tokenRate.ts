/**
 * How fast a writing agent's token count grows, as a level from 0 to 1 for the live pane's pill.
 *
 * Nerve has no per-token event, and the gateway moves a session's token total only when a turn ends.
 * While an agent writes, the count is the session's total plus the tokens its chat text has added,
 * which the session context estimates and reports about twice a second. The level is read from the
 * growth between two reports and held, then eased down while the count stands still. Pure and cheap:
 * the pane writes one CSS variable per report.
 */

/** About four characters of prose to a token: how the text of a stream stands in for its token count. */
export const CHARS_PER_TOKEN = 4;

/**
 * A pill never narrows past this: a quiet stream still reads as a 10x6 pill, clearly apart from the
 * 8x8 thinking square. The pill then stretches from 10px toward 14px with the rate (index.css).
 */
export const RATE_FLOOR = 0.5;

/** Tokens per second that fill the pill. */
const RATE_FULL = 60;

/** Reports closer together than this are read as one burst, so a short gap cannot read as a huge rate. */
const MIN_WINDOW_MS = 400;

/** Without an earlier report to measure against, assume this much time passed. */
const DEFAULT_WINDOW_MS = 1500;

/** The level after the token total grew by `added` over `elapsedMs`; `previous` is smoothed in. */
export function nextRateLevel(previous: number, added: number, elapsedMs?: number): number {
  if (!(added > 0)) return clampLevel(previous);
  const windowMs = Math.max(MIN_WINDOW_MS, elapsedMs ?? DEFAULT_WINDOW_MS);
  const instant = Math.min(1, added / (windowMs / 1000) / RATE_FULL);
  return clampLevel(previous * 0.4 + instant * 0.6);
}

/** The level one step later while the token total stands still: it eases toward the floor and lands on it. */
export function decayRateLevel(level: number): number {
  const above = clampLevel(level) - RATE_FLOOR;
  return above < 0.02 ? RATE_FLOOR : RATE_FLOOR + above * 0.7;
}

function clampLevel(level: number): number {
  if (!Number.isFinite(level)) return RATE_FLOOR;
  return Math.max(RATE_FLOOR, Math.min(1, level));
}
