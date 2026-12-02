import { describe, expect, it } from 'vitest';
import { printNextSteps } from './next-steps.js';

/** The printed lines without their colour codes. */
function printed(port: string): string {
  const lines: string[] = [];
  printNextSteps(port, (line) => lines.push(line));
  // eslint-disable-next-line no-control-regex
  return lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '');
}

describe('the next steps standalone setup prints', () => {
  it('start Nerve with npm run prod and open the configured port', () => {
    const text = printed('3090');

    expect(text).toContain('npm run prod');
    expect(text).toContain('http://localhost:3090');
  });

  it('leave out the dev commands, which cannot start the backend as one line', () => {
    // `npm run dev` is Vite and never exits, so `&& npm run dev:server` never runs.
    expect(printed('3080')).not.toMatch(/npm run dev/);
  });
});
