import { describe, expect, it } from 'vitest';
import { MISSING_ACCESS_MODE_LINES, NO_TTY_LINES, resolveSetupMode } from './setup-mode.js';

describe('resolveSetupMode', () => {
  it('runs the wizard on a terminal with no flags', () => {
    expect(resolveSetupMode([], true)).toBe('interactive');
  });

  it('refuses the wizard without a terminal', () => {
    expect(resolveSetupMode([], false)).toBe('no-tty');
  });

  it('runs defaults mode for --defaults, with or without a terminal', () => {
    expect(resolveSetupMode(['--defaults'], true)).toBe('defaults');
    expect(resolveSetupMode(['--defaults'], false)).toBe('defaults');
  });

  it('treats --access-mode as non-interactive even without --defaults', () => {
    expect(resolveSetupMode(['--access-mode', 'local'], true)).toBe('defaults');
    expect(resolveSetupMode(['--access-mode', 'tailscale-serve'], false)).toBe('defaults');
  });

  it('rejects --access-mode without a value instead of running defaults', () => {
    expect(resolveSetupMode(['--access-mode'], true)).toBe('missing-access-mode');
    expect(resolveSetupMode(['--access-mode'], false)).toBe('missing-access-mode');
    expect(resolveSetupMode(['--defaults', '--access-mode'], false)).toBe('missing-access-mode');
    expect(resolveSetupMode(['--access-mode', ''], false)).toBe('missing-access-mode');
    expect(resolveSetupMode(['--access-mode', '  '], false)).toBe('missing-access-mode');
    expect(resolveSetupMode(['--access-mode', '--defaults'], false)).toBe('missing-access-mode');
    expect(MISSING_ACCESS_MODE_LINES.join('\n')).toContain('--access-mode local');
  });

  it('keeps plain --defaults working', () => {
    expect(resolveSetupMode(['--defaults'], false)).toBe('defaults');
  });

  it('keeps --check and --help ahead of everything else, without a terminal too', () => {
    expect(resolveSetupMode(['--check', '--access-mode', 'local'], false)).toBe('check');
    expect(resolveSetupMode(['--help', '--defaults'], false)).toBe('help');
    expect(resolveSetupMode(['-h'], false)).toBe('help');
  });

  it('tells a caller without a terminal the exact command to run', () => {
    expect(NO_TTY_LINES.join('\n')).toContain('npm run setup -- --defaults --access-mode local');
  });
});
