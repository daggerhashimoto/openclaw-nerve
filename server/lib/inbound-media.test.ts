/* @vitest-environment node */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockConfig = { gatewayUrl: 'ws://127.0.0.1:18789', home: '', auth: false };
vi.mock('./config.js', () => ({ config: mockConfig }));

const ENV_KEYS = ['NERVE_INBOUND_MEDIA_DIR', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH', 'OPENCLAW_PROFILE', 'OPENCLAW_HOME'] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nerve-inbound-'));
  for (const key of ENV_KEYS) delete process.env[key];
  mockConfig.gatewayUrl = 'ws://127.0.0.1:18789';
  mockConfig.home = root;
  vi.resetModules();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] == null) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  fs.rmSync(root, { recursive: true, force: true });
});

async function load() {
  return import('./inbound-media.js');
}

function makeInbound(files: Record<string, string> = {}): string {
  const dir = path.join(root, '.openclaw', 'media', 'inbound');
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}

describe('parseInboundMediaRef', () => {
  it('reads the id of a media://inbound reference', async () => {
    const { parseInboundMediaRef } = await load();
    expect(parseInboundMediaRef('media://inbound/probe---80cff79b-5311-4fb2-9b58-87afdbc29960.txt')).toBe('probe---80cff79b-5311-4fb2-9b58-87afdbc29960.txt');
    expect(parseInboundMediaRef('media://inbound/my%20file.pdf')).toBe('my file.pdf');
  });

  it('refuses anything that is not one name in the inbound store', async () => {
    const { parseInboundMediaRef } = await load();
    for (const ref of [
      '',
      'media://outbound/a.txt',
      'media://inbound/',
      'media://inbound/..',
      'media://inbound/../secret',
      'media://inbound/a/b.txt',
      'media://inbound/%2e%2e%2fsecret',
      'media://inbound/a%5Cb.txt',
      'media://inbound/a%00.txt',
      'media://inbound/.hidden',
      'media://inbound/a.txt?x=1',
      'media://inbound/a.txt#frag',
      'media://inbound/%E0%A4%A',
      '/etc/passwd',
      'file:///etc/passwd',
    ]) {
      expect(parseInboundMediaRef(ref), ref).toBeNull();
    }
  });
});

describe('where the files are', () => {
  it('is the media/inbound directory of OpenClaw\'s state, under the home directory by default', async () => {
    const { inboundMediaDir } = await load();
    expect(inboundMediaDir()).toBe(path.join(root, '.openclaw', 'media', 'inbound'));
  });

  async function stateDir() {
    vi.resetModules();
    return (await import('./openclaw-config.js')).resolveOpenClawStateDir();
  }

  it('follows OPENCLAW_STATE_DIR, and expands a ~ in it against the home', async () => {
    process.env.OPENCLAW_STATE_DIR = path.join(root, 'state');
    expect((await load()).inboundMediaDir()).toBe(path.join(root, 'state', 'media', 'inbound'));

    process.env.OPENCLAW_STATE_DIR = '~/custom-state';
    expect(await stateDir()).toBe(path.join(root, 'custom-state'));
  });

  it('is under ~/.openclaw-<profile> for a named OPENCLAW_PROFILE, and OPENCLAW_STATE_DIR still wins', async () => {
    process.env.OPENCLAW_PROFILE = 'work';
    expect(await stateDir()).toBe(path.join(root, '.openclaw-work'));
    expect((await load()).inboundMediaDir()).toBe(path.join(root, '.openclaw-work', 'media', 'inbound'));

    process.env.OPENCLAW_STATE_DIR = path.join(root, 'state');
    expect(await stateDir()).toBe(path.join(root, 'state'));
  });

  it('takes the profile `default`, in any case, and a name that is no valid profile, as no profile', async () => {
    for (const profile of ['default', 'DEFAULT', ' default ', '', '   ', '../escape', 'a/b', '-lead']) {
      process.env.OPENCLAW_PROFILE = profile;
      expect(await stateDir(), JSON.stringify(profile)).toBe(path.join(root, '.openclaw'));
    }
  });

  it('does not follow OPENCLAW_CONFIG_PATH, which can point outside the state directory', async () => {
    process.env.OPENCLAW_CONFIG_PATH = path.join(root, 'cfg', 'openclaw.json');
    expect(await stateDir()).toBe(path.join(root, '.openclaw'));
    expect((await load()).inboundMediaDir()).toBe(path.join(root, '.openclaw', 'media', 'inbound'));
  });

  it('builds its defaults from OPENCLAW_HOME when that is set', async () => {
    process.env.OPENCLAW_HOME = path.join(root, 'relocated');
    expect(await stateDir()).toBe(path.join(root, 'relocated', '.openclaw'));

    process.env.OPENCLAW_PROFILE = 'work';
    expect(await stateDir()).toBe(path.join(root, 'relocated', '.openclaw-work'));

    process.env.OPENCLAW_STATE_DIR = '~/from-state-dir';
    expect(await stateDir()).toBe(path.join(root, 'relocated', 'from-state-dir'));
  });

  it('ignores an OPENCLAW_HOME that is blank or the text undefined or null, and reads ~ in it as the user\'s home', async () => {
    for (const home of ['', '  ', 'undefined', 'null']) {
      process.env.OPENCLAW_HOME = home;
      expect(await stateDir(), JSON.stringify(home)).toBe(path.join(root, '.openclaw'));
    }
    process.env.OPENCLAW_HOME = '~/elsewhere';
    expect(await stateDir()).toBe(path.join(root, 'elsewhere', '.openclaw'));
  });

  it('can be named outright with NERVE_INBOUND_MEDIA_DIR', async () => {
    process.env.NERVE_INBOUND_MEDIA_DIR = path.join(root, 'mounted');
    expect((await load()).inboundMediaDir()).toBe(path.join(root, 'mounted'));
  });
});

describe('inboundDownloadsAvailable', () => {
  it('is true for a Gateway on this machine whose media directory exists', async () => {
    makeInbound();
    expect((await load()).inboundDownloadsAvailable()).toBe(true);
  });

  it('is false when the media directory is not there', async () => {
    expect((await load()).inboundDownloadsAvailable()).toBe(false);
  });

  it('is false for a Gateway on another host, even if this machine has such a directory', async () => {
    makeInbound();
    mockConfig.gatewayUrl = 'wss://gateway.example.com';
    expect((await load()).inboundDownloadsAvailable()).toBe(false);
    mockConfig.gatewayUrl = 'ws://10.0.0.5:18789';
    expect((await load()).inboundDownloadsAvailable()).toBe(false);
  });

  it('takes localhost and the IPv6 loopback as this machine', async () => {
    makeInbound();
    for (const url of ['ws://localhost:18789', 'ws://[::1]:18789', 'http://127.0.0.2:1']) {
      mockConfig.gatewayUrl = url;
      expect((await load()).inboundDownloadsAvailable(), url).toBe(true);
    }
  });

  it('is true for a remote Gateway when the directory is named outright', async () => {
    process.env.NERVE_INBOUND_MEDIA_DIR = makeInbound();
    mockConfig.gatewayUrl = 'wss://gateway.example.com';
    expect((await load()).inboundDownloadsAvailable()).toBe(true);
  });
});

describe('resolveInboundMediaFile', () => {
  it('finds a regular file directly inside the inbound directory', async () => {
    makeInbound({ 'notes---aa.txt': 'hello' });
    const result = await (await load()).resolveInboundMediaFile('media://inbound/notes---aa.txt');

    expect(result).toMatchObject({ ok: true, id: 'notes---aa.txt', size: 5 });
  });

  it('says a missing file is not found and a bad reference is invalid', async () => {
    makeInbound();
    const { resolveInboundMediaFile } = await load();

    expect(await resolveInboundMediaFile('media://inbound/absent.txt')).toEqual({ ok: false, reason: 'not-found' });
    expect(await resolveInboundMediaFile('media://inbound/../x')).toEqual({ ok: false, reason: 'invalid' });
  });

  it('does not follow a link out of the directory', async () => {
    const dir = makeInbound();
    const secret = path.join(root, 'secret.txt');
    fs.writeFileSync(secret, 'top secret');
    fs.symlinkSync(secret, path.join(dir, 'link---aa.txt'));
    fs.mkdirSync(path.join(root, 'elsewhere'));
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(dir, 'dirlink'));

    const { resolveInboundMediaFile } = await load();
    expect(await resolveInboundMediaFile('media://inbound/link---aa.txt')).toEqual({ ok: false, reason: 'not-found' });
    expect(await resolveInboundMediaFile('media://inbound/dirlink')).toEqual({ ok: false, reason: 'not-found' });
  });

  it('does not serve a directory', async () => {
    const dir = makeInbound();
    fs.mkdirSync(path.join(dir, 'staged'));
    expect(await (await load()).resolveInboundMediaFile('media://inbound/staged')).toEqual({ ok: false, reason: 'not-found' });
  });
});
