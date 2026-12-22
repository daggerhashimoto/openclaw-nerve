/**
 * Workspace file search: finds files and folders by name across a whole workspace.
 *
 * The first search walks every folder the file tree can show and keeps the names in memory for a
 * few seconds, so the next keystrokes match against them instead of the disk. Only names are read,
 * never file contents. Symbolic links are not followed, and what is in the trash is left out.
 * @module
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { isBinary, shouldIncludeDirent } from './file-utils.js';

/** Results one search returns. The total says how many more there are. */
export const MAX_SEARCH_RESULTS = 100;

const MAX_WORDS = 16;
const MAX_NAMES = 200_000;
const MAX_WALK_MS = 5_000;
const WALK_CONCURRENCY = 8;
/** How long names are reused. After a slow walk it is longer, so searching never keeps a slow disk busy. */
const NAMES_TTL_MS = 5_000;
const NAMES_TTL_WALK_FACTOR = 4;

export interface FileSearchResult {
  path: string;
  type: 'file' | 'directory';
  binary?: true;
  /** The parts of `path` that matched, as [start, end) offsets, in order and without overlaps. */
  matches: Array<[number, number]>;
}

export interface FileSearchResults {
  results: FileSearchResult[];
  /** Everything that matched, including what is not in `results`. */
  total: number;
}

export interface FileName {
  path: string;
  type: 'file' | 'directory';
}

interface SearchableName extends FileName {
  /** `path` the way it is compared, see `fold`. */
  key: string;
  /** Where the last segment starts in `key`. */
  nameStart: number;
  depth: number;
}

interface WorkspaceNames {
  names: SearchableName[];
  /** The walk stopped at a limit, so some names are missing. */
  truncated: boolean;
}

// ── Matching ─────────────────────────────────────────────────────────

/**
 * Lower case without accents, so "isik" finds "Işık". Dotless ı has no accent to strip, and Σ lower-cases to ς only
 * at the end of a word; mapping both keeps folding a path the same as folding it one character at a time.
 */
function fold(text: string): string {
  if (!/[\u0080-\uffff]/.test(text)) return text.toLowerCase();
  return text.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().replace(/ı/g, 'i').replace(/ς/g, 'σ');
}

function toSearchable({ path: filePath, type }: FileName): SearchableName {
  const key = fold(filePath);
  return { path: filePath, type, key, nameStart: key.lastIndexOf('/') + 1, depth: filePath.split('/').length };
}

/** The words of a search. Each one has to be in the path, in any order. More than a name can need are left out. */
function searchWords(query: string): string[] {
  return [...new Set(fold(query).split(/\s+/).filter(Boolean))].slice(0, MAX_WORDS);
}

const WHOLE = 0;
const PREFIX = 1;
const WORD_START = 2;
const INSIDE = 3;
/** Only in the folders above. */
const ABOVE = 4;

/** Whether what ends at `end` is the whole name, with or without a file's extension. */
function endsName({ key, nameStart, type }: SearchableName, end: number): boolean {
  return end === key.length || (type === 'file' && end > nameStart && end === key.lastIndexOf('.'));
}

/** Whether a word starts at `at`, inside a name: after a separator, or at a capital as in FileTree and HTMLParser. */
function startsWord({ path: filePath, key }: SearchableName, at: number): boolean {
  if (/[^a-z0-9\u0080-\uffff]/.test(key[at - 1]!)) return true;
  // Folding can shorten a path with accents, and then the same offset is another letter.
  return filePath.length === key.length && /^(?:[^A-Z][A-Z]|.[A-Z][a-z])/.test(filePath.slice(at - 1, at + 2));
}

/** How well a word fits a name: lower is better, null when it is not in the path at all. */
function wordScore(name: SearchableName, word: string): number | null {
  const { key, nameStart } = name;

  if (word.includes('/')) {
    // Compared with a leading slash, so "/docs" means a name that starts with "docs", in the root folder too.
    const rooted = `/${key}`;
    const at = rooted.lastIndexOf(word);
    if (at < 0) return null;
    const end = at + word.length - 1;
    // "docs/" ends where a name starts, which makes everything directly in docs a match.
    if (end < nameStart) return ABOVE;
    if (word[0] !== '/' && rooted[at - 1] !== '/') return INSIDE;
    return endsName(name, end) ? WHOLE : PREFIX;
  }

  let at = key.indexOf(word, nameStart);
  if (at < 0) return key.includes(word) ? ABOVE : null;
  if (at === nameStart) return endsName(name, at + word.length) ? WHOLE : PREFIX;
  for (; at >= 0; at = key.indexOf(word, at + 1)) {
    if (startsWord(name, at)) return WORD_START;
  }
  return INSIDE;
}

/** Null unless every word is in the path and at least one is in the name: a folder that matches does not bring in all it holds. */
function nameScore(name: SearchableName, words: string[]): number | null {
  let total = 0;
  let inName = false;
  for (const word of words) {
    const score = wordScore(name, word);
    if (score === null) return null;
    if (score !== ABOVE) inName = true;
    total += score;
  }
  return inName ? total : null;
}

interface RankedName {
  name: SearchableName;
  score: number;
}

/** Better fit first, then fewer folders down, then the shorter name. The path settles the rest, so the order never varies. */
function compareRanked(a: RankedName, b: RankedName): number {
  return a.score - b.score
    || a.name.depth - b.name.depth
    || (a.name.key.length - a.name.nameStart) - (b.name.key.length - b.name.nameStart)
    || (a.name.path < b.name.path ? -1 : 1);
}

/** Puts `candidate` where it belongs in `best`, which stays sorted and at most `MAX_SEARCH_RESULTS` long. */
function keepBest(best: RankedName[], candidate: RankedName): void {
  if (best.length === MAX_SEARCH_RESULTS) {
    if (compareRanked(candidate, best[best.length - 1]!) > 0) return;
    best.pop();
  }
  let low = 0;
  let high = best.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (compareRanked(candidate, best[middle]!) < 0) high = middle;
    else low = middle + 1;
  }
  best.splice(low, 0, candidate);
}

/** Where the words are in `filePath`, for the marks in the result list. */
function matchRanges(filePath: string, words: string[]): Array<[number, number]> {
  let key = '';
  // For every character of `key`, where the character it came from starts and ends in `filePath`.
  const starts: number[] = [];
  const ends: number[] = [];
  let offset = 0;
  for (const character of filePath) {
    const folded = fold(character);
    for (let i = 0; i < folded.length; i++) {
      starts.push(offset);
      ends.push(offset + character.length);
    }
    // An accent stored as a character of its own belongs to the letter before it.
    if (!folded && ends.length > 0) ends[ends.length - 1] = offset + character.length;
    key += folded;
    offset += character.length;
  }

  const nameStart = key.lastIndexOf('/') + 1;
  const found: Array<[number, number]> = [];
  for (const word of words) {
    if (word.includes('/')) {
      const at = `/${key}`.lastIndexOf(word) - 1;
      found.push([Math.max(0, at), at + word.length]);
      continue;
    }
    const from = key.indexOf(word, nameStart) < 0 ? 0 : nameStart;
    for (let at = key.indexOf(word, from); at >= 0; at = key.indexOf(word, at + word.length)) {
      found.push([at, at + word.length]);
    }
  }

  const ranges: Array<[number, number]> = [];
  for (const [start, end] of found.sort((a, b) => a[0] - b[0])) {
    if (end <= start) continue;
    const range: [number, number] = [starts[start]!, ends[end - 1]!];
    const previous = ranges[ranges.length - 1];
    if (previous && range[0] <= previous[1]) previous[1] = Math.max(previous[1], range[1]);
    else ranges.push(range);
  }
  return ranges;
}

function rankNames(names: Iterable<SearchableName>, query: string): FileSearchResults {
  const words = searchWords(query);
  const best: RankedName[] = [];
  let total = 0;
  if (words.length > 0) {
    for (const name of names) {
      const score = nameScore(name, words);
      if (score === null) continue;
      total += 1;
      keepBest(best, { name, score });
    }
  }
  return {
    total,
    results: best.map(({ name }) => ({
      path: name.path,
      type: name.type,
      ...(name.type === 'file' && isBinary(name.path) ? { binary: true as const } : {}),
      matches: matchRanges(name.path, words),
    })),
  };
}

/** Searches a list of names that is already at hand. */
export function searchFileNames(names: FileName[], query: string): FileSearchResults {
  return rankNames(names.map(toSearchable), query);
}

// ── Reading the names ────────────────────────────────────────────────

/**
 * Lists every file and folder the tree can show, a level at a time. When a limit cuts the walk short, the names closest
 * to the root are the ones it has. A folder that cannot be read, or is gone by the time it is read, is skipped.
 */
async function walkWorkspace(root: string, showHidden: boolean): Promise<WorkspaceNames> {
  const names: SearchableName[] = [];
  const deadline = Date.now() + MAX_WALK_MS;
  const realRoot = await fs.realpath(root);
  const realRootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  let truncated = false;

  let level = [''];
  while (level.length > 0 && !truncated) {
    const folders = level;
    const deeper: string[] = [];
    let nextFolder = 0;

    const readFolders = async () => {
      while (nextFolder < folders.length && !truncated) {
        if (Date.now() >= deadline) {
          truncated = true;
          return;
        }
        const folder = folders[nextFolder++]!;
        const absolute = path.join(realRoot, folder);
        let items;
        try {
          // It was a folder when its parent was listed. Make sure it has not become a link that leads out since.
          if (folder && !(await fs.realpath(absolute)).startsWith(realRootPrefix)) continue;
          items = await fs.readdir(absolute, { withFileTypes: true });
        } catch (err) {
          if (!folder) throw err;
          continue;
        }

        for (const item of items) {
          if (item.name === '.trash' || !shouldIncludeDirent(item, folder, showHidden)) continue;
          if (names.length >= MAX_NAMES) {
            truncated = true;
            return;
          }
          const itemPath = folder ? `${folder}/${item.name}` : item.name;
          const type = item.isDirectory() ? 'directory' : 'file';
          names.push(toSearchable({ path: itemPath, type }));
          if (type === 'directory') deeper.push(itemPath);
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(WALK_CONCURRENCY, folders.length) }, readFolders));
    level = deeper;
  }

  return { names, truncated };
}

/** The names in one workspace. Searches that come close together share one walk. */
class WorkspaceNameCache {
  private names: WorkspaceNames | null = null;
  private expiry: NodeJS.Timeout | null = null;
  private walk: Promise<WorkspaceNames> | null = null;
  /** The walk after the one under way, for searches that need what changed since that one started. */
  private nextWalk: Promise<WorkspaceNames> | null = null;
  private changedDuringWalk = false;
  private readonly root: string;
  private readonly showHidden: boolean;

  constructor(root: string, showHidden: boolean) {
    this.root = root;
    this.showHidden = showHidden;
  }

  async read(): Promise<WorkspaceNames> {
    if (this.names) return this.names;
    if (this.nextWalk) return this.nextWalk;
    if (!this.walk) return this.startWalk();
    if (!this.changedDuringWalk) return this.walk;
    const start = () => this.startWalk();
    this.nextWalk = this.walk.then(start, start);
    return this.nextWalk;
  }

  forget(): void {
    this.names = null;
    if (this.expiry) clearTimeout(this.expiry);
    this.changedDuringWalk = true;
  }

  private startWalk(): Promise<WorkspaceNames> {
    this.nextWalk = null;
    this.changedDuringWalk = false;
    this.walk = this.runWalk();
    return this.walk;
  }

  private async runWalk(): Promise<WorkspaceNames> {
    const startedAt = Date.now();
    try {
      const names = await walkWorkspace(this.root, this.showHidden);
      if (!this.changedDuringWalk) this.keep(names, Date.now() - startedAt);
      return names;
    } finally {
      this.walk = null;
    }
  }

  private keep(names: WorkspaceNames, walkMs: number): void {
    this.names = names;
    this.expiry = setTimeout(() => { this.names = null; }, Math.max(NAMES_TTL_MS, walkMs * NAMES_TTL_WALK_FACTOR));
    this.expiry.unref();
  }
}

const caches = new Map<string, WorkspaceNameCache>();

/** Searches a workspace on this machine. `truncated` means it was too large to list completely. */
export async function searchWorkspaceFiles(
  root: string,
  query: string,
  showHidden: boolean,
): Promise<FileSearchResults & { truncated: boolean }> {
  const cacheKey = `${showHidden ? 'all' : 'visible'}:${root}`;
  let cache = caches.get(cacheKey);
  if (!cache) {
    cache = new WorkspaceNameCache(root, showHidden);
    caches.set(cacheKey, cache);
  }
  const { names, truncated } = await cache.read();
  return { ...rankNames(names, query), truncated };
}

/**
 * Makes the next search read the disk again. Workspaces can lie inside each other, so a change in one
 * is a change in all of them.
 */
export function forgetWorkspaceNames(): void {
  for (const cache of caches.values()) cache.forget();
}
