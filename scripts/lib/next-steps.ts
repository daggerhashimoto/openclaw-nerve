/**
 * What standalone setup prints after it writes .env. A manual install
 * (`npm ci && npm run setup`) has not built anything yet, so the step is
 * `npm run prod`. The two-terminal dev setup needs `PORT=3081` on both
 * commands; CONTRIBUTING.md has it.
 */
export function printNextSteps(port: string, log: (line: string) => void = console.log): void {
  log('');
  log('  \x1b[1mNext steps:\x1b[0m');
  log(`    Production:    \x1b[36mnpm run prod\x1b[0m`);
  log('');
  log(`  Open \x1b[36mhttp://localhost:${port}\x1b[0m in your browser.`);
  log('');
}
