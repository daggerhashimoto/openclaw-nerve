/**
 * The Memory page's own reading and saving, run against the real route with real files: every change is
 * checked byte for byte outside the line it is about.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { addMemory, loadNotes, notesOf, resetNotes, saveNotes } from '../../src/features/memory/agentNotes';
import { lineLeftBy, lineAddress, planChange, planUndo, type LineAddress, type NotesChange } from '../../src/features/memory/notesEdit';
import type { NotesFileName, NotesWrite } from '../../src/features/memory/notesApi';
import { parseNotes } from '../../src/features/memory/notesFile';

const MEMORY = [
  '# MEMORY.md', '', 'Kept before the first heading.', '', '## Team', '', '- Planning is Monday at 09:00  ', '- Bo owns the *release* checks', '  - and signs them',
  '    1. on Friday', '', '\t', '| Who | What |', '|---|:--|', '| Ada | Plans |', '', '```sh', '## not a heading', 'npm test', '```', '', '## Team', '- Planning is Monday at 09:00', '', '',
  '## Numbers', '1. First', '2. Second', '', '> quoted', '',
].join('\n');

describe('the Memory page on the real route', () => {
  let home: string;
  let memoryPath: string;
  let memoryDir: string;
  let app: Hono;
  let stored: ReturnType<typeof vi.fn>;
  /** Runs once, between what the page read and what it writes. */
  let meanwhile: (() => Promise<void>) | null;
  /** Lets a request through and loses its answer. */
  let loseAnswer: boolean;

  beforeEach(async () => {
    vi.resetModules();
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'memories-client-test-'));
    const workspace = path.join(home, '.openclaw', 'workspace');
    memoryPath = path.join(workspace, 'MEMORY.md');
    memoryDir = path.join(workspace, 'memory');
    await fs.mkdir(memoryDir, { recursive: true });
    stored = vi.fn(async () => ({}));
    vi.doMock('../lib/config.js', () => ({
      config: { auth: false, port: 3000, host: '127.0.0.1', sslPort: 3443, home, memoryPath, memoryDir, workspaceRemote: false },
      SESSION_COOKIE_NAME: 'nerve_session_3000',
    }));
    vi.doMock('../middleware/rate-limit.js', () => ({ rateLimitGeneral: (_c: unknown, next: () => Promise<void>) => next() }));
    vi.doMock('../lib/gateway-client.js', () => ({ invokeGatewayTool: stored }));
    vi.doMock('./events.js', () => ({ broadcast: vi.fn() }));
    vi.doMock('../lib/gateway-rpc.js', () => ({ gatewayFilesGet: vi.fn(), gatewayFilesSet: vi.fn() }));
    app = new Hono();
    app.route('/', (await import('./memories.js')).default);
    meanwhile = null;
    loseAnswer = false;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (init?.method && meanwhile) {
        const run = meanwhile;
        meanwhile = null;
        await run();
      }
      const res = await app.request(url, init);
      if (init?.method && loseAnswer) {
        loseAnswer = false;
        throw new TypeError('Failed to fetch');
      }
      return res;
    });
    resetNotes();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const mod of ['../lib/config.js', '../middleware/rate-limit.js', '../lib/gateway-client.js', './events.js', '../lib/gateway-rpc.js']) vi.doUnmock(mod);
    await fs.rm(home, { recursive: true, force: true });
  });

  const fileOf = (file: NotesFileName) => (file === null ? memoryPath : path.join(memoryDir, `${file}.md`));
  const bytes = (file: NotesFileName) => fs.readFile(fileOf(file), 'utf8');
  const held = (file: NotesFileName) => {
    const { notes } = notesOf('main');
    return (file === null ? notes?.memory : notes?.days.find((day) => day.file === file)?.content) ?? '';
  };

  /** Writes a file and reads it as the page does. */
  async function open(text: string, file: NotesFileName = null) {
    await fs.writeFile(fileOf(file), text);
    await loadNotes('main', '2020-01-01');
    expect(held(file)).toBe(text);
  }

  function line(words: string, file: NotesFileName = null, skip = 0): LineAddress {
    const notes = parseNotes(held(file));
    const found = notes.sections.flatMap((section) => section.lines.map((entry) => ({ section, entry }))).filter(({ entry }) => entry.text === words)[skip];
    if (!found) throw new Error(`No line reads ${words}`);
    return lineAddress(notes, found.section, found.entry);
  }

  const save = (change: NotesChange, file: NotesFileName = null) => saveNotes('main', file, (text) => planChange(text, change));

  /** The page has the same text as the file after every save. */
  async function saved(write: NotesWrite, file: NotesFileName = null): Promise<string> {
    if (write.result !== 'saved') throw new Error(`Expected a save, got ${JSON.stringify(write)}`);
    const text = await bytes(file);
    expect(held(file)).toBe(text);
    return text;
  }

  it('changes one line, and nothing of the nested bullets, the table and the code below it', async () => {
    await open(MEMORY);
    const after = await saved(await save({ kind: 'change', line: line('Planning is Monday at 09:00'), text: 'Planning is\nTuesday at 10:00' }));
    expect(after).toBe(MEMORY.replace('Monday at 09:00  ', 'Tuesday at 10:00  '));
    const nested = await saved(await save({ kind: 'change', line: line('Bo owns the *release* checks'), text: 'Ada does' }));
    expect(nested).toBe(after.replace('Bo owns the *release* checks', 'Ada does'));
  });

  it('forgets a line and puts every byte back', async () => {
    await open(MEMORY);
    const write = await save({ kind: 'forget', line: line('Bo owns the *release* checks') });
    expect(await saved(write)).toBe(MEMORY.replace('- Bo owns the *release* checks\n  - and signs them\n    1. on Friday\n', ''));
    if (write.result !== 'saved') return;
    await saved(await saveNotes('main', null, (text) => planUndo(text, write.undo)));
    expect(await bytes(null)).toBe(MEMORY);
  });

  it('changes the second of two sections of one name', async () => {
    await open(MEMORY);
    const after = await saved(await save({ kind: 'change', line: line('Planning is Monday at 09:00', null, 1), text: 'Two' }));
    const at = MEMORY.lastIndexOf('- Planning is Monday at 09:00');
    expect(after).toBe(`${MEMORY.slice(0, at)}- Two${MEMORY.slice(at + '- Planning is Monday at 09:00'.length)}`);
  });

  it('keeps Windows line ends, mixed ones, and a missing one at the end', async () => {
    const text = '\uFEFF# 22 November\r\n\r\n- One 🙂\r\n- Two\n\n- Three\r\n- Four';
    await open(text, '2026-11-22');
    expect(await saved(await save({ kind: 'change', line: line('One 🙂', '2026-11-22'), text: 'Eins 🙃' }, '2026-11-22'), '2026-11-22')).toBe(text.replace('One 🙂', 'Eins 🙃'));
    expect(await saved(await save({ kind: 'add', section: { title: null, occurrence: 0 }, text: 'Five' }, '2026-11-22'), '2026-11-22'))
      .toBe(`${text.replace('One 🙂', 'Eins 🙃')}\r\n- Five`);
  });

  it('keeps what an agent adds to the section while somebody edits another line of it', async () => {
    await open(MEMORY);
    meanwhile = () => fs.writeFile(memoryPath, MEMORY.replace('- Bo owns', '- Cem is on leave\n- Bo owns'));
    const after = await saved(await save({ kind: 'change', line: line('Planning is Monday at 09:00'), text: 'Mine' }));
    expect(after).toBe(MEMORY.replace('Planning is Monday at 09:00', 'Mine').replace('- Bo owns', '- Cem is on leave\n- Bo owns'));
  });

  it('writes nothing when the line itself was changed, and has the newer text', async () => {
    await open(MEMORY);
    const theirs = MEMORY.replace('Planning is Monday at 09:00', 'Planning is off');
    meanwhile = () => fs.writeFile(memoryPath, theirs);
    expect((await save({ kind: 'change', line: line('Planning is Monday at 09:00'), text: 'Mine' })).result).toBe('changed');
    expect(await bytes(null)).toBe(theirs);
    expect(held(null)).toBe(theirs);
  });

  it('puts a forgotten line back beside what was added in the meantime', async () => {
    await open(MEMORY);
    const write = await save({ kind: 'forget', line: line('First') });
    if (write.result !== 'saved') throw new Error(write.result);
    await fs.writeFile(memoryPath, (await bytes(null)).replace('2. Second', '2. Second\n3. Third'));
    await saved(await saveNotes('main', null, (text) => planUndo(text, write.undo)));
    expect(await bytes(null)).toBe(MEMORY.replace('2. Second', '2. Second\n3. Third'));
  });

  it('keeps two saves apart that are asked for at once', async () => {
    await open(MEMORY);
    const [one, two] = await Promise.all([
      save({ kind: 'change', line: line('First'), text: 'Eins, and a good deal longer' }),
      save({ kind: 'forget', line: line('Second') }),
    ]);
    expect([one.result, two.result]).toEqual(['saved', 'saved']);
    expect(await bytes(null)).toBe(MEMORY.replace('First', 'Eins, and a good deal longer').replace('2. Second\n', ''));
  });

  it('asks the file when the answer to a save got lost', async () => {
    await open(MEMORY);
    loseAnswer = true;
    await saved(await save({ kind: 'forget', line: line('First') }));
    expect(await bytes(null)).toBe(MEMORY.replace('1. First\n', ''));
    loseAnswer = true;
    await saved(await save({ kind: 'change', line: line('Second'), text: 'Zwei' }));
    loseAnswer = true;
    await saved(await addMemory('main', { name: 'Fresh' }, 'One'));
    expect((await bytes(null)).match(/- One/g)).toHaveLength(1);
  });

  describe('a new memory', () => {
    it('goes to the end of its section and to the search of the agent', async () => {
      await open(MEMORY);
      const write = await addMemory('main', { under: { title: 'Numbers', occurrence: 0 } }, 'Four\nand five');
      expect(await saved(write)).toBe(MEMORY.replace('> quoted\n', '> quoted\n- Four and five\n'));
      expect(stored).toHaveBeenCalledWith('memory_store', expect.objectContaining({ text: 'Four and five' }));
      if (write.result === 'saved') expect(lineLeftBy(write.undo)).toMatchObject({ text: 'Four and five', section: { title: 'Numbers', occurrence: 0 } });
    });

    it('makes a new section, and finds one that is there whatever its case', async () => {
      await open(MEMORY);
      expect(await saved(await addMemory('main', { name: ' People ' }, 'Ada'))).toBe(`${MEMORY}\n## People\n- Ada\n`);
      expect(await saved(await addMemory('main', { name: 'people' }, 'Bo'))).toBe(`${MEMORY}\n## People\n- Ada\n- Bo\n`);
    });

    it('makes the file when there is none', async () => {
      await loadNotes('main', '2020-01-01');
      expect(await saved(await addMemory('main', { name: 'Team' }, 'Ada'))).toBe('# MEMORY.md\n\n## Team\n- Ada\n');
    });

    it('goes under the second section of a name when that one is meant', async () => {
      await open(MEMORY);
      const at = MEMORY.lastIndexOf('- Planning is Monday at 09:00') + '- Planning is Monday at 09:00\n'.length;
      expect(await saved(await addMemory('main', { under: { title: 'Team', occurrence: 1 } }, 'Two'))).toBe(`${MEMORY.slice(0, at)}- Two\n${MEMORY.slice(at)}`);
    });

    it.each(['```', '~~~ x', '<!-- open'])('does not let %j swallow the lines below', async (words) => {
      await open(MEMORY);
      await saved(await addMemory('main', { under: { title: 'Team', occurrence: 0 } }, words));
      const titles = (text: string) => parseNotes(text).sections.map(({ title }) => title);
      expect(titles(await bytes(null))).toEqual(titles(MEMORY));
    });

    it.each([
      ['an ordinary file', MEMORY], ['Windows line ends', '## Team\r\n- One\r\n\r\n## Numbers\r\n- Two'], ['no line break at the end', '## Team\n- One'],
      ['an empty section', '## Team\n\n## Numbers\n'], ['an empty file', ''], ['blank rows at the end', '## Numbers\n- Two\n\n\n'], ['a heading with marks behind it', '## Team ##\n- One\n'],
    ])('reads as it was worked out, in %s', async (_name, text) => {
      for (const place of [{ name: 'Team' }, { name: 'Brand new' }]) {
        resetNotes();
        await open(text);
        const real = vi.mocked(globalThis.fetch);
        // Without a second read the page has only what it worked out
        let posted = false;
        vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
          if (posted && !init?.method) throw new TypeError('Failed to fetch');
          posted ||= init?.method === 'POST';
          return real(url, init);
        });
        await saved(await addMemory('main', place, 'A memory'));
        vi.stubGlobal('fetch', real);
      }
    });
  });

  it('edits a section and a whole day as text, and brings both back after they were deleted', async () => {
    await open(MEMORY);
    const section = { title: 'Team', occurrence: 1 };
    const source = '## Team\n- Planning is Monday at 09:00\n\n\n';
    const gone = await save({ kind: 'section', section, opened: source, text: '' });
    expect(await saved(gone)).toBe(MEMORY.replace(`\n${source}`, '\n'));
    if (gone.result === 'saved') await saveNotes('main', null, (text) => planUndo(text, gone.undo));
    expect(await bytes(null)).toBe(MEMORY);

    const day = '# 23 November\r\n\r\n- One\r\n';
    await open(day, '2026-11-23');
    const emptied = await save({ kind: 'file', opened: day, text: '' }, '2026-11-23');
    expect(await saved(emptied, '2026-11-23')).toBe('');
    if (emptied.result === 'saved') await saveNotes('main', '2026-11-23', (text) => planUndo(text, emptied.undo));
    expect(await bytes('2026-11-23')).toBe(day);
  });

  it('changes a line of a day that was cut off, and leaves its unread end alone', async () => {
    const text = `- First\n${'- A line of notes\n'.repeat(8000)}- Last`;
    await fs.writeFile(path.join(memoryDir, '2026-11-23.md'), text);
    await loadNotes('main', '2020-01-01');
    expect(notesOf('main').notes?.days[0].cut).toBe(true);
    const write = await save({ kind: 'change', line: line('First', '2026-11-23'), text: 'Erste' }, '2026-11-23');
    expect(write.result).toBe('saved');
    expect(await bytes('2026-11-23')).toBe(text.replace('First', 'Erste'));
  });

  it('says why nothing was written when the file is not text', async () => {
    await open(MEMORY);
    const broken = Buffer.concat([Buffer.from(MEMORY), Buffer.from([0xff, 0xfe])]);
    await fs.writeFile(memoryPath, broken);
    expect(await save({ kind: 'forget', line: line('First') })).toEqual({ result: 'failed', reason: expect.stringContaining('not valid UTF-8') });
    expect(await fs.readFile(memoryPath)).toEqual(broken);
  });
});
