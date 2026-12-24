/**
 * GET /api/memories/text: MEMORY.md and the daily files as they are written, from this host or from
 * the gateway. The text is never changed, and a file that cannot be read is never left out quietly.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

interface Day { date: string | null; file: string; content: string; cut?: boolean }
interface Answer { ok: boolean; memory: string | null; days: Day[]; older: boolean; daily: string; error?: string }

describe('GET /api/memories/text', () => {
  let homeDir: string;
  let workspace: string;
  let memoryPath: string;
  let memoryDir: string;

  beforeEach(async () => {
    vi.resetModules();
    homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memories-text-test-'));
    workspace = path.join(homeDir, '.openclaw', 'workspace');
    memoryPath = path.join(workspace, 'MEMORY.md');
    memoryDir = path.join(workspace, 'memory');
    await fs.mkdir(memoryDir, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const mod of ['../lib/config.js', '../middleware/rate-limit.js', '../lib/gateway-client.js', './events.js', '../lib/gateway-rpc.js']) vi.doUnmock(mod);
    await fs.rm(homeDir, { recursive: true, force: true });
  });

  async function mount({ remote = false, limited = false, gatewayFilesGet = vi.fn() } = {}) {
    vi.doMock('../lib/config.js', () => ({
      config: { auth: false, port: 3000, host: '127.0.0.1', sslPort: 3443, home: homeDir, memoryPath, memoryDir, workspaceRemote: remote },
      SESSION_COOKIE_NAME: 'nerve_session_3000',
    }));
    if (!limited) {
      vi.doMock('../middleware/rate-limit.js', () => ({
        rateLimitGeneral: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
      }));
    }
    vi.doMock('../lib/gateway-client.js', () => ({ invokeGatewayTool: vi.fn(async () => ({})) }));
    vi.doMock('./events.js', () => ({ broadcast: vi.fn() }));
    vi.doMock('../lib/gateway-rpc.js', () => ({ gatewayFilesGet, gatewayFilesSet: vi.fn() }));
    const mod = await import('./memories.js');
    const app = new Hono();
    app.route('/', mod.default);
    return app;
  }

  async function read(app: Hono, query = ''): Promise<Answer> {
    const res = await app.request(`/api/memories/text${query}`);
    expect(res.status).toBe(200);
    return await res.json() as Answer;
  }

  const daily = (name: string, content: string | Buffer) => fs.writeFile(path.join(memoryDir, name), content);

  /** The day `count` days before 2026-12-31. */
  const dayBefore = (count: number) => new Date(Date.UTC(2026, 11, 31 - count)).toISOString().slice(0, 10);

  describe('on this host', () => {
    it.each([
      ['plain text', '# MEMORY.md\n\n## Launch\n- Signups close at 1,284.\n'],
      ['Windows line ends', '# MEMORY.md\r\n\r\n## Launch\r\n- One\r\n- Two'],
      ['mixed line ends', '## A\r\n- One\n- Two\r- Three\n\n\n'],
      ['emoji and other scripts', '## 🚀 Launch\n- 👩‍👩‍👧 family, 漢字, ığüşöç, e\u0301\n'],
      ['spaces and marks', '  \t## Odd  \n- **bold** and `code`   \n\n\n\n- "quoted" \\ back\u2028slash\n   '],
      ['a byte order mark', '\uFEFF# MEMORY.md\n'],
    ])('sends %s byte for byte', async (_name, text) => {
      await fs.writeFile(memoryPath, text);
      await daily('2026-11-23.md', text);

      const answer = await read(await mount());

      expect(Buffer.from(answer.memory!)).toEqual(await fs.readFile(memoryPath));
      expect(answer.days).toEqual([{ date: '2026-11-23', file: '2026-11-23', content: text }]);
      expect(Buffer.from(answer.days[0].content)).toEqual(Buffer.from(text));
    });

    it('sends every file of a day, a file without a date and an empty file', async () => {
      await fs.writeFile(memoryPath, '');
      await daily('2026-11-22.md', '');
      await daily('2026-11-23-standup.md', 'standup');
      await daily('2026-11-23.md', 'day');
      await daily('2026-11-23-0915.md', 'morning');
      await daily('people.md', 'Atlas');
      await daily('2026-13-45.md', 'no such day');
      await daily('2026-11-231.md', 'a number');

      expect(await read(await mount())).toEqual({
        ok: true,
        memory: '',
        days: [
          { date: '2026-11-23', file: '2026-11-23', content: 'day' },
          { date: '2026-11-23', file: '2026-11-23-standup', content: 'standup' },
          { date: '2026-11-23', file: '2026-11-23-0915', content: 'morning' },
          { date: '2026-11-22', file: '2026-11-22', content: '' },
          { date: null, file: '2026-11-231', content: 'a number' },
          { date: null, file: '2026-13-45', content: 'no such day' },
          { date: null, file: 'people', content: 'Atlas' },
        ],
        older: false,
        daily: 'ok',
      });
    });

    it('answers a workspace without notes with nothing, not with an error', async () => {
      await fs.rm(memoryDir, { recursive: true });
      expect(await read(await mount())).toEqual({ ok: true, memory: null, days: [], older: false, daily: 'ok' });
    });

    it('takes only .md files whose names the other notes routes take', async () => {
      await daily('2026-11-23.md', 'kept');
      await daily('2026-11-22 lunch.md', 'space');
      await daily('2026-11-21.txt', 'text');
      await daily('2026-11-20.md.tmp', 'half written');
      await daily('.md', 'no name');
      await fs.mkdir(path.join(memoryDir, '2026-11-19.md'));
      await fs.symlink(memoryDir, path.join(memoryDir, '2026-11-18.md'));

      const { days, older } = await read(await mount());
      expect(days.map(({ file }) => file)).toEqual(['2026-11-23']);
      expect(older).toBe(false);
    });

    it('sends the notes of the agent that was asked for', async () => {
      const research = path.join(homeDir, '.openclaw', 'workspace-research');
      await fs.mkdir(path.join(research, 'memory'), { recursive: true });
      await fs.writeFile(path.join(research, 'MEMORY.md'), 'research');
      await fs.writeFile(path.join(research, 'memory', '2026-11-23.md'), 'research day');
      await fs.writeFile(memoryPath, 'main');

      const app = await mount();
      const answer = await read(app, '?agentId=research');
      expect(answer.memory).toBe('research');
      expect(answer.days.map(({ content }) => content)).toEqual(['research day']);

      const invalid = await app.request('/api/memories/text?agentId=../bad');
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toEqual({ ok: false, error: 'Invalid agentId' });
    });

    it('sends the newest 14 of 400 daily files in under 200 ms, and files without a date with them', async () => {
      await Promise.all(Array.from({ length: 400 }, (_, i) => daily(`${dayBefore(i)}.md`, `## Day ${i}\n${'- A line of notes\n'.repeat(200)}`)));
      await daily('people.md', 'Atlas');
      const app = await mount();

      const started = performance.now();
      const answer = await read(app);
      const took = performance.now() - started;

      expect(answer.days.map(({ date }) => date)).toEqual([...Array.from({ length: 14 }, (_, i) => dayBefore(i)), null]);
      expect(answer.older).toBe(true);
      expect(took).toBeLessThan(200);
    });

    it('sends everything from the first day asked for, all files of that day included', async () => {
      for (let i = 0; i < 20; i += 1) await daily(`${dayBefore(i)}.md`, `day ${i}`);
      await daily(`${dayBefore(17)}-late.md`, 'late');
      await daily('people.md', 'Atlas');
      const app = await mount();

      const some = await read(app, `?from=${dayBefore(17)}`);
      expect(some.days.map(({ file }) => file)).toEqual([
        ...Array.from({ length: 18 }, (_, i) => dayBefore(i)), `${dayBefore(17)}-late`, 'people',
      ]);
      expect(some.older).toBe(true);

      const all = await read(app, `?from=${dayBefore(19)}`);
      expect(all.days).toHaveLength(22);
      expect(all.older).toBe(false);

      const none = await read(app, '?from=2027-06-01');
      expect(none.days.map(({ file }) => file)).toEqual(['people']);
      expect(none.older).toBe(true);
    });

    it.each(['', 'yesterday', '2026-02-30', '2026-11-1', '2026-11-10T00:00'])('refuses "%s" as the first day', async (from) => {
      const res = await (await mount()).request(`/api/memories/text?from=${encodeURIComponent(from)}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: 'Invalid from date' });
    });

    it('cuts a daily file at 100 KB, and says so', async () => {
      await daily('2026-11-23.md', 'a'.repeat(100_000));
      await daily('2026-11-22.md', 'a'.repeat(100_001));

      const { days } = await read(await mount());
      expect(days[0]).toEqual({ date: '2026-11-23', file: '2026-11-23', content: 'a'.repeat(100_000) });
      expect(days[1]).toEqual({ date: '2026-11-22', file: '2026-11-22', content: 'a'.repeat(100_000), cut: true });
    });

    // The limit falls before the character, after each of its bytes, and right behind it
    it.each([
      ['é', 0], ['é', 1], ['é', 2],
      ['漢', 0], ['漢', 1], ['漢', 2], ['漢', 3],
      ['🚀', 0], ['🚀', 1], ['🚀', 2], ['🚀', 3], ['🚀', 4],
    ])('never sends part of %s when the cut falls behind byte %i of it', async (char, bytesBefore) => {
      const text = 'a'.repeat(100_000 - bytesBefore);
      await daily('2026-11-23.md', `${text}${char}and more`);

      const [day] = (await read(await mount())).days;
      expect(day.cut).toBe(true);
      expect(day.content).toBe(bytesBefore === Buffer.byteLength(char) ? text + char : text);
    });

    it('stops at 2 MB with the newest days whole, and says that there are older ones', async () => {
      await fs.writeFile(memoryPath, '- "Quoted"\n'.repeat(1000));
      for (let i = 0; i < 25; i += 1) await daily(`${dayBefore(i)}.md`, `${i}\n`.padEnd(99_000, 'line\n'));
      await daily(`${dayBefore(25)}.md`, 'small enough, but older than one that was left out');

      const res = await (await mount()).request(`/api/memories/text?from=${dayBefore(25)}`);
      const body = await res.text();
      const answer = JSON.parse(body) as Answer;

      expect(Buffer.byteLength(body)).toBeLessThanOrEqual(2_000_000);
      expect(answer.older).toBe(true);
      expect(answer.days.length).toBeGreaterThan(10);
      expect(answer.days.map(({ date }) => date)).toEqual(answer.days.map((_, i) => dayBefore(i)));
      for (const day of answer.days) expect(day).not.toHaveProperty('cut');
    });

    it('refuses a MEMORY.md that alone is over 2 MB instead of sending half of it', async () => {
      await fs.writeFile(memoryPath, 'a'.repeat(2_000_001));
      const app = await mount();
      for (const text of ['a'.repeat(2_000_001), '\n'.repeat(1_500_000)]) {
        await fs.writeFile(memoryPath, text);
        const res = await app.request('/api/memories/text');
        expect(res.status).toBe(413);
        expect(await res.json()).toEqual({ ok: false, error: 'MEMORY.md is too large to show (max 2MB)' });
      }
    });

    it('names a file that cannot be read, and sends nothing else', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await fs.writeFile(memoryPath, 'fine');
      await daily('2026-11-23.md', 'fine');
      // A link to itself fails to open for every user, root included
      await fs.symlink('2026-11-22.md', path.join(memoryDir, '2026-11-22.md'));
      const app = await mount();

      const res = await app.request('/api/memories/text');
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ ok: false, error: 'Could not read memory/2026-11-22.md. Try again.' });

      // One that was not asked for is in nobody's way
      expect((await read(app, '?from=2026-11-23')).days).toHaveLength(1);
    });

    it('names MEMORY.md and the memory folder when they cannot be read', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const app = await mount();
      await fs.symlink('MEMORY.md', memoryPath);
      const memory = await app.request('/api/memories/text');
      expect(memory.status).toBe(500);
      expect(await memory.json()).toEqual({ ok: false, error: 'Could not read MEMORY.md. Try again.' });

      await fs.rm(memoryPath);
      await fs.rm(memoryDir, { recursive: true });
      await fs.writeFile(memoryDir, 'a file with the name of the folder');
      const folder = await app.request('/api/memories/text');
      expect(folder.status).toBe(500);
      expect(await folder.json()).toEqual({ ok: false, error: 'Could not read the memory folder. Try again.' });
    });

    it('goes on when a file is gone by the time it is read', async () => {
      await daily('2026-11-23.md', 'kept');
      await fs.symlink('deleted.md', path.join(memoryDir, '2026-11-22.md'));
      expect((await read(await mount())).days.map(({ file }) => file)).toEqual(['2026-11-23']);
    });

    it('gives file names the section routes take as date', async () => {
      await daily('2026-11-23-standup.md', '## Morning\n- Drafted the retro.\n');
      const app = await mount();
      const [day] = (await read(app)).days;

      const section = await app.request(`/api/memories/section?title=Morning&date=${day.file}`);
      expect(await section.json()).toEqual({ ok: true, content: '- Drafted the retro.' });
      const saved = await app.request('/api/memories/section', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Morning', content: '- Sent the retro.', baseContent: '- Drafted the retro.', date: day.file }),
      });
      expect(saved.status).toBe(200);
      expect((await read(app)).days[0].content).toBe('## Morning\n- Sent the retro.\n');
    });

    it('is rate limited like the other notes routes', async () => {
      const app = await mount({ limited: true });
      for (let i = 0; i < 60; i += 1) await read(app);
      expect((await app.request('/api/memories/text')).status).toBe(429);
    });
  });

  describe('on another machine', () => {
    const file = (content: string) => ({ name: 'MEMORY.md', path: 'MEMORY.md', missing: false, size: content.length, updatedAtMs: 1, content });

    it('sends MEMORY.md from the gateway, and never this host\'s files', async () => {
      await fs.writeFile(memoryPath, 'this host');
      await daily('2026-11-23.md', 'this host');
      const gatewayFilesGet = vi.fn(async () => file('## 🚀 Launch\r\n- Signups close.  \r\n'));

      expect(await read(await mount({ remote: true, gatewayFilesGet }), '?from=2026-11-01')).toEqual({
        ok: true, memory: '## 🚀 Launch\r\n- Signups close.  \r\n', days: [], older: false, daily: 'unavailable',
      });
      expect(gatewayFilesGet).toHaveBeenCalledWith('main', 'MEMORY.md');
    });

    it('says that there is no MEMORY.md', async () => {
      const answer = await read(await mount({ remote: true, gatewayFilesGet: vi.fn(async () => null) }));
      expect(answer).toEqual({ ok: true, memory: null, days: [], older: false, daily: 'unavailable' });
    });

    it('keeps the 2 MB limit', async () => {
      const app = await mount({ remote: true, gatewayFilesGet: vi.fn(async () => file('a'.repeat(2_000_001))) });
      expect((await app.request('/api/memories/text')).status).toBe(413);
    });

    it('gives the typed answer on a gateway that cannot read files', async () => {
      const absent = Object.assign(new Error('unknown method: agents.files.get'), { gatewayUnsupported: 'agents.files.get' });
      const answer = await read(await mount({ remote: true, gatewayFilesGet: vi.fn(async () => { throw absent; }) }));
      expect(answer).toEqual({
        memory: null, days: [], older: false, daily: 'unavailable',
        ok: false, code: 'gateway_unsupported', error: 'Not available on this gateway.', missing: 'agents.files.get',
      });
    });

    it('names MEMORY.md when the gateway fails to send it', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const app = await mount({ remote: true, gatewayFilesGet: vi.fn(async () => { throw new Error('timeout'); }) });
      const res = await app.request('/api/memories/text');
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ ok: false, error: 'Could not read MEMORY.md. Try again.' });
    });
  });
});
