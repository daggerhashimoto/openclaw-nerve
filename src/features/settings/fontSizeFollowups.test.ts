import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = process.cwd();
const partsCss = fs.readFileSync(path.join(repoRoot, 'src/styles/parts.css'), 'utf8');
const cronsDir = path.join(repoRoot, 'src/features/workspace/crons');
const cronSources = [
  path.join(repoRoot, 'src/features/workspace/tabs/CronsTab.tsx'),
  ...fs.readdirSync(cronsDir).filter((name) => /\.(?:tsx|css)$/.test(name) && !name.includes('.test.')).map((name) => path.join(cronsDir, name)),
].map((file) => fs.readFileSync(file, 'utf8'));

describe('font size follow-up regressions', () => {
  it('keeps every field at 16px or more under a finger, so an iPhone does not zoom the page', () => {
    expect(partsCss).toMatch(
      /@media \(pointer: coarse\)[\s\S]*?\.field,\s*\.field-text,\s*\.field-box,\s*\.setting-text\s*\{\s*font-size:\s*max\(16px, 1em\);\s*\}/,
    );
  });

  it('sets no type of the Crons panel in fixed px', () => {
    for (const source of cronSources) expect(source).not.toMatch(/text-\[[0-9.]+px\]|font-size:\s*[0-9.]+px/);
  });
});
