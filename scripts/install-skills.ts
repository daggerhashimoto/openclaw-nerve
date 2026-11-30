/**
 * Install (or refresh) the skills bundled with Nerve into OpenClaw's shared
 * skills directory, so every agent sees them.
 *
 * Usage: npm run skills:install
 *
 * The directory follows OpenClaw's own rules: OPENCLAW_STATE_DIR, then
 * OPENCLAW_PROFILE, then ~/.openclaw (OPENCLAW_CONFIG_PATH does not move it). The installer
 * (install.sh), the setup wizard and the updater all run this. Exits 1 when a
 * skill could not be installed, which those callers report as a warning.
 */

import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { info, success, warn } from './lib/banner.js';
import { installBundledSkills } from './lib/openclaw-skills.js';

const SKILLS_SRC = fileURLToPath(new URL('../skills', import.meta.url));

const result = installBundledSkills({
  sourceDir: SKILLS_SRC,
  env: process.env,
  osHome: homedir(),
  log: { ok: success, info, warn },
});

process.exit(result.failed.length > 0 ? 1 : 0);
