/**
 * Claude Code usage limits: the fallback for hosts whose Gateway reports no
 * Claude plan windows. Spawns the Claude CLI via node-pty, sends `/usage`, and
 * parses the output.
 *
 * The flow:
 *  1. Find the CLI (`CLAUDE_BIN`, the usual install folders, then a login shell)
 *     and check it finished its first-run setup. Neither step starts the CLI,
 *     so a missing or half-installed CLI fails at once with the reason.
 *  2. Spawn `claude` in a PTY (needed for its interactive TUI) in Nerve's own
 *     `claude-usage` folder, never a shared one such as `/tmp`
 *  3. Wait for the ready prompt (handling the workspace trust prompt for that
 *     folder, and stopping at once on a first-run or sign-in screen)
 *  4. Close any startup notice with Esc (never Enter, which would answer it),
 *     then send `/usage` + Enter
 *  5. Replay the output in a headless terminal and read the session and weekly
 *     windows off the rendered screen. Claude Code redraws only the cells that
 *     changed, so the raw stream skips letters already on screen
 *     ("Curr\x1b[8Gnt week"); only a screen model reads it whole.
 *
 * Exported {@link getClaudeUsage} returns raw usage data consumed by the
 * `/api/claude-code-limits` route, which normalises reset timestamps.
 * @module
 */

import * as nodePty from 'node-pty';
import xtermHeadless from '@xterm/headless';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import {
  claudeBinOverride,
  ensureClaudeUsageDir,
  findClaudeBin,
  findClaudeBinViaLoginShell,
  hasCompletedOnboarding,
} from '../lib/claude-cli.js';
import { ensureSpawnHelperExecutable } from '../lib/pty-spawn-helper.js';

// ── Types ────────────────────────────────────────────────────────────

interface RawLimitWindow {
  used_percent: number;
  left_percent: number;
  resets_at: string;
}

/** Why the CLI gave no limits, so the panel can say more than "unavailable". */
export type ClaudeUsageFailure =
  | 'not-installed'
  | 'first-run'
  | 'not-signed-in'
  | 'start-timeout'
  | 'no-data'
  | 'spawn-failed';

export interface RawClaudeLimits {
  available: boolean;
  session_limit?: RawLimitWindow | null;
  weekly_limit?: RawLimitWindow | null;
  error?: string;
  reason?: ClaudeUsageFailure;
}

const START_TIMEOUT_MS = 10_000;
const PTY_COLS = 200;
const PTY_ROWS = 50;

const FAILURE_MESSAGES: Record<Exclude<ClaudeUsageFailure, 'not-installed' | 'spawn-failed'>, string> = {
  'first-run': 'Claude Code has not finished its first-run setup. Run claude once as the user that runs Nerve, then check again.',
  'not-signed-in': 'Claude Code is not signed in. Run claude as the user that runs Nerve and sign in with /login.',
  'start-timeout': `Claude Code did not reach its prompt within ${START_TIMEOUT_MS / 1000} seconds.`,
  'no-data': 'Claude Code printed no plan usage. Plan limits need a full Claude login; a setup token or an API key may not show them.',
};

function failure(reason: Exclude<ClaudeUsageFailure, 'not-installed' | 'spawn-failed'>): RawClaudeLimits {
  return { available: false, reason, error: FAILURE_MESSAGES[reason] };
}

function notInstalled(): RawClaudeLimits {
  const override = claudeBinOverride();
  return {
    available: false,
    reason: 'not-installed',
    error: override
      ? `CLAUDE_BIN points to ${override}, which is not an executable file.`
      : 'Claude Code is not installed for the user that runs Nerve. Install it, or set CLAUDE_BIN to its path.',
  };
}

// ── Helpers ──────────────────────────────────────────────────────────

/** Strip ANSI/OSC/CSI escape sequences and carriage returns from PTY output. */
export function stripAnsi(s: string): string {
  return s
    // OSC sequences: ESC ] ... (terminated by BEL or ST)
    // eslint-disable-next-line no-control-regex
    .replace(/\x1B\].*?(?:\x07|\x1B\\)/g, '')
    // CSI vertical cursor movement (cursor down / cursor position) acts as a line break in Ink TUIs
    // eslint-disable-next-line no-control-regex
    .replace(/\x1B\[\d*(?:B|;\d*[Hf])/g, '\n')
    // CSI horizontal cursor movement (cursor forward / horizontal absolute) separates words in Ink TUIs
    // eslint-disable-next-line no-control-regex
    .replace(/\x1B\[\d*[CG]/g, ' ')
    // Remaining CSI sequences: ESC [ <params> <intermediates> <final byte>
    // eslint-disable-next-line no-control-regex
    .replace(/\x1B\[[\x30-\x3F]*[\x20-\x2F]*[\x40-\x7E]/g, '')
    // Other two-char escape sequences (e.g. ESC =, ESC >)
    // eslint-disable-next-line no-control-regex
    .replace(/\x1B[^[\]].?/g, '')
    // Carriage returns
    .replace(/\r/g, '');
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Replay PTY output in a headless terminal of the PTY's size and return the
 * screen (with scrollback) as plain lines, the way a person would see it.
 */
export async function renderScreen(raw: string, cols = PTY_COLS, rows = PTY_ROWS): Promise<string> {
  const term = new xtermHeadless.Terminal({ cols, rows, scrollback: 1000, convertEol: true, allowProposedApi: true });
  try {
    await new Promise<void>((resolve) => term.write(raw, resolve));
    const buffer = term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buffer.length; i++) lines.push(buffer.getLine(i)?.translateToString(true) ?? '');
    return lines.join('\n');
  } finally {
    term.dispose();
  }
}

/** A dialog waiting on a choice, such as a new-default notice at startup: it would take `/usage` as its answer. */
function hasStartupNotice(screen: string): boolean {
  return /enter to confirm/i.test(screen) && /esc to (?:close|cancel|dismiss|skip)/i.test(screen) && !hasTrustPrompt(screen);
}

/** The visible part of a rendered screen: its last rows. */
function visibleRows(screen: string, rows = PTY_ROWS): string {
  return screen.split('\n').slice(-rows).join('\n');
}

interface ScreenWindows {
  session: RawLimitWindow | null;
  weekly: RawLimitWindow | null;
}

/**
 * Read the windows off a rendered `/usage` screen. Each window is a heading
 * ("Current session", "Current week (all models)"), a bar with "N% used", and
 * "Resets <when>" on the next lines. The last reading on screen wins, since
 * scrollback can hold an earlier frame. A per-model week ("Sonnet only") is not
 * the weekly limit.
 */
export function parseUsageScreen(screen: string): ScreenWindows {
  const lines = screen.split('\n');
  const found: ScreenWindows = { session: null, weekly: null };
  for (let i = 0; i < lines.length; i++) {
    const heading = lines[i].match(/\bCurrent\s+(session|week)\b(?:\s*\(([^)]*)\))?/i);
    if (!heading) continue;
    const kind = heading[1].toLowerCase();
    const scope = heading[2]?.toLowerCase() ?? '';
    if (kind === 'week' && scope && !/all\s+models/.test(scope)) continue;
    let used: number | null = null;
    let resets = '';
    for (let j = i; j < Math.min(lines.length, i + 4); j++) {
      if (j > i && /\bCurrent\s+(session|week)\b/i.test(lines[j])) break;
      const usedMatch = lines[j].match(/(\d{1,3})%\s*used/i);
      if (usedMatch && used === null) used = parseInt(usedMatch[1], 10);
      const resetMatch = lines[j].match(/Resets\s+(.+?)\s*$/i);
      if (resetMatch && !resets) resets = resetMatch[1];
    }
    if (used === null) continue;
    const window = { used_percent: used, left_percent: 100 - used, resets_at: resets };
    if (kind === 'session') found.session = window;
    else found.weekly = window;
  }
  return found;
}

/**
 * Poll the buffer until `test` returns true, checking every `intervalMs`.
 * Returns true if matched, false on timeout.
 */
async function pollFor(
  getBuffer: () => string,
  test: (clean: string) => boolean,
  timeoutMs: number,
  intervalMs = 500,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (test(stripAnsi(getBuffer()))) return true;
    await sleep(intervalMs);
  }
  return false;
}

const TRUST_OPTION_CURSOR_RE =
  /[❯>]\s*(?:\d+\.\s*)?(?:no,?\s*exit|yes,?\s*(?:i\s*trust|trust\b|proceed))/gi;

/**
 * Check if the buffer contains Claude's ready prompt (❯ or >), ignoring trust menu cursors.
 *
 * While confirming the trust menu, a line-level redraw can emit its cursor before the
 * option label. `afterTrustPrompt` makes a trailing bare cursor count as a partial trust
 * redraw instead of the REPL prompt; the post-Enter buffer excludes the trust header, so
 * `hasTrustPrompt()` cannot be used to detect that case there.
 */
function hasReadyPrompt(clean: string, afterTrustPrompt = false): boolean {
  let withoutTrustCursor = clean.replace(TRUST_OPTION_CURSOR_RE, '');
  if (afterTrustPrompt) {
    // Reject a trailing cursor from an unfinished trust-option redraw whose label has not arrived yet
    withoutTrustCursor = withoutTrustCursor.replace(/[❯>]\s*$/, '');
  }
  // Claude shows ❯ (U+276F) or > when ready for input
  return withoutTrustCursor.includes('❯') || /^>\s*$/m.test(withoutTrustCursor);
}

/**
 * Check if the text ends with a bare prompt cursor.
 * A trust-menu line redraw can emit exactly this before its option label arrives, so the
 * post-trust wait accepts it only once the output stops changing.
 */
function endsWithBarePrompt(clean: string): boolean {
  return /[❯>]\s*$/.test(clean.replace(TRUST_OPTION_CURSOR_RE, ''));
}

/**
 * The first-run theme picker. Its `❯` selection cursor looks like the REPL
 * prompt, so it is checked before the ready prompt, never after.
 */
function hasFirstRunScreen(clean: string): boolean {
  return /choose the text style|let'?s get started|security notes/i.test(clean);
}

/** The sign-in screen the CLI shows when it has no usable login. */
function hasLoginScreen(clean: string): boolean {
  return /select login method|please run \/login|not logged in|invalid api key/i.test(clean);
}

/** Check if the buffer contains a workspace trust prompt */
function hasTrustPrompt(clean: string): boolean {
  const lower = clean.toLowerCase();
  return (
    lower.includes('trust this folder') ||
    lower.includes('quick safety check') ||
    lower.includes('accessing workspace')
  );
}

/** Check if the trust prompt's menu choices have been rendered with a selection cursor */
function hasTrustPromptChoice(clean: string): boolean {
  return /[❯>]\s*(?:\d+\.\s*)?(?:no|yes)\b/i.test(clean);
}

/**
 * Determine the key sequence needed to select and confirm the "Yes" option
 * on Claude Code's workspace trust prompt.
 *
 * Older Claude Code versions start with the cursor (`❯`) on "Yes, I trust this folder".
 * Claude Code 2.1.330+ starts with the cursor on "No, exit" above "Yes, I trust this folder".
 */
export function getTrustPromptKeys(clean: string): string[] {
  const noSelected = clean.match(/[❯>]\s*(?:\d+\.\s*)?no\b/i);
  if (!noSelected) {
    return ['\r'];
  }
  const yesOption = clean.match(/(?:^|\n|\s)(?:[❯>]\s*)?(?:\d+\.\s*)?yes\b/i);
  if (
    yesOption &&
    yesOption.index !== undefined &&
    noSelected.index !== undefined &&
    yesOption.index < noSelected.index
  ) {
    return ['\x1b[A', '\r'];
  }
  return ['\x1b[B', '\r'];
}

// ── Main ─────────────────────────────────────────────────────────────

let spawnHelperChecked = false;

export async function getClaudeUsage(): Promise<RawClaudeLimits> {
  // node-pty 1.1.0 installs its macOS spawn-helper without the execute bit;
  // without this every spawn below fails with "posix_spawnp failed".
  if (!spawnHelperChecked) {
    spawnHelperChecked = true;
    ensureSpawnHelperExecutable();
  }

  // Looking for the CLI and checking its first-run flag start nothing, so a
  // missing or never-started CLI is reported before any process exists.
  let claudeBin = findClaudeBin();
  if (!claudeBin && !claudeBinOverride()) claudeBin = await findClaudeBinViaLoginShell();
  if (!claudeBin) return notInstalled();
  if (!hasCompletedOnboarding()) return failure('first-run');

  let pty: nodePty.IPty | null = null;
  let buffer = '';

  try {
    // Under systemd or launchd the default PATH is minimal. The CLI's own folder
    // and ~/.local/bin go first, and so does the folder of the Node running
    // Nerve: an npm install of the CLI starts with `#!/usr/bin/env node`.
    const spawnEnv = { ...process.env } as Record<string, string>;
    const extraPath = [dirname(claudeBin), dirname(process.execPath), join(homedir(), '.local', 'bin')];
    const pathParts = (spawnEnv.PATH ?? '').split(delimiter).filter(Boolean);
    spawnEnv.PATH = [...extraPath.filter((dir) => !pathParts.includes(dir)), ...pathParts].join(delimiter);

    pty = nodePty.spawn(claudeBin, [], {
      name: 'xterm-256color',
      cols: PTY_COLS,
      rows: PTY_ROWS,
      cwd: ensureClaudeUsageDir(),
      env: spawnEnv,
    });

    pty.onData((data: string) => {
      buffer += data;
    });

    const getBuffer = () => buffer;

    // Step 1: Wait for a trust prompt (with its menu choices), the ready prompt, or a
    // screen that means the CLI cannot be used yet. Those screens come first because
    // the theme picker's selection cursor looks like the ready prompt.
    const gotInitial = await pollFor(
      getBuffer,
      (clean) =>
        hasFirstRunScreen(clean) ||
        hasLoginScreen(clean) ||
        (hasTrustPrompt(clean) ? hasTrustPromptChoice(clean) : hasReadyPrompt(clean)),
      START_TIMEOUT_MS,
    );

    if (!gotInitial) return failure('start-timeout');
    const initial = stripAnsi(buffer);
    if (hasFirstRunScreen(initial)) return failure('first-run');
    if (hasLoginScreen(initial)) return failure('not-signed-in');

    // Step 2: If trust prompt, select "Yes, I trust this folder" and wait for ready prompt
    if (hasTrustPrompt(stripAnsi(buffer))) {
      const trustKeys = getTrustPromptKeys(stripAnsi(buffer));
      for (let i = 0; i < trustKeys.length - 1; i++) {
        const beforeMove = buffer.length;
        pty.write(trustKeys[i]);
        const gotSelection = await pollFor(
          () => buffer.slice(beforeMove),
          (clean) => /[❯>]\s*(?:\d+\.\s*)?yes\b/i.test(clean),
          15_000,
          50,
        );
        if (!gotSelection) {
          return { available: false, reason: 'start-timeout', error: 'Claude Code did not reach its prompt after the trust prompt.' };
        }
      }
      const postTrustOffset = buffer.length;
      pty.write(trustKeys[trustKeys.length - 1]);

      // A bare cursor can be a trust-menu redraw whose label is still in flight, so accept
      // it only after the output has been stable for a poll. Labeled prompts are immediate.
      let barePromptSince: number | null = null;
      let barePromptBufferLength = -1;
      const gotReady = await pollFor(
        () => buffer.slice(postTrustOffset),
        (clean) => {
          if (hasReadyPrompt(clean, true)) return true;
          if (!endsWithBarePrompt(clean)) {
            barePromptSince = null;
            return false;
          }
          if (barePromptSince === null || barePromptBufferLength !== buffer.length) {
            barePromptSince = Date.now();
            barePromptBufferLength = buffer.length;
            return false;
          }
          return Date.now() - barePromptSince >= 1_000;
        },
        15_000,
      );
      if (!gotReady) {
        return { available: false, reason: 'start-timeout', error: 'Claude Code did not reach its prompt after the trust prompt.' };
      }
    }

    // Step 3: Close a startup notice (a new default, an announcement) with Esc. Its
    // selection cursor passes for the ready prompt, and Enter would answer it.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!hasStartupNotice(visibleRows(await renderScreen(buffer)))) break;
      pty.write('\x1b');
      await sleep(1000);
    }

    // Step 4: Send /usage command
    const postReadyOffset = buffer.length;
    pty.write('/usage\r');
    await sleep(1000);
    pty.write('\r'); // confirmation Enter

    // Step 5: Poll for usage data to appear (max 10s)
    const gotUsage = await pollFor(
      () => buffer.slice(postReadyOffset),
      (clean) => /\d+%\s*used/i.test(clean) || /hit\s*your\s*limit/i.test(clean),
      10_000,
    );

    if (!gotUsage) {
      console.error('Claude usage: no usage data found in output. Buffer (stripped):', stripAnsi(buffer).slice(-2000));
      return failure('no-data');
    }

    // Read the rendered screen, giving the panel a moment to fill in its reset lines.
    let screenWindows: ScreenWindows = { session: null, weekly: null };
    for (let attempt = 0; attempt < 6; attempt++) {
      screenWindows = parseUsageScreen(await renderScreen(buffer));
      const windows = [screenWindows.session, screenWindows.weekly].filter((w) => w !== null);
      if (windows.length > 0 && windows.every((w) => w.resets_at)) break;
      await sleep(500);
    }

    // The stripped stream is the fallback for output the screen reader does not know.
    const output = stripAnsi(buffer.slice(postReadyOffset));

    let sessionUsed: number | null = screenWindows.session?.used_percent ?? null;
    let sessionResets: string | null = screenWindows.session?.resets_at ?? null;
    let weeklyUsed: number | null = screenWindows.weekly?.used_percent ?? null;
    let weeklyResets: string | null = screenWindows.weekly?.resets_at ?? null;
    // A screen that showed any window is the whole answer: the stream still holds earlier frames.
    const fromScreen = sessionUsed !== null || weeklyUsed !== null;

    // Panel format — may be multi-line or single-line after ANSI stripping:
    // Single: "Current session    █████  42%usedReses10:59pm (Europe/Berlin)"
    // Multi:  "Current session\n  █████  42% used\n  Resets 10:59pm"
    // Use [\s\S]*? to match across line boundaries
    const mPanelSess = !fromScreen ? output.match(
      /Current\s*session[\s\S]*?(\d+)%\s*used[\s\S]*?Rese?t?s?\s*([^\n]+)/i,
    ) : null;
    if (mPanelSess) {
      sessionUsed = parseInt(mPanelSess[1], 10);
      sessionResets = mPanelSess[2].trim();
    }

    // Weekly — same flexible matching across line boundaries
    const mPanelWeek = !fromScreen ? output.match(
      /Current\s*week(?:\s*\([^)]*\))?[\s\S]*?(\d+)%\s*used[\s\S]*?Rese?t?s?\s*([^\n]+)/i,
    ) : null;
    if (mPanelWeek) {
      weeklyUsed = parseInt(mPanelWeek[1], 10);
      weeklyResets = mPanelWeek[2].trim();
    }

    // Footer fallbacks
    for (const line of fromScreen ? [] : output.split('\n')) {
      const sessionMatch = line.match(/used\s*(\d+)%\s*of\s*your\s*session\s*limit.*?rese?ts?\s*([^·]+)/i);
      if (sessionMatch) {
        sessionUsed = parseInt(sessionMatch[1], 10);
        sessionResets = sessionMatch[2].trim();
      }

      const hitMatch = line.match(/hit\s*your\s*limit.*?rese?ts?\s*([^·]+)/i);
      if (hitMatch) {
        sessionUsed = 100;
        sessionResets = hitMatch[1].trim();
      }
    }

    if (sessionUsed === null && weeklyUsed === null) {
      console.error('Claude usage: /usage showed no window Nerve could read. Screen:', (await renderScreen(buffer)).slice(-2000));
      return {
        available: false,
        reason: 'no-data',
        error: 'Claude Code showed its usage screen, but Nerve could not read a session or weekly window from it.',
      };
    }

    return {
      available: true,
      session_limit:
        sessionUsed !== null
          ? {
              used_percent: sessionUsed,
              left_percent: 100 - sessionUsed,
              resets_at: sessionResets!,
            }
          : null,
      weekly_limit:
        weeklyUsed !== null
          ? {
              used_percent: weeklyUsed,
              left_percent: 100 - weeklyUsed,
              resets_at: weeklyResets!,
            }
          : null,
    };
  } catch (error) {
    console.error('Error fetching Claude usage via PTY:', error);
    return {
      available: false,
      reason: 'spawn-failed',
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  } finally {
    if (pty) {
      try {
        pty.kill();
      } catch {
        // already dead
      }
    }
  }
}
