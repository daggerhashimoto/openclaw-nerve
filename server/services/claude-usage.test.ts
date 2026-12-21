import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const { spawnMock, ensureSpawnHelperExecutableMock, cli } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  ensureSpawnHelperExecutableMock: vi.fn(),
  // Stand-ins for the lookups in lib/claude-cli.ts, which have their own tests. These keep
  // the tests off the real ~/.claude.json and off whatever claude is installed on this machine.
  cli: {
    bin: '/fake/npm-global/bin/claude' as string | null,
    loginShellBin: null as string | null,
    override: null as string | null,
    onboarded: true,
    usageDir: '/fake/nerve-data/claude-usage',
  },
}));

vi.mock('node-pty', () => ({
  spawn: spawnMock,
}));

vi.mock('../lib/pty-spawn-helper.js', () => ({
  ensureSpawnHelperExecutable: ensureSpawnHelperExecutableMock,
}));

vi.mock('../lib/claude-cli.js', () => ({
  findClaudeBin: () => cli.bin,
  findClaudeBinViaLoginShell: async () => cli.loginShellBin,
  claudeBinOverride: () => cli.override,
  hasCompletedOnboarding: () => cli.onboarded,
  ensureClaudeUsageDir: () => cli.usageDir,
  claudeUsageDir: () => cli.usageDir,
}));

import {
  getClaudeUsage,
  getTrustPromptKeys,
  parseUsageScreen,
  parseUsageStreamFallback,
  renderScreen,
  stripAnsi,
} from './claude-usage.js';

interface FakePty {
  writes: string[];
  emit: (chunk: string) => void;
  emitExit: (exitCode: number, signal?: number) => void;
  kill: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
}

interface FakePtyOptions {
  ignoreSigterm?: boolean;
}

function createFakePty(
  onWrite?: (data: string, pty: FakePty) => void,
  options: FakePtyOptions = {},
): FakePty {
  let dataListener: ((data: string) => void) | null = null;
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | null = null;
  const writes: string[] = [];
  const destroy = vi.fn();

  const emitExit = (exitCode: number, signal?: number) => {
    exitListener?.({ exitCode, signal });
  };

  const kill = vi.fn((signal?: string) => {
    if (signal === 'SIGTERM' && options.ignoreSigterm) return;
    emitExit(0);
  });

  const fakePty: FakePty = {
    writes,
    emit(chunk: string) {
      dataListener?.(chunk);
    },
    emitExit,
    kill,
    destroy,
  };

  spawnMock.mockReturnValue({
    onData(cb: (data: string) => void) {
      dataListener = cb;
      return { dispose: vi.fn(() => { dataListener = null; }) };
    },
    onExit(cb: (event: { exitCode: number; signal?: number }) => void) {
      exitListener = cb;
      return { dispose: vi.fn(() => { exitListener = null; }) };
    },
    write(data: string) {
      writes.push(data);
      onWrite?.(data, fakePty);
    },
    kill,
    destroy,
  });

  return fakePty;
}

const SAMPLE_USAGE_OUTPUT = [
  'Current session',
  '  ██████████  42% used',
  '  Resets 10:59pm (UTC)',
  'Current week (all models)',
  '  █████       18% used',
  '  Resets Nov 24 at 11pm (UTC)',
].join('\n');

describe('claude-usage', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    spawnMock.mockReset();
    ensureSpawnHelperExecutableMock.mockReset();
    cli.bin = '/fake/npm-global/bin/claude';
    cli.loginShellBin = null;
    cli.override = null;
    cli.onboarded = true;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('stripAnsi', () => {
    it('preserves word boundaries and line breaks from Ink cursor-positioning sequences', () => {
      const raw =
        '\x1b[2G\x1b[1mAccessing\x1b[12Gworkspace:\x1b[22m\r\r\n' +
        '\x1b[2GQuick\x1b[8Gsafety\x1b[15Gcheck:\r\r\n' +
        '\x1b[2G\x1b[38;2;177;185;249m❯\x1b[4GNo,\x1b[8Gexit\x1b[39m\r\r\n' +
        '\x1b[4GYes,\x1b[9GI\x1b[11Gtrust\x1b[17Gthis\x1b[22Gfolder\r\r\n' +
        '\r\x1b[2C\x1b[1B100%\x1b[59Gused\r\x1b[1BResets 11:10pm (UTC)\r\x1b[2C\x1b[2BCurrent week';

      const cleaned = stripAnsi(raw);
      expect(cleaned).toContain('Accessing workspace:');
      expect(cleaned).toContain('Quick safety check:');
      expect(cleaned).toContain('❯ No, exit');
      expect(cleaned).toContain('Yes, I trust this folder');
      expect(cleaned).toContain('100% used\nResets 11:10pm (UTC) \nCurrent week');
    });
  });

  describe('getTrustPromptKeys', () => {
    it('moves down before confirming when "No, exit" is selected above "Yes, I trust this folder"', () => {
      const prompt = [
        'Quick safety check: Is this a project you created or one you trust?',
        '❯ No, exit',
        '  Yes, I trust this folder',
        'Enter to confirm · Esc to cancel',
      ].join('\n');

      expect(getTrustPromptKeys(prompt)).toEqual(['\x1b[B', '\r']);
    });

    it('presses Enter directly when "Yes, I trust this folder" is already selected', () => {
      const prompt = [
        'Quick safety check: Is this a project you created or one you trust?',
        '❯ Yes, I trust this folder',
        '  No, exit',
        'Enter to confirm · Esc to cancel',
      ].join('\n');

      expect(getTrustPromptKeys(prompt)).toEqual(['\r']);
    });

    it('moves up before confirming when "Yes" is listed above a selected "No, exit"', () => {
      const prompt = [
        'Quick safety check: Is this a project you created or one you trust?',
        '  Yes, I trust this folder',
        '❯ No, exit',
        'Enter to confirm · Esc to cancel',
      ].join('\n');

      expect(getTrustPromptKeys(prompt)).toEqual(['\x1b[A', '\r']);
    });
  });

  describe('getClaudeUsage', () => {
    it('selects "Yes, I trust this folder" when Claude Code 2.1.330 starts on "No, exit"', async () => {
      let selectedOption: 'no' | 'yes' = 'no';
      let trusted = false;

      const pty = createFakePty((data, self) => {
        if (!trusted) {
          if (data === '\x1b[B') {
            selectedOption = 'yes';
            // Redraw the trust menu with ❯ on "Yes, I trust this folder"
            self.emit(
              ' \x1b[4GNo, exit\r\x1b[1C\x1b[1B\x1b[38;2;177;185;249m❯\x1b[4GYes, I trust this folder\x1b[39m',
            );
            return;
          }
          if (data === '\r') {
            if (selectedOption === 'no') {
              self.emit(
                "Claude Code didn't start because this folder isn't trusted.\nRun claude again and choose Yes, or run it in another folder.\n",
              );
              return;
            }
            trusted = true;
            // Delay the ready prompt slightly so we verify getClaudeUsage waits for it
            // instead of matching the trust prompt's own ❯ cursor.
            setTimeout(() => {
              self.emit('\x1b[2J\x1b[H❯ Try "refactor <filepath>"');
            }, 200);
            return;
          }
        }

        if (trusted && data === '/usage\r') {
          self.emit(
            '\r\x1b[2B \x1b[3G\x1b[1mCurrent session\x1b[22m\r\x1b[2C\x1b[1B████ 42%\x1b[59Gused\r\x1b[1B  Resets 10:59pm (UTC)\r\x1b[2C\x1b[2B\x1b[1mCurrent week (all models)\r\x1b[2C\x1b[1B████ 18%\x1b[58Gused\r\x1b[2C\x1b[1BResets Nov 24 at 11pm (UTC)\r\x1b[2C\x1b[2BWhat is contributing',
          );
        }
      });

      const promise = getClaudeUsage();

      // Emit the 2.1.330 Ink-formatted trust prompt where ❯ starts on "No, exit"
      pty.emit(
        '\x1b[2G\x1b[1mAccessing\x1b[12Gworkspace:\x1b[22m\r\r\n' +
          '\x1b[2G/tmp\r\r\n' +
          '\x1b[2GQuick\x1b[8Gsafety\x1b[15Gcheck:\x1b[22GIs\x1b[25Gthis\x1b[30Ga\x1b[32Gproject\x1b[40Gyou\x1b[44Gcreated\x1b[52Gor\x1b[55Gone\x1b[59Gyou\x1b[63Gtrust?\r\r\n' +
          '\x1b[2G\x1b[38;2;177;185;249m❯\x1b[4GNo,\x1b[8Gexit\x1b[39m\r\r\n' +
          '\x1b[4GYes,\x1b[9GI\x1b[11Gtrust\x1b[17Gthis\x1b[22Gfolder\r\r\n' +
          '\x1b[2GEnter\x1b[8Gto\x1b[11Gconfirm\x1b[19G·\x1b[21GEsc\x1b[25Gto\x1b[28Gcancel\r\r\n',
      );

      await vi.advanceTimersByTimeAsync(5_000);
      const result = await promise;

      expect(pty.writes).toEqual(['\x1b[B', '\r', '/usage\r', '\r']);
      expect(result).toEqual({
        available: true,
        session_limit: {
          used_percent: 42,
          left_percent: 58,
          resets_at: '10:59pm (UTC)',
        },
        weekly_limit: {
          used_percent: 18,
          left_percent: 82,
          resets_at: 'Nov 24 at 11pm (UTC)',
        },
      });
      expect(pty.kill).toHaveBeenCalledOnce();
    });

    it('accepts the trust prompt with Enter alone when "Yes, I trust this folder" starts selected', async () => {
      let trusted = false;

      const pty = createFakePty((data, self) => {
        if (!trusted) {
          if (data === '\x1b[B') {
            // Moving down when Yes is first would select "No, exit"
            self.emit("Claude Code didn't start because this folder isn't trusted.\n");
            return;
          }
          if (data === '\r') {
            trusted = true;
            self.emit('❯ ');
            return;
          }
        }

        if (trusted && data === '/usage\r') {
          self.emit(SAMPLE_USAGE_OUTPUT);
        }
      });

      const promise = getClaudeUsage();

      pty.emit(
        [
          'Quick safety check: Is this a project you created or one you trust?',
          '❯ Yes, I trust this folder',
          '  No, exit',
          'Enter to confirm · Esc to cancel',
        ].join('\n'),
      );

      await vi.advanceTimersByTimeAsync(5_000);
      const result = await promise;

      expect(pty.writes).toEqual(['\r', '/usage\r', '\r']);
      expect(result).toEqual({
        available: true,
        session_limit: {
          used_percent: 42,
          left_percent: 58,
          resets_at: '10:59pm (UTC)',
        },
        weekly_limit: {
          used_percent: 18,
          left_percent: 82,
          resets_at: 'Nov 24 at 11pm (UTC)',
        },
      });
    });

    it('sends /usage directly when the folder is already trusted', async () => {
      const pty = createFakePty((data, self) => {
        if (data === '/usage\r') {
          self.emit(SAMPLE_USAGE_OUTPUT);
        }
      });

      const promise = getClaudeUsage();
      pty.emit('❯ Try "refactor <filepath>"');

      await vi.advanceTimersByTimeAsync(5_000);
      const result = await promise;

      expect(pty.writes).toEqual(['/usage\r', '\r']);
      expect(result.available).toBe(true);
    });

    it('waits past 2s for trust menu choices when the header arrives first, and aborts if choices never render', async () => {
      const pty = createFakePty();
      const promise = getClaudeUsage();

      // Only the header arrives; menu options never render
      pty.emit('Accessing workspace:\n/tmp\nQuick safety check: Is this a project you created or one you trust?\n');

      await vi.advanceTimersByTimeAsync(20_000);
      const result = await promise;

      expect(pty.writes).toEqual([]);
      expect(result).toEqual({
        available: false,
        reason: 'start-timeout',
        error: 'Claude Code did not reach its prompt within 10 seconds.',
      });
    });

    it('does not treat a split trust-option redraw cursor as the REPL ready prompt', async () => {
      let trusted = false;
      let ready = false;

      const pty = createFakePty((data, self) => {
        if (!trusted && data === '\x1b[B') {
          // Emit the redraw cursor first, and its "Yes, I trust this folder" label 50ms later
          self.emit(' \x1b[4GNo, exit\r\x1b[1C\x1b[1B❯');
          setTimeout(() => {
            self.emit('\x1b[4GYes, I trust this folder');
          }, 50);
          return;
        }
        if (!trusted && data === '\r') {
          trusted = true;
          setTimeout(() => {
            ready = true;
            self.emit('\x1b[2J\x1b[H❯ Try "refactor <filepath>"');
          }, 300);
          return;
        }
        if (ready && data === '/usage\r') {
          self.emit(SAMPLE_USAGE_OUTPUT);
        }
      });

      const promise = getClaudeUsage();
      pty.emit(
        [
          'Quick safety check: Is this a project you created or one you trust?',
          '❯ No, exit',
          '  Yes, I trust this folder',
        ].join('\n'),
      );

      await vi.advanceTimersByTimeAsync(5_000);
      const result = await promise;

      expect(ready).toBe(true);
      expect(pty.writes).toEqual(['\x1b[B', '\r', '/usage\r', '\r']);
      expect(result.available).toBe(true);
    });

    it('waits for the REPL after confirming trust when the post-Enter redraw emits a bare cursor', async () => {
      let trusted = false;
      let ready = false;
      let usageSentDuringTrust = false;

      const pty = createFakePty((data, self) => {
        if (!trusted) {
          if (data === '\x1b[B') {
            self.emit(
              ' \x1b[4GNo, exit\r\x1b[1C\x1b[1B\x1b[38;2;177;185;249m❯\x1b[4GYes, I trust this folder\x1b[39m',
            );
            return;
          }
          if (data === '\r') {
            trusted = true;
            // Ink line-level redraw of the trust menu: the cursor arrives before its label
            self.emit(' \x1b[4GNo, exit\r\x1b[1C\x1b[1B❯');
            setTimeout(() => {
              self.emit('\x1b[4GYes, I trust this folder');
              setTimeout(() => {
                ready = true;
                self.emit('\x1b[2J\x1b[H❯ Try "refactor <filepath>"');
              }, 200);
            }, 100);
            return;
          }
        }

        if (data === '/usage\r') {
          if (!ready) {
            usageSentDuringTrust = true;
            return;
          }
          self.emit(SAMPLE_USAGE_OUTPUT);
        }
      });

      const promise = getClaudeUsage();
      pty.emit(
        [
          'Quick safety check: Is this a project you created or one you trust?',
          '❯ No, exit',
          '  Yes, I trust this folder',
        ].join('\n'),
      );

      await vi.advanceTimersByTimeAsync(20_000);
      const result = await promise;

      expect(usageSentDuringTrust).toBe(false);
      expect(pty.writes).toEqual(['\x1b[B', '\r', '/usage\r', '\r']);
      expect(result.available).toBe(true);
    });

    it('accepts a stable bare REPL prompt after confirming trust', async () => {
      let trusted = false;

      const pty = createFakePty((data, self) => {
        if (!trusted) {
          if (data === '\x1b[B') {
            self.emit(
              ' \x1b[4GNo, exit\r\x1b[1C\x1b[1B\x1b[38;2;177;185;249m❯\x1b[4GYes, I trust this folder\x1b[39m',
            );
            return;
          }
          if (data === '\r') {
            trusted = true;
            self.emit('❯ ');
            return;
          }
        }

        if (data === '/usage\r') {
          self.emit(SAMPLE_USAGE_OUTPUT);
        }
      });

      const promise = getClaudeUsage();
      pty.emit(
        [
          'Quick safety check: Is this a project you created or one you trust?',
          '❯ No, exit',
          '  Yes, I trust this folder',
        ].join('\n'),
      );

      await vi.advanceTimersByTimeAsync(20_000);
      const result = await promise;

      expect(pty.writes).toEqual(['\x1b[B', '\r', '/usage\r', '\r']);
      expect(result.available).toBe(true);
    });
  });

  describe('getClaudeUsage without starting a CLI', () => {
    it('reports a missing CLI at once, naming CLAUDE_BIN, and spawns nothing', async () => {
      cli.bin = null;
      const result = await getClaudeUsage();
      expect(result).toMatchObject({ available: false, reason: 'not-installed' });
      expect(result.error).toMatch(/CLAUDE_BIN/);
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it('asks the login shell when the usual places have no CLI', async () => {
      cli.bin = null;
      cli.loginShellBin = '/home/ops/.nvm/versions/node/v22.0.0/bin/claude';
      const pty = createFakePty((data, self) => {
        if (data === '/usage\r') self.emit(SAMPLE_USAGE_OUTPUT);
      });
      const promise = getClaudeUsage();
      await vi.advanceTimersByTimeAsync(0);
      pty.emit('❯ Try "refactor <filepath>"');
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await promise;

      expect(spawnMock.mock.calls[0][0]).toBe('/home/ops/.nvm/versions/node/v22.0.0/bin/claude');
      expect(result.available).toBe(true);
    });

    it('does not search past a CLAUDE_BIN that points nowhere', async () => {
      cli.bin = null;
      cli.override = '/opt/missing/claude';
      cli.loginShellBin = '/should/not/be/used';
      const result = await getClaudeUsage();
      expect(result).toMatchObject({ available: false, reason: 'not-installed' });
      expect(result.error).toContain('/opt/missing/claude');
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it('does not start a CLI that has never finished its first-run setup', async () => {
      cli.onboarded = false;
      const result = await getClaudeUsage();
      expect(result).toMatchObject({ available: false, reason: 'first-run' });
      expect(result.error).toMatch(/first-run setup/);
      expect(spawnMock).not.toHaveBeenCalled();
    });
  });

  describe('getClaudeUsage spawn', () => {
    it('runs in Nerve\'s private folder, never /tmp, with the CLI and Node folders on PATH', async () => {
      const pty = createFakePty((data, self) => {
        if (data === '/usage\r') self.emit(SAMPLE_USAGE_OUTPUT);
      });
      const originalPath = process.env.PATH;
      process.env.PATH = '/usr/bin:/bin';
      try {
        const promise = getClaudeUsage();
        pty.emit('❯ ');
        await vi.advanceTimersByTimeAsync(5_000);
        await promise;
      } finally {
        process.env.PATH = originalPath;
      }

      const [bin, args, options] = spawnMock.mock.calls[0];
      expect(bin).toBe('/fake/npm-global/bin/claude');
      expect(args).toEqual([]);
      expect(options.cwd).toBe('/fake/nerve-data/claude-usage');
      expect(options.cwd).not.toMatch(/^\/(private\/)?(var\/)?tmp/);
      const pathParts = options.env.PATH.split(':');
      expect(pathParts[0]).toBe('/fake/npm-global/bin');
      expect(pathParts).toContain(dirname(process.execPath));
      expect(pathParts).toContain('/usr/bin');
    });
  });

  describe('getClaudeUsage screens that mean the CLI is not ready', () => {
    it('stops on the first-run theme picker instead of mistaking its cursor for the prompt', async () => {
      const pty = createFakePty();
      const promise = getClaudeUsage();
      pty.emit(
        [
          "Welcome to Claude Code. Let's get started.",
          'Choose the text style that looks best with your terminal',
          '❯ 1. Dark mode',
          '  2. Light mode',
        ].join('\n'),
      );
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await promise;

      expect(pty.writes).toEqual([]);
      expect(result).toMatchObject({ available: false, reason: 'first-run' });
      expect(pty.kill).toHaveBeenCalledOnce();
    });

    it('reports a CLI that is not signed in', async () => {
      const pty = createFakePty();
      const promise = getClaudeUsage();
      pty.emit('Select login method:\n❯ 1. Claude account with subscription\n  2. Anthropic Console account');
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await promise;

      expect(pty.writes).toEqual([]);
      expect(result).toMatchObject({ available: false, reason: 'not-signed-in' });
    });

    it('says plan limits need a full login when /usage shows only the command menu', async () => {
      const pty = createFakePty((data, self) => {
        if (data === '/usage\r') self.emit('/usage  Show plan usage limits\n/cost   Show session cost');
      });
      const promise = getClaudeUsage();
      pty.emit('❯ Try "refactor <filepath>"');
      await vi.advanceTimersByTimeAsync(20_000);
      const result = await promise;

      expect(result).toMatchObject({ available: false, reason: 'no-data' });
      expect(result.error).toMatch(/full Claude login/);
    });
  });

  describe('Claude Code 2.1.337 usage screen', () => {
    // Captured from Claude Code 2.1.337 signed in with a setup token: a startup notice, then a /usage
    // panel with only the weekly window. The CLI redraws only changed cells, so the raw stream reads
    // "Curr\x1b[8Gnt week" and "Resets De\x1b[13G 8".
    const capture = readFileSync(join(__dirname, '__fixtures__', 'claude-2.1.337-usage-weekly-only.txt'), 'utf8');

    it('reads the weekly window off the rendered screen, where the raw stream has skipped letters', async () => {
      vi.useRealTimers();
      expect(stripAnsi(capture)).not.toMatch(/Current\s*week/);
      const screen = await renderScreen(capture);
      expect(screen).toContain('Current week (all models)');
      expect(parseUsageScreen(screen)).toEqual({
        session: null,
        weekly: { used_percent: 97, left_percent: 3, resets_at: 'Dec 8, 8pm (UTC)' },
      });
    });

    it('ignores a per-model week and keeps the last reading on screen', () => {
      const screen = [
        'Current session',
        '  ███  10% used',
        '  Resets 3pm (UTC)',
        'Current week (all models)',
        '  ███  40% used',
        '  Resets Dec 9, 8pm (UTC)',
        'Current week (Sonnet only)',
        '  ███  5% used',
        '  Resets Dec 9, 8pm (UTC)',
        'Current session',
        '  ███  12% used',
        '  Resets 3pm (UTC)',
      ].join('\n');
      expect(parseUsageScreen(screen)).toEqual({
        session: { used_percent: 12, left_percent: 88, resets_at: '3pm (UTC)' },
        weekly: { used_percent: 40, left_percent: 60, resets_at: 'Dec 9, 8pm (UTC)' },
      });
    });

    it('closes a startup notice with Esc instead of letting /usage answer it, then reads a weekly-only panel', async () => {
      let noticeOpen = true;
      const pty = createFakePty((data, self) => {
        if (data === '\x1b' && noticeOpen) {
          noticeOpen = false;
          self.emit('\x1b[2J\x1b[H❯ ');
          return;
        }
        if (data === '/usage\r' && !noticeOpen) {
          // A frame with "Current session" on row 3, then a redraw that skips the "e" already in column 7.
          self.emit('\x1b[2J\x1b[3;3HCurrent session');
          self.emit('\x1b[3;3HCurr\x1b[8Gnt week (all models)\r\n  ████▌  97% used\r\n  Resets De\x1b[13G 8, 8pm (UTC)');
          self.emit('\x1b[5;12Hc');
        }
      });

      const promise = getClaudeUsage();
      pty.emit('Autocompact now defaults to 400k tokens\r\n❯ Apply (all models)    Keep 1M\r\nEnter to confirm · Esc to close');
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await promise;

      expect(pty.writes).toEqual(['\x1b', '/usage\r', '\r']);
      expect(result).toEqual({
        available: true,
        session_limit: null,
        weekly_limit: { used_percent: 97, left_percent: 3, resets_at: 'Dec 8, 8pm (UTC)' },
      });
    });

    it('says the usage screen could not be read when it shows a percentage but no window', async () => {
      const pty = createFakePty((data, self) => {
        if (data === '/usage\r') self.emit('\x1b[2J\x1b[HSomething new  50% used');
      });
      const promise = getClaudeUsage();
      pty.emit('❯ ');
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await promise;

      expect(result).toMatchObject({ available: false, reason: 'no-data' });
      expect(result.error).toMatch(/could not read/);
    });
  });

  describe('PTY hardening and parsing edge cases', () => {
    it('strips CLAUDECODE from spawnEnv before launching claude', async () => {
      const origClaudeCode = process.env.CLAUDECODE;
      process.env.CLAUDECODE = '1';
      try {
        const pty = createFakePty((data, self) => {
          if (data === '/usage\r') self.emit(SAMPLE_USAGE_OUTPUT);
        });
        const promise = getClaudeUsage();
        pty.emit('❯ ');
        await vi.advanceTimersByTimeAsync(5_000);
        const result = await promise;

        expect(result.available).toBe(true);
        const [, , options] = spawnMock.mock.calls[0];
        expect(options.env.CLAUDECODE).toBeUndefined();
      } finally {
        if (origClaudeCode === undefined) delete process.env.CLAUDECODE;
        else process.env.CLAUDECODE = origClaudeCode;
      }
    });

    it('fails fast via pty.onExit without waiting for the 10s start timeout', async () => {
      const pty = createFakePty();
      const promise = getClaudeUsage();
      setTimeout(() => {
        pty.emitExit(1);
      }, 20);

      await vi.advanceTimersByTimeAsync(50);
      const result = await promise;

      expect(result).toMatchObject({ available: false, reason: 'spawn-failed' });
      expect(result.error).toMatch(/exit code 1/);
      expect(pty.destroy).toHaveBeenCalledOnce();
      expect(pty.kill).not.toHaveBeenCalled();
    });

    it('destroys PTY and escalates from SIGTERM to SIGKILL if child ignores SIGTERM', async () => {
      const pty = createFakePty(
        (data, self) => {
          if (data === '/usage\r') self.emit(SAMPLE_USAGE_OUTPUT);
        },
        { ignoreSigterm: true },
      );

      const promise = getClaudeUsage();
      pty.emit('❯ ');
      await vi.advanceTimersByTimeAsync(2_000);
      const result = await promise;

      expect(result.available).toBe(true);
      expect(pty.destroy).toHaveBeenCalledOnce();
      expect(pty.kill).toHaveBeenCalledWith('SIGTERM');
      expect(pty.kill).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(pty.kill).toHaveBeenCalledWith('SIGKILL');
      expect(pty.kill).toHaveBeenCalledTimes(2);
    });

    it('waits one stable frame after the first window renders so a delayed weekly window is kept', async () => {
      const pty = createFakePty((data, self) => {
        if (data === '/usage\r') {
          self.emit('Current session\n  ████  42% used\n  Resets 10:59pm (UTC)\n');
          setTimeout(() => {
            self.emit('Current week (all models)\n  ██  18% used\n  Resets Nov 24 at 11pm (UTC)\n');
          }, 1_300);
        }
      });

      const promise = getClaudeUsage();
      pty.emit('❯ ');
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await promise;

      expect(result).toEqual({
        available: true,
        session_limit: { used_percent: 42, left_percent: 58, resets_at: '10:59pm (UTC)' },
        weekly_limit: { used_percent: 18, left_percent: 82, resets_at: 'Nov 24 at 11pm (UTC)' },
      });
    });

    it('caps PTY buffer size while keeping post-ready offsets working after noisy output', async () => {
      const pty = createFakePty((data, self) => {
        if (data === '/usage\r') {
          self.emit(SAMPLE_USAGE_OUTPUT);
        }
      });

      const promise = getClaudeUsage();
      pty.emit('x'.repeat(600 * 1024));
      pty.emit('\n❯ Try "refactor <filepath>"');
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await promise;

      expect(result.available).toBe(true);
      expect(result.session_limit?.used_percent).toBe(42);
      expect(result.weekly_limit?.used_percent).toBe(18);
    });

    it('excludes per-model weekly windows and prevents crossing headings in stream fallback', () => {
      const sonnetOnly = [
        'Current session',
        '  42% used',
        '  Resets 10:59pm (UTC)',
        'Current week (Sonnet only)',
        '  5% used',
        '  Resets Dec 9, 8pm (UTC)',
      ].join('\n');

      expect(parseUsageStreamFallback(sonnetOnly)).toEqual({
        session: { used_percent: 42, left_percent: 58, resets_at: '10:59pm (UTC)' },
        weekly: null,
      });

      const crossingHeadings = [
        'Current week (all models)',
        '  loading...',
        'Current session',
        '  105% used',
        '  Resets 10:59pm (UTC)',
      ].join('\n');

      expect(parseUsageStreamFallback(crossingHeadings)).toEqual({
        session: { used_percent: 100, left_percent: 0, resets_at: '10:59pm (UTC)' },
        weekly: null,
      });
    });
  });
});
