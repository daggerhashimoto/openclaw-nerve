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
 *  4. Send `/usage` + Enter
 *  5. Parse the ANSI-stripped output for session and weekly usage percentages
 *
 * Exported {@link getClaudeUsage} returns raw usage data consumed by the
 * `/api/claude-code-limits` route, which normalises reset timestamps.
 * @module
 */

import * as nodePty from 'node-pty';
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
      cols: 200,
      rows: 50,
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

    // Step 3: Send /usage command
    const postReadyOffset = buffer.length;
    pty.write('/usage\r');
    await sleep(1000);
    pty.write('\r'); // confirmation Enter

    // Step 4: Poll for usage data to appear (max 10s)
    const gotUsage = await pollFor(
      () => buffer.slice(postReadyOffset),
      (clean) => /\d+%\s*used/i.test(clean) || /hit\s*your\s*limit/i.test(clean),
      10_000,
    );

    if (!gotUsage) {
      console.error('Claude usage: no usage data found in output. Buffer (stripped):', stripAnsi(buffer).slice(-2000));
      return failure('no-data');
    }

    // Parse the collected output
    const output = stripAnsi(buffer.slice(postReadyOffset));

    let sessionUsed: number | null = null;
    let sessionResets: string | null = null;
    let weeklyUsed: number | null = null;
    let weeklyResets: string | null = null;

    // Panel format — may be multi-line or single-line after ANSI stripping:
    // Single: "Current session    █████  42%usedReses10:59pm (Europe/Berlin)"
    // Multi:  "Current session\n  █████  42% used\n  Resets 10:59pm"
    // Use [\s\S]*? to match across line boundaries
    const mPanelSess = output.match(
      /Current\s*session[\s\S]*?(\d+)%\s*used[\s\S]*?Rese?t?s?\s*([^\n]+)/i,
    );
    if (mPanelSess) {
      sessionUsed = parseInt(mPanelSess[1], 10);
      sessionResets = mPanelSess[2].trim();
    }

    // Weekly — same flexible matching across line boundaries
    const mPanelWeek = output.match(
      /Current\s*week(?:\s*\([^)]*\))?[\s\S]*?(\d+)%\s*used[\s\S]*?Rese?t?s?\s*([^\n]+)/i,
    );
    if (mPanelWeek) {
      weeklyUsed = parseInt(mPanelWeek[1], 10);
      weeklyResets = mPanelWeek[2].trim();
    }

    // Footer fallbacks
    for (const line of output.split('\n')) {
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
      return failure('no-data');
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
