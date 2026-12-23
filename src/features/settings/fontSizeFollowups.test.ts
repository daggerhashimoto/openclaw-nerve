import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = process.cwd();
const indexCss = fs.readFileSync(path.join(repoRoot, 'src/index.css'), 'utf8');
const cronsDir = path.join(repoRoot, 'src/features/workspace/crons');
const cronSources = [
  path.join(repoRoot, 'src/features/workspace/tabs/CronsTab.tsx'),
  ...fs.readdirSync(cronsDir).filter((name) => /\.(?:tsx|css)$/.test(name) && !name.includes('.test.')).map((name) => path.join(cronsDir, name)),
].map((file) => fs.readFileSync(file, 'utf8'));

describe('font size follow-up regressions', () => {
  it('keeps mobile cockpit form controls at a fixed 16px to avoid iPhone auto-zoom', () => {
    expect(indexCss).toMatch(
      /@media \(max-width: 640px\)[\s\S]*?\.cockpit-input,\s*\.cockpit-select,\s*\.cockpit-textarea\s*\{\s*font-size:\s*16px;\s*\}/,
    );
  });

  it('sets no type of the Crons panel in fixed px', () => {
    for (const source of cronSources) expect(source).not.toMatch(/text-\[[0-9.]+px\]|font-size:\s*[0-9.]+px/);
  });
});
