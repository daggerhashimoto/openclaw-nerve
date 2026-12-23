import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(process.cwd(), 'src');
const read = (file: string) => readFileSync(join(root, file), 'utf8');
/** What the rules for exactly this selector say. */
function ruleOf(file: string, selector: string): string {
  const rules = read(file).replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g);
  return [...rules].filter(([, selectors]) => selectors.split(/,(?![^(]*\))/).some((one) => one.trim() === selector)).map(([, , says]) => says).join('');
}

describe('the ground of the panel', () => {
  it('is the one of the sheet it stands on under the top bar', () => {
    expect(ruleOf('styles/parts.css', '.surface-float')).toContain('background-color: var(--color-popover)');
    expect(ruleOf('features/workspace/panel/panel.css', '.side-panel[data-compact]')).toContain('--panel-ground: var(--color-popover)');
    expect(ruleOf('features/workspace/panel/panel.css', '.panel-ground')).toContain('background-color: var(--panel-ground');
  });

  it('is what its own parts take, not the paper of the window', () => {
    const files = ['features/workspace', 'features/memory']
      .flatMap((folder) => readdirSync(join(root, folder), { recursive: true, encoding: 'utf8' }).map((name) => join(folder, name)))
      .filter((name) => /(?<!\.test)\.tsx$/.test(name));
    expect(files.length).toBeGreaterThan(20);
    expect(files.filter((file) => /\bpaper-ground\b/.test(read(file)))).toEqual([]);
  });
});

/** The names of models, channels, files, programs and headings can be one word that is wider than the panel. */
describe('a long word breaks', () => {
  it.each([
    ['features/workspace/panel/panel.css', '.panel-lead'],
    ['features/workspace/crons/crons.css', '.crons :is(.type-small, .type-text)'],
    ['features/workspace/crons/crons.css', '.cron-said'],
    ['features/workspace/config/config.css', '.skill-row'],
    ['features/workspace/config/config.css', '.config-row'],
    ['features/workspace/config/config.css', '.config-text'],
    ['features/memory/memory.css', '.memory-entry-name'],
    ['styles/parts.css', '.setting'],
  ])('in %s, %s', (file, selector) => {
    const rule = ruleOf(file, selector);
    expect(rule).toContain('overflow-wrap: anywhere');
    expect(rule).not.toContain('white-space: nowrap');
  });
});
