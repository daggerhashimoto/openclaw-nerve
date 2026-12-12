import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

// Each Node test file runs in its own fork. Set the baseline before imports
// capture paths, not with vi.stubEnv: tests call vi.unstubAllEnvs() themselves.
const home = mkdtempSync(path.resolve(tmpdir(), 'nerve-test-home-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));

// Let individual fixtures change HOME or mock config.home without a higher
// priority state/config override silently redirecting their writes.
for (const key of Object.keys(process.env)) {
  if (key.startsWith('OPENCLAW_') || key.startsWith('NERVE_')) delete process.env[key];
}
for (const key of [
  'MEMORY_PATH', 'MEMORY_DIR', 'SESSIONS_DIR', 'FILE_BROWSER_ROOT',
  'WHISPER_MODEL_DIR', 'CODEX_DIR', 'CLAUDE_CONFIG_DIR',
  'HERMES_SIDECAR_HERMES_HOME', 'HERMES_SIDECAR_STATE_DIR', 'HERMES_SIDECAR_FRAME_LOG',
  'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
]) {
  delete process.env[key];
}
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.NERVE_PROJECT_ROOT = home; // Don't import legacy kanban data from the checkout.
// server/lib/config imports dotenv/config, which would otherwise refill deleted keys.
process.env.DOTENV_CONFIG_PATH = path.join(home, '.env');
