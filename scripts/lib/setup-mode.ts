/**
 * Which flow `npm run setup` runs, from its arguments and whether stdin is a terminal.
 *
 * - `--access-mode <mode>` is non-interactive by definition, so it implies `--defaults`.
 *   Without a value it is a mistake, not a request for defaults: setup must not rewrite
 *   `.env` with an access mode nobody chose.
 * - The interactive wizard needs a terminal. Without one, its prompts either end at once
 *   ("Setup cancelled") or wait forever on a pipe that never closes, which is what an
 *   agent or a script sees. Setup refuses instead and prints the non-interactive command.
 */
export type SetupMode = 'help' | 'check' | 'missing-access-mode' | 'defaults' | 'interactive' | 'no-tty';

export function resolveSetupMode(args: readonly string[], stdinIsTTY: boolean): SetupMode {
  if (args.includes('--help') || args.includes('-h')) return 'help';
  if (args.includes('--check')) return 'check';
  const accessModeIndex = args.indexOf('--access-mode');
  if (accessModeIndex !== -1) {
    const value = args[accessModeIndex + 1];
    if (value === undefined || !value.trim() || value.startsWith('-')) return 'missing-access-mode';
    return 'defaults';
  }
  if (args.includes('--defaults')) return 'defaults';
  return stdinIsTTY ? 'interactive' : 'no-tty';
}

/** What setup prints when `--access-mode` has no value. */
export const MISSING_ACCESS_MODE_LINES = [
  '--access-mode needs a value.',
  'Supported values: local, network, custom, tailscale-ip, tailscale-serve',
  'For example: npm run setup -- --defaults --access-mode local',
];

/** What setup prints when the wizard has no terminal to ask its questions on. */
export const NO_TTY_LINES = [
  'The setup wizard needs an interactive terminal, and this one has none.',
  'Run it non-interactively instead (localhost-only access):',
  '  npm run setup -- --defaults --access-mode local',
  'Other access modes: network, custom, tailscale-ip, tailscale-serve. Check an existing .env with: npm run setup -- --check',
];
