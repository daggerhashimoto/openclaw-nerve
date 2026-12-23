/**
 * Changes to notes, through PUT /api/memories/text, POST and DELETE: whatever is changed, every byte
 * outside of it stays, on this host and on the gateway, and nobody's text is written over quietly.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const CHANGED = 'The text changed since you read it';
const NOT_UTF8 = 'The file is not valid UTF-8, so saving would change other parts of it. Nothing was saved.';
const DAY = '2026-11-23-standup';

interface Sample {
  name: string;
  text: string;
  /** A daily file instead of MEMORY.md. */
  daily?: boolean;
  /** The file after POST adds "new" to section A. */
  added?: string;
  /** After DELETE of the bullet "one". */
  withoutOne?: string;
  /** After DELETE of section A. */
  withoutA: string;
}

const SAMPLES: Sample[] = [
  {
    name: 'a tidy file',
    text: '# M\n\n## A\n\n- one\n- two\n\n## B\n\n- three\n',
    added: '# M\n\n## A\n\n- one\n- two\n- new\n\n## B\n\n- three\n',
    withoutOne: '# M\n\n## A\n\n- two\n\n## B\n\n- three\n',
    withoutA: '# M\n\n## B\n\n- three\n',
  },
  {
    name: 'no blank line after the heading',
    text: '## A\n- one\n- two\n## B\n- three\n',
    added: '## A\n- one\n- two\n- new\n## B\n- three\n',
    withoutOne: '## A\n- two\n## B\n- three\n',
    withoutA: '## B\n- three\n',
  },
  {
    name: 'two blank lines in another section',
    text: '## A\n\n- one\n- two\n\n## B\n\n- three\n\n\n- four\n',
    added: '## A\n\n- one\n- two\n- new\n\n## B\n\n- three\n\n\n- four\n',
    withoutOne: '## A\n\n- two\n\n## B\n\n- three\n\n\n- four\n',
    withoutA: '## B\n\n- three\n\n\n- four\n',
  },
  {
    name: 'an indented first line',
    text: '## A\n\n  - one\n- two\n\n## B\n',
    added: '## A\n\n  - one\n- two\n- new\n\n## B\n',
    withoutOne: '## A\n\n- two\n\n## B\n',
    withoutA: '## B\n',
  },
  {
    name: 'mixed line ends',
    text: '## A\r\n\r\n- one\r\n- two\r\n\r\n## B\n\n- three\n',
    added: '## A\r\n\r\n- one\r\n- two\r\n- new\r\n\r\n## B\n\n- three\n',
    withoutOne: '## A\r\n\r\n- two\r\n\r\n## B\n\n- three\n',
    withoutA: '## B\n\n- three\n',
  },
  {
    name: 'no final newline',
    text: '## A\n\n- one\n- two',
    added: '## A\n\n- one\n- two\n- new',
    withoutOne: '## A\n\n- two',
    withoutA: '',
  },
  {
    name: 'the same name twice',
    text: '## A\n\n- x\n\n## A\n\n- one\n- two\n',
    added: '## A\n\n- x\n- new\n\n## A\n\n- one\n- two\n',
    withoutOne: '## A\n\n- x\n\n## A\n\n- two\n',
    withoutA: '## A\n\n- one\n- two\n',
  },
  {
    name: '## inside a code block',
    text: '## A\n\n- one\n\n```sh\n## not a heading\n\n\n- one\n```\n- two  \n\n## B\n',
    added: '## A\n\n- one\n\n```sh\n## not a heading\n\n\n- one\n```\n- two  \n- new\n\n## B\n',
    withoutOne: '## A\n\n\n```sh\n## not a heading\n\n\n- one\n```\n- two  \n\n## B\n',
    withoutA: '## B\n',
  },
  {
    name: 'text before the first heading of a daily file',
    daily: true,
    text: 'intro\n\n\nmore  \n## A\n\n- one\n- two\n',
    withoutA: 'intro\n\n\nmore  \n',
  },
  {
    name: 'emoji and Windows line ends',
    text: '# 🚀 M\r\n\r\nFamily 👩‍👩‍👧, 漢字\r\n\r\n## A\r\n- one\r\n- two 🎉\r\n\r\n\r\n## B\r\n- three',
    added: '# 🚀 M\r\n\r\nFamily 👩‍👩‍👧, 漢字\r\n\r\n## A\r\n- one\r\n- two 🎉\r\n- new\r\n\r\n\r\n## B\r\n- three',
    withoutOne: '# 🚀 M\r\n\r\nFamily 👩‍👩‍👧, 漢字\r\n\r\n## A\r\n- two 🎉\r\n\r\n\r\n## B\r\n- three',
    withoutA: '# 🚀 M\r\n\r\nFamily 👩‍👩‍👧, 漢字\r\n\r\n## B\r\n- three',
  },
];

interface Answer { ok: boolean; file?: string | null; content?: string; cut?: boolean; error?: string; code?: string }

describe('changing notes', () => {
  let homeDir: string;
  let workspace: string;
  let memoryPath: string;
  let memoryDir: string;
  let broadcast: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.resetModules();
    homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memories-save-test-'));
    workspace = path.join(homeDir, '.openclaw', 'workspace');
    memoryPath = path.join(workspace, 'MEMORY.md');
    memoryDir = path.join(workspace, 'memory');
    broadcast = vi.fn();
    await fs.mkdir(memoryDir, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const mod of ['../lib/config.js', '../middleware/rate-limit.js', '../lib/gateway-client.js', './events.js', '../lib/gateway-rpc.js']) vi.doUnmock(mod);
    await fs.rm(homeDir, { recursive: true, force: true });
  });

  async function mount({ remote = false, limited = false, gatewayFilesGet = vi.fn(), gatewayFilesSet = vi.fn() } = {}) {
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
    vi.doMock('./events.js', () => ({ broadcast }));
    vi.doMock('../lib/gateway-rpc.js', () => ({ gatewayFilesList: vi.fn(async () => []), gatewayFilesGet, gatewayFilesSet }));
    const app = new Hono();
    app.route('/', (await import('./memories.js')).default);
    app.route('/', (await import('./file-browser.js')).default);
    return app;
  }

  async function send(app: Hono, method: string, url: string, body: unknown): Promise<{ status: number; body: Answer }> {
    const res = await app.request(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Answer };
  }
  const put = (app: Hono, file: string | null, at: number, baseContent: string, content: string, more = {}) =>
    send(app, 'PUT', '/api/memories/text', { file, at, baseContent, content, ...more });
  const add = (app: Hono, section = 'A') => send(app, 'POST', '/api/memories', { text: 'new', section });
  const remove = (app: Hono, query: string, more = {}) => send(app, 'DELETE', '/api/memories', { query, type: 'item', ...more });

  /** The text of a file as the panel gets it. */
  async function read(app: Hono, file: string | null): Promise<string> {
    const answer = await (await app.request('/api/memories/text')).json() as { memory: string; days: Array<{ file: string; content: string }> };
    return file === null ? answer.memory : answer.days.find((day) => day.file === file)!.content;
  }

  /** The bytes of the file with the range replaced, taken from the bytes that were there. */
  function spliced(before: Buffer, text: string, at: number, base: string, content: string): Buffer {
    const start = Buffer.byteLength(text.slice(0, at));
    return Buffer.concat([before.subarray(0, start), Buffer.from(content), before.subarray(start + Buffer.byteLength(base))]);
  }

  const linesOf = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const lineEndOf = (line: string) => /\r?\n$/.exec(line)?.[0] ?? '';

  describe.each(SAMPLES)('$name', ({ text, daily = false, added, withoutOne, withoutA }) => {
    const file = daily ? DAY : null;
    let filePath: string;
    let app: Hono;

    beforeEach(async () => {
      filePath = daily ? path.join(memoryDir, `${DAY}.md`) : memoryPath;
      await fs.writeFile(filePath, text);
      app = await mount();
    });

    it('changes any line and nothing else', async () => {
      let at = 0;
      for (const line of linesOf(text)) {
        await fs.writeFile(filePath, text);
        const base = line.slice(0, line.length - lineEndOf(line).length) || line;
        const content = `${base.trimEnd()} 🎈 changed${base === line ? lineEndOf(line) : ''}`;
        expect(await read(app, file)).toBe(text);

        const saved = await put(app, file, at, base, content);
        const after = await fs.readFile(filePath);
        expect(after.equals(spliced(Buffer.from(text), text, at, base, content))).toBe(true);
        expect(saved).toEqual({ status: 200, body: { ok: true, file, content: after.toString() } });
        at += line.length;
      }
    });

    it('forgets any line, and Undo brings the file back byte for byte', async () => {
      const lines = linesOf(text);
      let at = 0;
      for (const [i, line] of lines.entries()) {
        await fs.writeFile(filePath, text);
        const forgotten = await put(app, file, at, line, '');
        expect(forgotten.status).toBe(200);
        expect((await fs.readFile(filePath)).equals(spliced(Buffer.from(text), text, at, line, ''))).toBe(true);
        expect(forgotten.body.content).toBe(await read(app, file));

        const next = lines[i + 1];
        const previous = lines[i - 1];
        const undone = next
          ? await put(app, file, at, next, line + next)
          : await put(app, file, at - previous.length, previous, previous + line);
        expect(undone.status).toBe(200);
        expect((await fs.readFile(filePath)).equals(Buffer.from(text))).toBe(true);
        at += line.length;
      }
    });

    it('adds a line behind any other, the last one without a line end too', async () => {
      const lines = linesOf(text);
      let at = 0;
      for (const [i, line] of lines.entries()) {
        await fs.writeFile(filePath, text);
        const content = lineEndOf(line) ? `${line}- added${lineEndOf(line)}` : `${line}${lineEndOf(lines[i - 1])}- added`;
        expect((await put(app, file, at, line, content)).status).toBe(200);
        expect((await fs.readFile(filePath)).equals(spliced(Buffer.from(text), text, at, line, content))).toBe(true);
        at += line.length;
      }
    });

    it('keeps the rest when a line is added or deleted by its name', async () => {
      if (added !== undefined) {
        expect((await add(app)).status).toBe(200);
        expect(await fs.readFile(filePath, 'utf8')).toBe(added);
        await fs.writeFile(filePath, text);
      }
      if (withoutOne !== undefined) {
        expect((await remove(app, 'one')).status).toBe(200);
        expect(await fs.readFile(filePath, 'utf8')).toBe(withoutOne);
        await fs.writeFile(filePath, text);
      }
      expect((await remove(app, 'A', daily ? { type: 'daily', date: DAY } : { type: 'section' })).status).toBe(200);
      expect(await fs.readFile(filePath, 'utf8')).toBe(withoutA);
    });
  });

  describe('PUT /api/memories/text', () => {
    it('reaches the opening text, and the second of two sections with the same name', async () => {
      const text = 'intro\n\n## A\n- same\n\n## A\n- same\n';
      await fs.writeFile(memoryPath, text);
      const app = await mount();
      expect((await put(app, null, 0, 'intro', 'Intro')).status).toBe(200);
      expect((await put(app, null, text.lastIndexOf('- same'), '- same', '- other')).status).toBe(200);
      expect(await fs.readFile(memoryPath, 'utf8')).toBe('Intro\n\n## A\n- same\n\n## A\n- other\n');
    });

    it('goes on with the text it answered, also after an agent added a line', async () => {
      await fs.writeFile(memoryPath, '## A\n- one\n- two\n');
      const app = await mount();
      const text = await read(app, null);
      await fs.appendFile(memoryPath, '- from the agent\n');

      const first = await put(app, null, text.indexOf('- one'), '- one', '- the first');
      expect(first.body.content).toBe('## A\n- the first\n- two\n- from the agent\n');
      const second = await put(app, null, first.body.content!.indexOf('- two'), '- two', '- the second');
      expect(second.body.content).toBe('## A\n- the first\n- the second\n- from the agent\n');
      expect(await fs.readFile(memoryPath, 'utf8')).toBe(second.body.content);
    });

    it('writes nothing when the place reads otherwise, also when the text stands further down', async () => {
      const app = await mount();
      const onDisk = '- new on top\n- one\n- two\n';
      await fs.writeFile(memoryPath, onDisk);
      expect(await put(app, null, 0, '- one', '- 1')).toEqual({ status: 409, body: { ok: false, error: CHANGED } });
      expect(await fs.readFile(memoryPath, 'utf8')).toBe(onDisk);
      expect(broadcast).not.toHaveBeenCalled();
    });

    it('fills an empty file, and undoes the forgetting of its only line', async () => {
      await fs.writeFile(memoryPath, '- only 🚀');
      const app = await mount();
      expect((await put(app, null, 0, '- only 🚀', '')).body).toEqual({ ok: true, file: null, content: '' });
      expect((await put(app, null, 0, '', '- only 🚀')).status).toBe(200);
      expect(await fs.readFile(memoryPath, 'utf8')).toBe('- only 🚀');
      expect((await put(app, null, 0, '', 'x')).status).toBe(400);
    });

    it('tells the panels which file of which agent changed, and only when it did', async () => {
      const research = path.join(homeDir, '.openclaw', 'workspace-research', 'memory');
      await fs.mkdir(research, { recursive: true });
      await fs.writeFile(path.join(research, `${DAY}.md`), '- one\n');
      await fs.writeFile(path.join(memoryDir, `${DAY}.md`), '- one\n');
      const app = await mount();

      expect((await put(app, DAY, 0, '- one', '- one', { agentId: 'research' })).status).toBe(200);
      expect(broadcast).not.toHaveBeenCalled();
      expect((await put(app, DAY, 0, '- one', '- 1', { agentId: 'research' })).status).toBe(200);
      expect(broadcast.mock.calls).toEqual([['memory.changed', { source: 'api', action: 'update', file: `${DAY}.md`, agentId: 'research' }]]);
      expect(await fs.readFile(path.join(research, `${DAY}.md`), 'utf8')).toBe('- 1\n');
      expect(await fs.readFile(path.join(memoryDir, `${DAY}.md`), 'utf8')).toBe('- one\n');
    });

    it('never makes a file', async () => {
      const app = await mount();
      await fs.rm(memoryDir, { recursive: true });
      for (const file of [null, DAY, '..']) {
        expect(await put(app, file, 0, '', '- one\n')).toEqual({ status: 404, body: { ok: false, error: 'File not found' } });
      }
      expect(await fs.readdir(workspace)).toEqual([]);
    });

    it('answers 404 when the file goes between the read and the write', async () => {
      await fs.writeFile(memoryPath, '- one\n');
      const app = await mount();
      vi.spyOn(fs, 'realpath').mockImplementationOnce(async (target) => {
        await fs.rm(String(target));
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      });
      expect((await put(app, null, 0, '- one', '- 1')).status).toBe(404);
      expect(await fs.readdir(workspace)).toEqual(['memory']);
    });

    it.each([
      ['a path', { file: '../MEMORY' }],
      ['a folder', { file: 'a/b' }],
      ['a name the read route leaves out', { file: 'lunch notes' }],
      ['an empty name', { file: '' }],
      ['no file', { file: undefined }],
      ['a negative place', { at: -1 }],
      ['half a place', { at: 0.5 }],
      ['no base', { baseContent: undefined }],
      ['no text', { content: undefined }],
      ['too much text', { content: 'a'.repeat(2_000_001) }],
      ['an agent that cannot exist', { agentId: '../bad' }],
    ])('refuses %s', async (_name, wrong) => {
      await fs.writeFile(memoryPath, '- one\n');
      const app = await mount();
      expect((await put(app, null, 0, '- one', '- 1', wrong)).status).toBe(400);
      expect(await fs.readFile(memoryPath, 'utf8')).toBe('- one\n');
    });

    it('does not make a file larger than the read route can send, and can always make it smaller', async () => {
      const text = `- one\n${'a'.repeat(1_999_900)}`;
      await fs.writeFile(memoryPath, text);
      const app = await mount();
      expect(await read(app, null)).toBe(text);
      expect(await put(app, null, 0, '- one', `- ${'1'.repeat(200)}`)).toEqual({
        status: 413, body: { ok: false, error: 'The file would be too large (max 2MB)' },
      });
      expect(await fs.readFile(memoryPath, 'utf8')).toBe(text);
      expect((await put(app, null, 0, '- one', '- 1')).status).toBe(200);
      expect((await read(app, null)).length).toBe(text.length - 2);
    });

    describe('in a daily file that was cut', () => {
      const line = '- a line of notes 漢🚀\n';
      const daily = () => path.join(memoryDir, `${DAY}.md`);

      it('changes a line before the cut and keeps what was not sent', async () => {
        const text = line.repeat(6000);
        await fs.writeFile(daily(), text);
        const app = await mount();
        const sent = await read(app, DAY);
        expect(sent.length).toBeLessThan(text.length);

        const at = line.length * 100;
        const saved = await put(app, DAY, at, line, '- changed\n');
        const after = await fs.readFile(daily());
        expect(after.equals(spliced(Buffer.from(text), text, at, line, '- changed\n'))).toBe(true);
        expect(saved.body).toMatchObject({ ok: true, file: DAY, cut: true });
        expect(saved.body.content).toBe(await read(app, DAY));
      });

      it('does not change a line that was sent in part, or one that was not sent', async () => {
        const text = line.repeat(6000);
        await fs.writeFile(daily(), text);
        const app = await mount();
        const sent = await read(app, DAY);
        const part = sent.slice(sent.lastIndexOf('\n') + 1);
        expect(line.startsWith(part) && part !== '' && part !== line).toBe(true);

        for (const [at, base] of [[sent.length - part.length, part], [line.length * 5999, line], [sent.length - part.length, line]] as const) {
          expect((await put(app, DAY, at, base, '')).status).toBe(400);
        }
        expect(await fs.readFile(daily(), 'utf8')).toBe(text);
      });

      it('changes the last line that was sent when the cut falls right behind it', async () => {
        const ten = '- 9 bytes\n';
        await fs.writeFile(daily(), ten.repeat(10_001));
        const app = await mount();
        expect(await read(app, DAY)).toBe(ten.repeat(10_000));
        const saved = await put(app, DAY, 99_990, ten, '');
        expect(saved).toEqual({ status: 200, body: { ok: true, file: DAY, content: ten.repeat(10_000) } });
      });
    });

    it('is rate limited like the other notes routes', async () => {
      await fs.writeFile(memoryPath, '- one\n');
      const app = await mount({ limited: true });
      for (let i = 0; i < 60; i += 1) expect((await put(app, null, 0, '- one', '- one')).status).toBe(200);
      const res = await app.request('/api/memories/text', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      expect(res.status).toBe(429);
    });
  });

  it('leaves a file that is not UTF-8 as it is, and says why', async () => {
    const bytes = Buffer.concat([Buffer.from('## A\n- one\n- caf'), Buffer.from([0xe9]), Buffer.from('\n')]);
    await fs.writeFile(memoryPath, bytes);
    const app = await mount();
    const refused = { status: 422, body: { ok: false, error: NOT_UTF8 } };
    expect(await put(app, null, 5, '- one', '- 1')).toEqual(refused);
    expect(await add(app)).toEqual(refused);
    expect(await remove(app, 'one')).toEqual(refused);
    expect((await fs.readFile(memoryPath)).equals(bytes)).toBe(true);
    expect(broadcast).not.toHaveBeenCalled();

    // The character itself is text like any other
    await fs.writeFile(memoryPath, '- one\n- caf\uFFFD\n');
    expect((await put(app, null, 0, '- one', '- 1')).status).toBe(200);
  });

  it('lists what can be deleted: nothing in a code block is a section or an item', async () => {
    await fs.writeFile(memoryPath, '## A\n```sh\n## not a heading\n- not an item\n```\n- two\n');
    await fs.writeFile(path.join(memoryDir, '2026-11-23.md'), '# Monday\n```\n## not a heading\n```\n');
    const app = await mount();
    expect(await (await app.request('/api/memories')).json()).toEqual([
      { type: 'section', text: 'A' }, { type: 'item', text: 'two' }, { type: 'daily', date: '2026-11-23', text: 'Monday' },
    ]);
    expect((await remove(app, 'not a heading', { type: 'section' })).status).toBe(404);
    expect((await remove(app, 'not an item')).status).toBe(404);
    expect((await remove(app, 'two', { section: 'A' })).status).toBe(200);
    expect(await fs.readFile(memoryPath, 'utf8')).toBe('## A\n```sh\n## not a heading\n- not an item\n```\n');
    expect((await remove(app, 'Monday', { type: 'daily', date: '2026-11-23' })).status).toBe(200);
    expect(await fs.readdir(memoryDir)).toEqual([]);
  });

  describe('two at once', () => {
    const text = '## A\n- one\n- two\n';

    it('lets one of two windows change a line', async () => {
      const app = await mount();
      for (let round = 0; round < 20; round += 1) {
        await fs.writeFile(memoryPath, text);
        const saves = await Promise.all([put(app, null, 5, '- one', '- window A'), put(app, null, 5, '- one', '- window B')]);
        expect(saves.map(({ status }) => status).sort()).toEqual([200, 409]);
        expect(await fs.readFile(memoryPath, 'utf8')).toBe(text.replace('- one', saves[0].status === 200 ? '- window A' : '- window B'));
      }
    });

    it('keeps an added line, a deleted one and a changed one', async () => {
      const app = await mount();
      for (let round = 0; round < 20; round += 1) {
        await fs.writeFile(memoryPath, text);
        const all = await Promise.all([put(app, null, 5, '- one', '- 1'), add(app), remove(app, 'two')]);
        expect(all.map(({ status }) => status)).toEqual([200, 200, 200]);
        expect(await fs.readFile(memoryPath, 'utf8')).toBe('## A\n- 1\n- new\n');
      }
    });

    it('loses nothing to a save of the same file from its tab', async () => {
      const app = await mount();
      for (let round = 0; round < 20; round += 1) {
        await fs.writeFile(memoryPath, text);
        await fs.utimes(memoryPath, 1_700_000_000, 1_700_000_000);
        const tab = send(app, 'PUT', '/api/files/write', {
          path: 'MEMORY.md', content: `${text}- from the tab\n`, expectedMtime: 1_700_000_000_000, source: 'local',
        });
        const [saved, fromTab] = await Promise.all([put(app, null, 5, '- one', '- 1'), tab]);
        expect(saved.status).toBe(200);
        expect(await fs.readFile(memoryPath, 'utf8')).toBe(`## A\n- 1\n- two\n${fromTab.status === 200 ? '- from the tab\n' : ''}`);
      }
    });
  });

  describe('on another machine', () => {
    type GatewayFile = { name: string; path: string; missing: boolean; size: number; updatedAtMs: number; content: string; hash: string };
    const sha256 = (content: string | Buffer) => createHash('sha256').update(content).digest('hex');

    /** A gateway that keeps MEMORY.md and refuses a write over another hash, as OpenClaw does. */
    function gateway(content: string | Buffer | null, form = (text: string) => text) {
      const make = (text: string | Buffer): GatewayFile => ({
        name: 'MEMORY.md', path: 'MEMORY.md', missing: false, size: text.length, updatedAtMs: 1, content: text.toString(), hash: sha256(text),
      });
      let file = content === null ? null : make(content);
      return {
        write: (text: string) => { file = make(text); },
        content: () => file?.content ?? null,
        gatewayFilesGet: vi.fn(async (): Promise<GatewayFile | null> => file),
        gatewayFilesSet: vi.fn(async (_agent: string, _name: string, text: string, expectedHash?: string): Promise<GatewayFile | undefined> => {
          if (expectedHash && expectedHash !== file?.hash) throw Object.assign(new Error('changed'), { fileConflict: true });
          file = make(form(text));
          return file;
        }),
      };
    }

    it.each(SAMPLES.filter(({ daily }) => !daily))('changes one place of MEMORY.md on the gateway: $name', async ({ text, added, withoutOne, withoutA }) => {
      const remote = gateway(text);
      const app = await mount({ remote: true, ...remote });
      const at = text.indexOf('- one');
      expect(await put(app, null, at, '- one', '- 🎈')).toEqual({
        status: 200, body: { ok: true, file: null, content: text.replace('- one', '- 🎈') },
      });
      expect(remote.gatewayFilesSet).toHaveBeenCalledWith('main', 'MEMORY.md', text.replace('- one', '- 🎈'), sha256(text));
      expect(broadcast).toHaveBeenCalledWith('memory.changed', { source: 'api', action: 'update', file: 'MEMORY.md', agentId: 'main' });
      expect((await put(app, null, at, '- one', '- 🎈')).status).toBe(409);

      for (const [change, expected] of [
        [() => add(app), added], [() => remove(app, 'one'), withoutOne], [() => remove(app, 'A', { type: 'section' }), withoutA],
      ] as const) {
        remote.write(text);
        expect((await change()).status).toBe(200);
        expect(remote.content()).toBe(expected);
      }
      expect(await fs.readdir(workspace)).toEqual(['memory']);
    });

    it('writes over nobody when the file changes between the check and the save', async () => {
      const text = '## A\n- one\n';
      const remote = gateway(text);
      const app = await mount({ remote: true, ...remote });
      for (const change of [() => put(app, null, 5, '- one', '- 1'), () => add(app), () => remove(app, 'one')]) {
        remote.write(text);
        remote.gatewayFilesGet.mockImplementationOnce(async () => {
          const before = { name: 'MEMORY.md', path: 'MEMORY.md', missing: false, size: 1, updatedAtMs: 1, content: text, hash: sha256(text) };
          remote.write(`${text}- from the agent\n`);
          return before;
        });
        expect(await change()).toEqual({ status: 409, body: { ok: false, error: 'MEMORY.md changed while it was being saved. Try again.' } });
        expect(remote.content()).toBe(`${text}- from the agent\n`);
      }
      expect(broadcast).not.toHaveBeenCalled();
    });

    it('answers the text the gateway stored when it writes a file in its own form', async () => {
      const remote = gateway('## General\n- one\n', (text) => text.replace(/\n+/g, '\n'));
      const app = await mount({ remote: true, ...remote });
      expect((await put(app, null, 11, '- one\n', '- one\n\n\n- two\n')).body).toEqual({ ok: true, file: null, content: '## General\n- one\n- two\n' });
    });

    it('refuses a file that is not UTF-8, which the gateway sends with other characters', async () => {
      const remote = gateway(Buffer.concat([Buffer.from('- one\n- caf'), Buffer.from([0xe9])]));
      const app = await mount({ remote: true, ...remote });
      const refused = { status: 422, body: { ok: false, error: NOT_UTF8 } };
      expect(await put(app, null, 0, '- one', '- 1')).toEqual(refused);
      expect(await add(app)).toEqual(refused);
      expect(await remove(app, 'one')).toEqual(refused);
      expect(remote.gatewayFilesSet).not.toHaveBeenCalled();

      remote.write('- one\n- caf\uFFFD\n');
      expect((await put(app, null, 0, '- one', '- 1')).status).toBe(200);
    });

    it('has no daily files, and makes no MEMORY.md', async () => {
      const remote = gateway(null);
      const app = await mount({ remote: true, ...remote });
      expect(await put(app, DAY, 0, '- one', '- 1')).toEqual({
        status: 501, body: { ok: false, error: 'Daily memory files are not supported for remote workspaces', code: 'REMOTE_WORKSPACE' },
      });
      expect(await put(app, null, 0, '', '- 1')).toEqual({ status: 404, body: { ok: false, error: 'File not found' } });
      expect(remote.gatewayFilesSet).not.toHaveBeenCalled();
    });

    it('says so on a gateway that lacks a method, refuses the write, or does not answer', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const remote = gateway('- one\n');
      const app = await mount({ remote: true, ...remote });
      const change = () => put(app, null, 0, '- one', '- 1');
      const absent = (method: string) => Object.assign(new Error(`unknown method: ${method}`), { gatewayUnsupported: method });

      remote.gatewayFilesGet.mockRejectedValueOnce(absent('agents.files.get'));
      expect(await change()).toMatchObject({ status: 501, body: { code: 'gateway_unsupported', missing: 'agents.files.get' } });
      remote.gatewayFilesSet.mockRejectedValueOnce(absent('agents.files.set'));
      expect(await change()).toMatchObject({ status: 501, body: { code: 'gateway_unsupported', missing: 'agents.files.set' } });
      remote.gatewayFilesSet.mockRejectedValueOnce(Object.assign(new Error('memory content blocked'), { name: 'GatewayRpcResponseError' }));
      expect(await change()).toEqual({ status: 422, body: { ok: false, error: 'memory content blocked' } });
      remote.gatewayFilesSet.mockRejectedValueOnce(new Error('timeout'));
      expect(await change()).toEqual({ status: 500, body: { ok: false, error: 'Failed to save the note' } });
      expect(remote.content()).toBe('- one\n');
    });
  });
});
