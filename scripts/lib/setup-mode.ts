/**
 * Which flow `npm run setup` runs, from its arguments and whether stdin is a terminal.
 *
 * - `--access-mode <mode>` is non-interactive by definition, so it implies `--defaults`.
 * - The interactive wizard needs a terminal. Without one, its prompts either end at once
 *   ("Setup cancelled") or wait forever on a pipe that never closes, which is what an
 *   agent or a script sees. Setup refuses instead and prints the non-interactive command.
 */
export type SetupMode = 'help' | 'check' | 'defaults' | 'interactive' | 'no-tty';

export function resolveSetupMode(args: readonly string[], stdinIsTTY: boolean): SetupMode {
  if (args.includes('--help') || args.includes('-h')) return 'help';
  if (args.includes('--check')) return 'check';
  if (args.includes('--defaults') || args.includes('--access-mode')) return 'defaults';
  return stdinIsTTY ? 'interactive' : 'no-tty';
}

/** What setup prints when the wizard has no terminal to ask its questions on. */
export const NO_TTY_LINES = [
  'The setup wizard needs an interactive terminal, and this one has none.',
  'Run it non-interactively instead (localhost-only access):',
  '  npm run setup -- --defaults --access-mode local',
  'Other access modes: network, custom, tailscale-ip, tailscale-serve. Check an existing .env with: npm run setup -- --check',
];
