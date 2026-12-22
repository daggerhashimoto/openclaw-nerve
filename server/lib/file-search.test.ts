/** Tests for finding files and folders by name in a workspace. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

vi.mock('./config.js', () => ({ config: { fileBrowserRoot: '', memoryPath: '/nowhere/MEMORY.md' } }));

import { config } from './config.js';
import {
  forgetWorkspaceNames,
  MAX_SEARCH_RESULTS,
  searchFileNames,
  searchWorkspaceFiles,
  type FileName,
} from './file-search.js';

/** Paths that end in a slash are folders. */
function names(...paths: string[]): FileName[] {
  return paths.map((entry) => (
    entry.endsWith('/') ? { path: entry.slice(0, -1), type: 'directory' } : { path: entry, type: 'file' }
  ));
}

function found(query: string, ...paths: string[]): string[] {
  return searchFileNames(names(...paths), query).results.map((result) => result.path);
}

/** The path with its marked parts in brackets. */
function marked(query: string, filePath: string): string | undefined {
  const [result] = searchFileNames(names(filePath), query).results;
  if (!result) return undefined;
  let text = '';
  let from = 0;
  for (const [start, end] of result.matches) {
    text += `${result.path.slice(from, start)}[${result.path.slice(start, end)}]`;
    from = end;
  }
  return text + result.path.slice(from);
}

describe('searchFileNames', () => {
  it('finds files and folders by any part of their name, whatever the case', () => {
    expect(searchFileNames(names('docs/', 'docs/API.md', 'src/api-client.ts', 'notes.txt'), 'Api')).toEqual({
      total: 2,
      results: [
        { path: 'docs/API.md', type: 'file', matches: [[5, 8]] },
        { path: 'src/api-client.ts', type: 'file', matches: [[4, 7]] },
      ],
    });
    expect(searchFileNames(names('docs/', 'docs/API.md'), 'doc')).toEqual({
      total: 1,
      results: [{ path: 'docs', type: 'directory', matches: [[0, 3]] }],
    });
  });

  it('says which files do not open as text', () => {
    expect(searchFileNames(names('photo.png', 'photo.md', 'photo.zip/'), 'photo').results).toEqual([
      { path: 'photo.md', type: 'file', matches: [[0, 5]] },
      { path: 'photo.png', type: 'file', binary: true, matches: [[0, 5]] },
      { path: 'photo.zip', type: 'directory', matches: [[0, 5]] },
    ]);
  });

  it('puts the whole name first, then a name that starts with it, then a word in it, then the rest', () => {
    expect(found('panel', 'subpanel.ts', 'FileTreePanel.tsx', 'panels.ts', 'panel.ts', 'side-panel.ts', 'panel/')).toEqual([
      'panel', 'panel.ts', 'panels.ts', 'side-panel.ts', 'FileTreePanel.tsx', 'subpanel.ts',
    ]);
  });

  it('sees a word start at a capital or after a separator, not after a letter or digit of any alphabet', () => {
    expect(found('parser', 'aparser.ts', 'HTMLParser.ts')).toEqual(['HTMLParser.ts', 'aparser.ts']);
    expect(found('log', 'v2log.md', 'x.v2.log.md')).toEqual(['x.v2.log.md', 'v2log.md']);
    expect(found('log', 'жlog.md', 'xlog.md')).toEqual(['xlog.md', 'жlog.md']);
    // The accent makes the path longer than what is compared, so its capitals sit at other offsets.
    expect(found('log', 'cafe\u0301Alog.md', 'xlog.md')).toEqual(['xlog.md', 'cafe\u0301Alog.md']);
  });

  it('counts a name without its extension as the whole name for files only', () => {
    expect(found('v1', 'v1.2/', 'a/v1/', 'a/v1.md')).toEqual(['a/v1', 'a/v1.md', 'v1.2']);
  });

  it('puts files close to the root before equal ones deeper down, then the shorter name, then the alphabet', () => {
    expect(found('readme', 'tmp/clone/pkg/README.md', 'docs/README.md', 'README.md')).toEqual([
      'README.md', 'docs/README.md', 'tmp/clone/pkg/README.md',
    ]);
    expect(found('note', 'notebook.md', 'b/notes.md', 'a/notes.md', 'notes.md')).toEqual([
      'notes.md', 'notebook.md', 'a/notes.md', 'b/notes.md',
    ]);
  });

  it('needs every word somewhere in the path and at least one in the name', () => {
    const paths = ['artifacts/', 'artifacts/shots/', 'artifacts/shots/desk.png', 'artifacts/desk.md', 'desk.png'];
    expect(found('desk artifacts', ...paths)).toEqual(['artifacts/desk.md', 'artifacts/shots/desk.png']);
    expect(found('artifacts', ...paths)).toEqual(['artifacts']);
    expect(found('shots artifacts png', ...paths)).toEqual(['artifacts/shots/desk.png']);
    expect(found('artifacts nothing', ...paths)).toEqual([]);
    expect(found('tree file', 'src/FileTreePanel.tsx', 'src/file.ts')).toEqual(['src/FileTreePanel.tsx']);
  });

  it('reads a word with a slash as part of a path that has to reach the name', () => {
    const paths = ['docs/', 'docs/api/', 'docs/api/files.md', 'docs/api.md', 'adocs/api.md', 'api.md'];
    expect(found('docs/api', ...paths)).toEqual(['docs/api', 'docs/api.md', 'adocs/api.md']);
    expect(found('docs/', ...paths)).toEqual(['docs/api', 'docs/api.md', 'adocs/api.md']);
    expect(found('/docs', ...paths)).toEqual(['docs']);
    expect(found('/api', ...paths)).toEqual(['api.md', 'docs/api', 'adocs/api.md', 'docs/api.md']);
    expect(found('docs/ files', ...paths)).toEqual(['docs/api/files.md']);
    expect(found('docs/', 'docs/.hidden', 'docs/a.md')).toEqual(['docs/a.md', 'docs/.hidden']);
  });

  it('ignores accents on both sides, including the dotless ı', () => {
    const paths = ['Işık Çalışması.md', 'cafe\u0301.txt', 'ΟΔΟΣ.md'];
    expect(found('isik calismasi', ...paths)).toEqual(['Işık Çalışması.md']);
    expect(found('IŞIK', ...paths)).toEqual(['Işık Çalışması.md']);
    expect(found('café', ...paths)).toEqual(['cafe\u0301.txt']);
    expect(found('οδος', ...paths)).toEqual(['ΟΔΟΣ.md']);
  });

  it('marks what matched', () => {
    expect(marked('tree', 'src/tree/FileTreePanel.tsx')).toBe('src/tree/File[Tree]Panel.tsx');
    expect(marked('file src', 'src/FileTree/file.ts')).toBe('[src]/FileTree/[file].ts');
    expect(marked('an', 'banana.md')).toBe('b[anan]a.md');
    expect(marked('docs/a', 'docs/api.md')).toBe('[docs/a]pi.md');
    expect(marked('/docs', 'docs')).toBe('[docs]');
    expect(marked('/docs', 'a/docs')).toBe('a[/docs]');
    expect(marked('docs/', 'docs/api.md')).toBe('[docs/]api.md');
    expect(marked('isik', 'Işık.md')).toBe('[Işık].md');
    expect(marked('cafe', 'cafe\u0301.txt')).toBe('[cafe\u0301].txt');
    expect(marked('md', '😀 İ.md')).toBe('😀 İ.[md]');
  });

  it('marks the word itself in any path it finds, whatever the letters', () => {
    const letters = [...'aAbZz09._-///ıİşŞğÉéßΣςσ한é😀', '\u0301', '\u0327'];
    const plain = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/ı/g, 'i').replace(/ς/g, 'σ');
    let seed = 7;
    const random = (limit: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % limit;
    };
    const checked = { name: 0, path: 0 };
    for (let round = 0; round < 5_000; round++) {
      const characters = Array.from({ length: 3 + random(12) }, () => letters[random(letters.length)]!);
      const filePath = characters.join('').replace(/\/+/g, '/').replace(/^\/|\/$/g, '');
      const parts = [...filePath];
      const from = random(parts.length);
      const word = plain(parts.slice(from, from + 1 + random(4)).join(''));
      if (!word) continue;
      const [result] = searchFileNames([{ path: filePath, type: 'file' }], word).results;
      if (!result) continue;
      const marks = result.matches.map(([start, end]) => plain(filePath.slice(start, end)));
      const label = `${word} in ${filePath}: ${JSON.stringify(result.matches)}`;
      if (word.includes('/')) {
        checked.path += 1;
        expect([[word], [word.replace(/^\//, '')]], label).toContainEqual(marks);
      } else {
        checked.name += 1;
        expect(marks.length, label).toBeGreaterThan(0);
        for (const mark of marks) expect(mark, label).toContain(word);
      }
    }
    expect(checked.name).toBeGreaterThan(1_000);
    expect(checked.path).toBeGreaterThan(200);
  });

  it('returns the best hundred of a longer list, in order, and counts them all', () => {
    const paths = Array.from({ length: 450 }, (_, index) => `folder/x-note-${String(index).padStart(3, '0')}.md`);
    // Best last, worst first, so every better one has to push a worse one out.
    paths.reverse();
    paths.push('folder/note.md', 'note.md');
    const { results, total } = searchFileNames(names(...paths), 'note');
    expect(total).toBe(452);
    expect(results).toHaveLength(MAX_SEARCH_RESULTS);
    expect(results.slice(0, 3).map((result) => result.path)).toEqual(['note.md', 'folder/note.md', 'folder/x-note-000.md']);
    expect(results.at(-1)?.path).toBe('folder/x-note-097.md');
  });

  it('looks at sixteen words at most, so no text can keep the server busy', () => {
    const letters = [...'abcdefghijklmnop'];
    expect(found([...letters, 'zzz'].join(' '), `${letters.join('')}.md`)).toHaveLength(1);
    expect(found([...letters.slice(1), 'zzz'].join(' '), `${letters.join('')}.md`)).toHaveLength(0);
  });

  it('finds nothing without a word', () => {
    expect(searchFileNames(names('a.md'), '  ')).toEqual({ total: 0, results: [] });
  });
});

describe('searchWorkspaceFiles', () => {
  let home: string;
  let root: string;

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'file-search-test-'));
    root = path.join(home, 'workspace');
    await fs.mkdir(root);
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    config.fileBrowserRoot = '';
    forgetWorkspaceNames();
    await fs.rm(home, { recursive: true, force: true });
  });

  async function add(...files: string[]): Promise<void> {
    for (const file of files) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fs.writeFile(path.join(root, file), 'never read');
    }
  }

  async function search(query: string, showHidden = false): Promise<string[]> {
    return (await searchWorkspaceFiles(root, query, showHidden)).results.map((result) => result.path);
  }

  it('finds what the tree shows, at any depth, without reading or following anything', async () => {
    await add(
      'note.md', 'a/b/c/d/e/f/g/note.md', 'image-note.png', 'node_modules/note.md', '.git/note.md', 'debug-note.log',
      '.private/note.md', '.note.md', '.trash/note.md', 'agents/one/.trash/note.md',
    );
    await fs.writeFile(path.join(home, 'outside-note.md'), '');
    await fs.symlink(home, path.join(root, 'link-note'));
    await fs.symlink(path.join(home, 'outside-note.md'), path.join(root, 'linked-note.md'));
    const read = vi.spyOn(fs, 'readFile');

    expect(await search('note')).toEqual(['note.md', 'a/b/c/d/e/f/g/note.md', 'image-note.png']);
    expect(await search('note', true)).toEqual([
      'note.md', '.private/note.md', 'a/b/c/d/e/f/g/note.md', '.note.md', 'image-note.png',
    ]);
    expect(read).not.toHaveBeenCalled();
  });

  it('shows excluded folders when a custom root shows them in the tree', async () => {
    await add('node_modules/note.md', '.trash/note.md');
    config.fileBrowserRoot = root;
    expect(await search('note')).toEqual(['node_modules/note.md']);
  });

  it('skips a folder that became a link out of the workspace after it was listed', async () => {
    await add('safe/note.md', 'swapped/note.md');
    await fs.writeFile(path.join(home, 'note.md'), '');
    const readdir = fs.readdir.bind(fs);
    vi.spyOn(fs, 'readdir').mockImplementation((async (folder: string, options: { withFileTypes: true }) => {
      const items = await readdir(folder, options);
      if (path.basename(folder) === 'workspace') {
        await fs.rm(path.join(root, 'swapped'), { recursive: true });
        await fs.symlink(home, path.join(root, 'swapped'));
      }
      return items;
    }) as never);
    expect(await search('note')).toEqual(['safe/note.md']);
  });

  it('goes on past a folder it cannot read, and fails when the workspace itself is gone', async () => {
    await add('good/note.md', 'bad/note.md');
    const readdir = fs.readdir.bind(fs);
    vi.spyOn(fs, 'readdir').mockImplementation((async (folder: string, options: { withFileTypes: true }) => {
      if (path.basename(folder) === 'bad') throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return readdir(folder, options);
    }) as never);
    expect(await searchWorkspaceFiles(root, 'note', false)).toMatchObject({
      total: 1, truncated: false, results: [{ path: 'good/note.md' }],
    });
    await expect(searchWorkspaceFiles(path.join(home, 'missing'), 'note', false)).rejects.toThrow();
  });

  it('stops after five seconds, says so, and has the folders closest to the root', async () => {
    await add('top-note.md', 'a/note.md', 'a/b/note.md');
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const readdir = fs.readdir.bind(fs);
    vi.spyOn(fs, 'readdir').mockImplementation((async (folder: string, options: { withFileTypes: true }) => {
      now += 2_600;
      return readdir(folder, options);
    }) as never);
    const result = await searchWorkspaceFiles(root, 'note', false);
    expect(result.truncated).toBe(true);
    expect(result.results.map((entry) => entry.path)).toEqual(['a/note.md', 'top-note.md']);
  });

  it('stops at two hundred thousand names and says so', async () => {
    const item = (index: number) => ({ name: `note-${index}`, isFile: () => true, isDirectory: () => false });
    const readdir = vi.spyOn(fs, 'readdir');
    readdir.mockResolvedValueOnce(Array.from({ length: 200_001 }, (_, index) => item(index)) as never);
    expect(await searchWorkspaceFiles(root, 'note', false)).toMatchObject({ total: 200_000, truncated: true });
    forgetWorkspaceNames();
    readdir.mockResolvedValueOnce(Array.from({ length: 200_000 }, (_, index) => item(index)) as never);
    expect(await searchWorkspaceFiles(root, 'note', false)).toMatchObject({ total: 200_000, truncated: false });
  });

  it('reuses the names for five seconds, so typing does not walk the disk again', async () => {
    await add('note.md');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const readdir = vi.spyOn(fs, 'readdir');
    expect(await search('note')).toEqual(['note.md']);
    await add('note-2.md');
    expect(await search('note')).toEqual(['note.md']);
    expect(readdir).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(4_999);
    expect(await search('note')).toEqual(['note.md']);
    vi.advanceTimersByTime(1);
    expect(await search('note')).toEqual(['note.md', 'note-2.md']);
    expect(readdir).toHaveBeenCalledTimes(2);

    // Names read after a change get their own five seconds, not what is left of the earlier ones.
    vi.advanceTimersByTime(3_000);
    forgetWorkspaceNames();
    await search('note');
    vi.advanceTimersByTime(4_999);
    await search('note');
    expect(readdir).toHaveBeenCalledTimes(3);
  });

  it('keeps the names longer after a slow walk', async () => {
    await add('note.md');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const original = fs.readdir.bind(fs);
    const readdir = vi.spyOn(fs, 'readdir').mockImplementation((async (folder: string, options: { withFileTypes: true }) => {
      now += 3_000;
      return original(folder, options);
    }) as never);
    await search('note');
    vi.advanceTimersByTime(11_999);
    await search('note');
    expect(readdir).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await search('note');
    expect(readdir).toHaveBeenCalledTimes(2);
  });

  it('keeps hidden names apart from the visible ones', async () => {
    await add('.note.md', 'note.md');
    expect(await search('note', true)).toEqual(['note.md', '.note.md']);
    expect(await search('note')).toEqual(['note.md']);
    expect(await search('note', true)).toEqual(['note.md', '.note.md']);
  });

  it('shares one walk between searches that come together', async () => {
    await add('note.md');
    const readdir = vi.spyOn(fs, 'readdir');
    const answers = await Promise.all([search('note'), search('not'), search('no')]);
    expect(answers).toEqual([['note.md'], ['note.md'], ['note.md']]);
    expect(readdir).toHaveBeenCalledTimes(1);
  });

  it('reads the disk again after a change', async () => {
    await add('note.md');
    expect(await search('note')).toEqual(['note.md']);
    await add('note-2.md');
    forgetWorkspaceNames();
    expect(await search('note')).toEqual(['note.md', 'note-2.md']);
  });

  describe('when something changes in a folder a walk has already passed', () => {
    /** Starts a search whose walk has listed the root folder, but does not go on until `release`. */
    async function searchHeldAfterListing() {
      const original = fs.readdir.bind(fs);
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let listed!: () => void;
      const passed = new Promise<void>((resolve) => { listed = resolve; });
      const readdir = vi.spyOn(fs, 'readdir').mockImplementationOnce((async (folder: string, options: { withFileTypes: true }) => {
        const items = await original(folder, options);
        listed();
        await held;
        return items;
      }) as never);
      const answer = search('note');
      await passed;
      return { answer, readdir, release };
    }

    it('gives the searches after the change one new walk to share', async () => {
      await add('note.md');
      const { answer, readdir, release } = await searchHeldAfterListing();
      await add('note-2.md');
      forgetWorkspaceNames();
      const after = [search('note'), search('note-2')];
      release();
      expect(await answer).toEqual(['note.md']);
      expect(await Promise.all(after)).toEqual([['note.md', 'note-2.md'], ['note-2.md']]);
      expect(await search('note-2')).toEqual(['note-2.md']);
      expect(readdir).toHaveBeenCalledTimes(2);
    });

    it('does not keep what that walk found for a search that comes later', async () => {
      await add('note.md');
      const { answer, release } = await searchHeldAfterListing();
      await add('note-2.md');
      forgetWorkspaceNames();
      release();
      expect(await answer).toEqual(['note.md']);
      expect(await search('note')).toEqual(['note.md', 'note-2.md']);
    });
  });

  it('starts over after a failed walk', async () => {
    await add('note.md');
    vi.spyOn(fs, 'readdir').mockRejectedValueOnce(new Error('disk trouble'));
    await expect(search('note')).rejects.toThrow('disk trouble');
    expect(await search('note')).toEqual(['note.md']);
  });
});
