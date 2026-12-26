import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { packager } from '@electron/packager';
import pkg from './package.json' with { type: 'json' };

if (process.platform !== 'darwin' || process.arch !== 'arm64') {
  throw new Error('Build Nerve Desktop on an Apple silicon Mac with native Node.js.');
}
const install = process.argv.includes('--install');
const applications = join(homedir(), 'Applications');
const target = join(applications, 'Nerve.app');
if (install && existsSync(target)) throw new Error(`Move the existing ${target} aside before installing.`);

const stage = mkdtempSync(join(tmpdir(), 'nerve-desktop-'));
try {
  for (const file of ['package.json', 'main.cjs', 'origin.cjs', 'connect.html', 'connect.js', 'connect.css']) {
    copyFileSync(file, join(stage, file));
  }
  copyFileSync('../../public/favicon.svg', join(stage, 'favicon.svg'));
  const [folder] = await packager({
    dir: stage, name: 'Nerve', out: 'dist', overwrite: true, prune: false,
    electronVersion: pkg.devDependencies.electron,
    appBundleId: 'io.github.daggerhashimoto.nerve.desktop',
    appCategoryType: 'public.app-category.productivity',
    icon: 'nerve.icns', extendInfo: 'Info.extra.plist',
  });
  const bundle = join(folder, 'Nerve.app');
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', bundle], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', bundle]);
  if (install) {
    mkdirSync(applications, { recursive: true });
    mkdirSync(target);
    try {
      execFileSync('ditto', [bundle, target]);
    } catch (error) {
      rmSync(target, { recursive: true, force: true });
      throw error;
    }
  }
  console.log(install ? `Installed ${target}` : `Built ${bundle}`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
