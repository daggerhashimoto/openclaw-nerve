/** Tests for the GET /api/channels endpoint. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import fs from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';

describe('GET /api/channels', () => {
  let tempDir: string;
  let configPath: string;
  const originalConfigPath = process.env.OPENCLAW_CONFIG_PATH;

  beforeEach(async () => {
    vi.resetModules();
    tempDir = await fs.mkdtemp(join(os.tmpdir(), 'nerve-channels-test-'));
    configPath = join(tempDir, 'moved', 'openclaw.json');
    process.env.OPENCLAW_CONFIG_PATH = configPath;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (originalConfigPath === undefined) delete process.env.OPENCLAW_CONFIG_PATH;
    else process.env.OPENCLAW_CONFIG_PATH = originalConfigPath;
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function buildApp() {
    vi.doMock('../middleware/rate-limit.js', () => ({
      rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
    }));

    const mod = await import('./channels.js');
    const app = new Hono();
    app.route('/', mod.default);
    return app;
  }

  async function writeConfig(text: string) {
    await fs.mkdir(join(tempDir, 'moved'), { recursive: true });
    await fs.writeFile(configPath, text);
  }

  async function getChannels(app: Hono): Promise<string[]> {
    const res = await app.request('/api/channels');
    expect(res.status).toBe(200);
    return ((await res.json()) as { channels: string[] }).channels;
  }

  it('reads the config from the path OPENCLAW_CONFIG_PATH names and leaves out webchat', async () => {
    await writeConfig(JSON.stringify({ channels: { telegram: {}, webchat: {}, whatsapp: {} } }));
    const app = await buildApp();
    expect(await getChannels(app)).toEqual(['telegram', 'whatsapp']);
  });

  it('reads a JSON5 config with comments and trailing commas', async () => {
    await writeConfig(`{
      // OpenClaw writes its config as JSON5
      channels: {
        telegram: { botToken: 'x', },
        discord: {},
      },
    }`);
    const app = await buildApp();
    expect(await getChannels(app)).toEqual(['telegram', 'discord']);
  });

  it('answers an empty list, and keeps it, when the config has no channels', async () => {
    await writeConfig(JSON.stringify({ agents: {} }));
    const app = await buildApp();
    expect(await getChannels(app)).toEqual([]);

    await writeConfig(JSON.stringify({ channels: { telegram: {} } }));
    expect(await getChannels(app)).toEqual([]);
  });

  it('does not cache a failed read as an empty list', async () => {
    const app = await buildApp();

    // No config file yet: the answer is empty, but only for this request
    expect(await getChannels(app)).toEqual([]);

    await writeConfig(JSON.stringify({ channels: { telegram: {} } }));
    expect(await getChannels(app)).toEqual(['telegram']);
  });

  it('does not cache a config that fails to parse', async () => {
    await writeConfig('{ channels: ');
    const app = await buildApp();
    expect(await getChannels(app)).toEqual([]);

    await writeConfig(JSON.stringify({ channels: { discord: {} } }));
    expect(await getChannels(app)).toEqual(['discord']);
  });

  it('caches a good answer for later requests', async () => {
    await writeConfig(JSON.stringify({ channels: { telegram: {} } }));
    const app = await buildApp();
    expect(await getChannels(app)).toEqual(['telegram']);

    await writeConfig(JSON.stringify({ channels: { discord: {} } }));
    expect(await getChannels(app)).toEqual(['telegram']);
  });
});
