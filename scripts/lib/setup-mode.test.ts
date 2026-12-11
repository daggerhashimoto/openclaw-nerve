import { describe, expect, it } from 'vitest';
import { NO_TTY_LINES, resolveSetupMode } from './setup-mode.js';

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

  it('keeps --check and --help ahead of everything else, without a terminal too', () => {
    expect(resolveSetupMode(['--check', '--access-mode', 'local'], false)).toBe('check');
    expect(resolveSetupMode(['--help', '--defaults'], false)).toBe('help');
    expect(resolveSetupMode(['-h'], false)).toBe('help');
  });

  it('tells a caller without a terminal the exact command to run', () => {
    expect(NO_TTY_LINES.join('\n')).toContain('npm run setup -- --defaults --access-mode local');
  });
});
