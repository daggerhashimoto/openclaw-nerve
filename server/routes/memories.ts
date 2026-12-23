/**
 * Memory API Routes
 *
 * GET  /api/memories     — Parsed memory data from MEMORY.md + daily files
 * GET  /api/memories/text — MEMORY.md and the daily files as they are written
 * PUT  /api/memories/text — Replace a range of one of them, and nothing else
 * POST /api/memories     — Store a new memory via gateway RPC
 * DELETE /api/memories   — Delete a memory via gateway RPC
 *
 * Response: Array of { type: "section"|"item"|"daily", text, date? }
 */

import { Hono, type Context } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { invokeGatewayTool } from '../lib/gateway-client.js';
import { saveInTurn, writeTextAtomically } from '../lib/files.js';
import { appendItem, deleteItem, deleteSection, itemText, readNoteLines, replaceRange, sectionTitle, type RangeResult, type TextRange } from '../lib/memory-text.js';
import { rateLimitGeneral } from '../middleware/rate-limit.js';
import { broadcast } from './events.js';
import { withMutex } from '../lib/mutex.js';
import type { MemoryItem } from '../types.js';
import { resolveAgentWorkspace, type AgentWorkspace } from '../lib/agent-workspace.js';
import { isWorkspaceLocal } from '../lib/workspace-detect.js';
import { gatewayFilesGet, gatewayFilesSet } from '../lib/gateway-rpc.js';
import { gatewayUnsupportedAction, gatewayUnsupportedRead, unsupportedRequirement } from '../lib/gateway-support.js';

/** The file has bytes that are no UTF-8. Reading it as text and writing it back would change them. */
class NotUtf8Error extends Error {
  constructor() {
    super('The file is not valid UTF-8, so saving would change other parts of it. Nothing was saved.');
  }
}

/** The answer for a change that was refused because the rest of the file would not survive it, else null. */
function refusedChange(c: Context, err: unknown) {
  if (err instanceof NotUtf8Error) return c.json({ ok: false, error: err.message }, 422);
  if (err instanceof Error && 'fileConflict' in err && err.fileConflict === true) {
    return c.json({ ok: false, error: 'MEMORY.md changed while it was being saved. Try again.' }, 409);
  }
  return null;
}

/**
 * A failed write to MEMORY.md through the gateway. "Not available on this gateway" when it does
 * not take the write; the gateway's own reason with 422 when it refused it (a content check, a size
 * limit, a file changed since it was read); else the route's usual 500, as before.
 */
function remoteMemoryWriteFailure(c: Context, err: unknown, action: string, fallback: string) {
  const missing = unsupportedRequirement(err);
  if (missing) return gatewayUnsupportedAction(c, missing);
  const refused = refusedChange(c, err);
  if (refused) return refused;
  // A refusal the gateway answered (GatewayRpcResponseError), as opposed to a lost connection
  if (err instanceof Error && err.name === 'GatewayRpcResponseError' && err.message) {
    console.warn(`[memories] Gateway refused the ${action}:`, err.message);
    return c.json({ ok: false, error: err.message }, 422);
  }
  console.error(`[memories] Gateway ${action} failed:`, (err as Error).message);
  return c.json({ ok: false, error: fallback }, 500);
}

const app = new Hono();

/* Gateway tool invocation via shared client */

/** Validation schema for creating a memory */
const createMemorySchema = z.object({
  text: z
    .string()
    .min(1, 'Text is required')
    .max(10000, 'Text too long (max 10000 chars)')
    .refine((s) => s.trim().length > 0, 'Text cannot be empty'),
  section: z.string().max(200, 'Section name too long').optional(),
  category: z.enum(['preference', 'fact', 'decision', 'entity', 'other']).optional(),
  importance: z.number().min(0).max(1).optional(),
  agentId: z.string().max(200).optional(),
});

/** Safe filename pattern: alphanumeric, hyphens, underscores, dots. No slashes, no `..` */
const SAFE_FILENAME = /^[a-zA-Z0-9._-]+$/;

/** Validation schema for deleting a memory */
const deleteMemorySchema = z.object({
  query: z.string().min(1, 'Query is required').max(1000, 'Query too long'),
  type: z.enum(['section', 'item', 'daily']).optional(),
  section: z.string().max(200).optional(),
  date: z.string().max(100).optional(),
  agentId: z.string().max(200).optional(),
});

/**
 * Clean up multiple consecutive blank lines in an array of lines
 */
function cleanBlankLines(lines: string[]): string[] {
  return lines.reduce((acc: string[], line) => {
    if (line.trim() === '' && acc.length > 0 && acc[acc.length - 1].trim() === '') {
      return acc;
    }
    acc.push(line);
    return acc;
  }, []);
}

/**
 * A daily file the agent wrote as notes with no `## ` heading is one entry, the whole file. Its title
 * is the `# ` heading that opens the file, else the file name; `head` is that heading line and `body`
 * the notes below it. Returns null for a file that has `## ` sections, or whose body is empty.
 */
function wholeDayEntry(
  lines: string[],
  name: string,
  hasSections = lines.some((line) => line.trim().startsWith('## ')),
): { title: string; head: string[]; body: string[] } | null {
  if (hasSections) return null;

  const first = lines.findIndex((line) => line.trim() !== '');
  const hasHeading = first !== -1 && lines[first].trim().startsWith('# ');
  const head = hasHeading ? lines.slice(0, first + 1) : [];
  const body = lines.slice(head.length);
  if (!body.some((line) => line.trim() !== '')) return null;

  return { title: hasHeading ? lines[first].trim().slice(2).trim() : name, head, body };
}

interface DeleteOptions {
  text: string;
  type?: 'section' | 'item' | 'daily';
  section?: string;
  date?: string;
}

function getMemoryFilePath(workspace: Pick<AgentWorkspace, 'memoryPath' | 'memoryDir'>, date?: string): string {
  if (date) {
    return path.join(workspace.memoryDir, `${date}.md`);
  }
  return workspace.memoryPath;
}

/** The titles a daily file is listed under: its sections, or one for the whole day. */
function dailyTitles(content: string, name: string): { titles: string[]; wholeDay: boolean } {
  const lines = readNoteLines(content);
  const sections = lines.map(sectionTitle).filter((title) => title !== null);
  const wholeDay = wholeDayEntry(lines.map(({ text }) => text), name, sections.length > 0);
  return wholeDay ? { titles: [wholeDay.title], wholeDay: true } : { titles: sections, wholeDay: false };
}

function getMutexKey(agentId: string): string {
  return `memory-file:${agentId}`;
}

/** One change of an agent's notes at a time, and none while a file tab saves: it may have the same file open. */
function changeLocalNotes<T>(agentId: string, change: () => Promise<T>): Promise<T> {
  return withMutex(getMutexKey(agentId), () => saveInTurn(change));
}

/** The text of a notes file that is about to be changed, or null when there is none. */
async function readNotesToChange(filePath: string): Promise<string | null> {
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  if (!isUtf8(bytes)) throw new NotUtf8Error();
  return bytes.toString('utf8');
}

/** The same for MEMORY.md on the gateway, with the hash that names this version. */
async function readRemoteNotesToChange(agentId: string): Promise<{ content: string; hash?: string } | null> {
  const file = await gatewayFilesGet(agentId, 'MEMORY.md');
  // For a byte that is no UTF-8 the gateway sends U+FFFD, but it hashes the file itself.
  if (file?.content.includes('\uFFFD') && createHash('sha256').update(file.content).digest('hex') !== file.hash?.toLowerCase()) {
    throw new NotUtf8Error();
  }
  return file;
}

function writeRemoteNotes(agentId: string, content: string, hash?: string) {
  return hash ? gatewayFilesSet(agentId, 'MEMORY.md', content, hash) : gatewayFilesSet(agentId, 'MEMORY.md', content);
}

function resolveWorkspaceOrResponse(c: Context, agentId?: string): AgentWorkspace | Response {
  try {
    return resolveAgentWorkspace(agentId);
  } catch {
    return c.json({ ok: false, error: 'Invalid agentId' }, 400);
  }
}

/**
 * Delete from MEMORY.md or daily files
 * - If type is 'section': delete the section header AND all items until the next section
 * - If type is 'item': delete just that one line from MEMORY.md
 * - If type is 'daily': delete the section from the daily file (memory/YYYY-MM-DD.md)
 */
async function deleteMemory(
  opts: DeleteOptions,
  workspace: Pick<AgentWorkspace, 'memoryPath' | 'memoryDir'>,
): Promise<{ deleted: boolean; file?: string }> {
  const { text, type, section, date } = opts;

  // Validate filename to prevent path traversal
  if (date && (!SAFE_FILENAME.test(date) || date.includes('..'))) {
    return { deleted: false };
  }

  const filePath = getMemoryFilePath(workspace, type === 'daily' ? date : undefined);
  const content = await readNotesToChange(filePath);
  if (!content) return { deleted: false };

  if (type === 'daily' && date) {
    const { titles, wholeDay } = dailyTitles(content, date);
    if (wholeDay && titles[0] === text) {
      // A day with no ## sections is its file: delete the file
      await fs.unlink(filePath);
      return { deleted: true, file: path.basename(filePath) };
    }
  }

  const rest = type === 'section' || type === 'daily' ? deleteSection(content, text) : deleteItem(content, text, section);
  if (rest === null) return { deleted: false };
  await writeTextAtomically(filePath, rest);
  return { deleted: true, file: path.basename(filePath) };
}

async function readMemoryFile(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** What a MEMORY.md that does not exist yet starts with. */
const NEW_MEMORY_FILE = '# MEMORY.md\n';

async function appendToMemoryFile(text: string, section: string, filePath: string): Promise<void> {
  let existing = await readNotesToChange(filePath);
  if (existing === null) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    try {
      await writeTextAtomically(filePath, appendItem(NEW_MEMORY_FILE, text, section), true);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      existing = await readNotesToChange(filePath);
    }
  }
  await writeTextAtomically(filePath, appendItem(existing ?? NEW_MEMORY_FILE, text, section));
}

/** Parse MEMORY.md content into MemoryItem array. */
function parseMemoryContent(content: string): MemoryItem[] {
  const memories: MemoryItem[] = [];
  for (const line of readNoteLines(content)) {
    const title = sectionTitle(line);
    const item = itemText(line);
    if (title !== null) memories.push({ type: 'section', text: title });
    else if (item !== null) memories.push({ type: 'item', text: item });
  }
  return memories;
}

app.get('/api/memories', rateLimitGeneral, async (c) => {
  const workspace = resolveWorkspaceOrResponse(c, c.req.query('agentId'));
  if (workspace instanceof Response) return workspace;

  const memories: MemoryItem[] = [];

  const isLocal = await isWorkspaceLocal(path.dirname(workspace.memoryPath));

  // List the same MEMORY.md that add, edit and delete will target.
  let content = '';
  if (isLocal) {
    try {
      content = await fs.readFile(workspace.memoryPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[memories] Failed to read ${workspace.memoryPath}:`, (err as Error).message);
        return c.json({ ok: false, error: 'Failed to read MEMORY.md' }, 500);
      }
    }
  } else {
    try {
      content = (await gatewayFilesGet(workspace.agentId, 'MEMORY.md'))?.content ?? '';
    } catch (gwErr) {
      const missing = unsupportedRequirement(gwErr);
      if (missing) return gatewayUnsupportedRead(c, missing);
      console.warn('[memories] Gateway MEMORY.md fallback failed:', (gwErr as Error).message);
      return c.json({ ok: false, error: 'Failed to read MEMORY.md' }, 500);
    }
  }

  if (content) {
    memories.push(...parseMemoryContent(content));
  }

  // Parse recent daily files (local only; gateway does not support subdirectories)
  if (isLocal) {
    try {
      const files = (await fs.readdir(workspace.memoryDir))
        .filter((f) => f.endsWith('.md'))
        .sort()
        .reverse();
      let days = 0;

      for (const f of files) {
        const date = f.replace('.md', '');
        let fileContent = '';
        try {
          fileContent = await fs.readFile(path.join(workspace.memoryDir, f), 'utf8');
        } catch (readErr) {
          if ((readErr as NodeJS.ErrnoException).code === 'ENOENT') continue;
          console.warn(`[memories] Failed to read daily file ${f}:`, (readErr as Error).message);
          return c.json({ ok: false, error: 'Failed to read daily memories' }, 500);
        }
        const { titles } = dailyTitles(fileContent, date);
        for (const text of titles) {
          memories.push({ type: 'daily', date, text });
        }
        // The seven days are the newest seven files that show a row
        if (titles.length > 0 && ++days === 7) break;
      }
    } catch (dirErr) {
      if ((dirErr as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[memories] Failed to read ${workspace.memoryDir}:`, (dirErr as Error).message);
        return c.json({ ok: false, error: 'Failed to read daily memories' }, 500);
      }
    }
  }

  return c.json(memories);
});

/** Daily files sent when the request names no first day. */
const NEWEST_DAILY_FILES = 14;
/** Bytes of one daily file that are sent. */
const MAX_DAILY_TEXT_BYTES = 100_000;
/** Bytes of the whole answer. */
const MAX_TEXT_ANSWER_BYTES = 2_000_000;

interface DailyText {
  /** The day the file name starts with, or null when it starts with none. */
  date: string | null;
  /** The file name without `.md`: what the other routes here take as `date`. */
  file: string;
  content: string;
  /** Only the first MAX_DAILY_TEXT_BYTES were sent. */
  cut?: true;
}

interface MemoryTextAnswer {
  ok: true;
  memory: string | null;
  days: DailyText[];
  older: boolean;
  daily: 'ok' | 'unavailable';
}

function isCalendarDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const parsed = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(day);
}

function dayOfFile(name: string): string | null {
  const day = /^\d{4}-\d{2}-\d{2}(?!\d)/.exec(name)?.[0];
  return day && isCalendarDay(day) ? day : null;
}

/** The characters that end within the first `maxBytes`. */
function textBefore(bytes: Buffer, maxBytes: number): string {
  // A byte 10xxxxxx continues the character before it, and a character has at most three of them.
  let end = maxBytes;
  while (end > maxBytes - 3 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.toString('utf8', 0, end);
}

/** A file's text, or its first `maxBytes` when it is longer: never part of a character, and not read further than that. */
async function readTextStart(filePath: string, maxBytes: number): Promise<{ content: string; cut: boolean }> {
  const file = await fs.open(filePath, 'r');
  try {
    let bytes: Buffer;
    if ((await file.stat()).size <= maxBytes) {
      // To its end, also when it has grown since
      bytes = await file.readFile();
    } else {
      bytes = Buffer.alloc(maxBytes + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      bytes = bytes.subarray(0, length);
    }
    if (bytes.length <= maxBytes) return { content: bytes.toString('utf8'), cut: false };

    return { content: textBefore(bytes, maxBytes), cut: true };
  } finally {
    await file.close();
  }
}

function answerBytes(part: MemoryTextAnswer | DailyText): number {
  return Buffer.byteLength(JSON.stringify(part));
}

function isDailyFileName(name: string): boolean {
  return name.length > '.md'.length && name.endsWith('.md') && SAFE_FILENAME.test(name);
}

/** The files of the memory folder by name, each with the day it belongs to. */
async function listDailyFiles(memoryDir: string): Promise<Array<{ file: string; date: string | null }>> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(memoryDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const names = entries
    .filter((entry) => (entry.isFile() || entry.isSymbolicLink())
      && isDailyFileName(entry.name))
    .map((entry) => entry.name)
    .sort();
  return names.map((name) => ({ file: name.slice(0, -'.md'.length), date: dayOfFile(name) }));
}

/**
 * GET /api/memories/text — MEMORY.md and the daily files as they are written
 *
 * Query params:
 *   - from: The oldest day to send (YYYY-MM-DD). Without it, the newest 14 daily files
 *
 * Returns: { ok: true, memory, days, older, daily }. Nothing in a text is changed. A file that cannot
 * be read is an error that names it, never a shorter answer.
 */
app.get('/api/memories/text', rateLimitGeneral, async (c) => {
  const from = c.req.query('from');
  if (from !== undefined && !isCalendarDay(from)) {
    return c.json({ ok: false, error: 'Invalid from date' }, 400);
  }

  const workspace = resolveWorkspaceOrResponse(c, c.req.query('agentId'));
  if (workspace instanceof Response) return workspace;

  const unreadable = (name: string, err: unknown, status: 500 | 502 = 500) => {
    console.warn(`[memories] Failed to read ${name}:`, (err as Error).message);
    return c.json({ ok: false, error: `Could not read ${name}. Try again.` }, status);
  };
  const tooLarge = () => c.json({ ok: false, error: 'MEMORY.md is too large to show (max 2MB)' }, 413);

  const answer: MemoryTextAnswer = { ok: true, memory: null, days: [], older: false, daily: 'ok' };

  if (!await isWorkspaceLocal(path.dirname(workspace.memoryPath))) {
    answer.daily = 'unavailable';
    try {
      answer.memory = (await gatewayFilesGet(workspace.agentId, 'MEMORY.md'))?.content ?? null;
    } catch (err) {
      const missing = unsupportedRequirement(err);
      if (missing) return gatewayUnsupportedRead(c, missing, { ...answer });
      return unreadable('MEMORY.md', err, 502);
    }
    return answerBytes(answer) > MAX_TEXT_ANSWER_BYTES ? tooLarge() : c.json(answer);
  }

  try {
    const memory = await readTextStart(workspace.memoryPath, MAX_TEXT_ANSWER_BYTES);
    if (memory.cut) return tooLarge();
    answer.memory = memory.content;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return unreadable('MEMORY.md', err);
  }
  let size = answerBytes(answer);
  if (size > MAX_TEXT_ANSWER_BYTES) return tooLarge();

  let files: Awaited<ReturnType<typeof listDailyFiles>>;
  try {
    files = await listDailyFiles(workspace.memoryDir);
  } catch (err) {
    return unreadable('the memory folder', err);
  }
  const dated = files.filter(({ date }) => date !== null).reverse();
  const undated = files.filter(({ date }) => date === null);
  const wanted = from === undefined ? dated.slice(0, NEWEST_DAILY_FILES) : dated.filter(({ date }) => date !== null && date >= from);
  answer.older = wanted.length < dated.length;

  // A file without a day is no older or newer than the others, so it is always sent
  for (const { file, date } of [...wanted, ...undated]) {
    let text: Awaited<ReturnType<typeof readTextStart>>;
    try {
      text = await readTextStart(path.join(workspace.memoryDir, `${file}.md`), MAX_DAILY_TEXT_BYTES);
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      // Deleted since the folder was listed, or a link to a folder: no daily file
      if (code === 'ENOENT' || code === 'EISDIR') continue;
      return unreadable(`memory/${file}.md`, err);
    }
    const day: DailyText = { date, file, content: text.content, ...(text.cut ? { cut: true } : {}) };
    // And the comma before it
    size += answerBytes(day) + 1;
    if (size > MAX_TEXT_ANSWER_BYTES) {
      answer.older = true;
      break;
    }
    answer.days.push(day);
  }

  return c.json(answer);
});

const updateTextSchema = z.object({
  agentId: z.string().max(200).optional(),
  file: z.string().max(252, 'Invalid filename').refine((name) => isDailyFileName(`${name}.md`), 'Invalid filename').nullable(),
  at: z.number().int().min(0),
  baseContent: z.string().max(MAX_TEXT_ANSWER_BYTES, 'Content too long'),
  content: z.string().max(MAX_TEXT_ANSWER_BYTES, 'Content too long'),
});

/** A daily file as GET sends it. */
function dailyTextAsSent(text: string): Pick<DailyText, 'content' | 'cut'> {
  const bytes = Buffer.from(text);
  return bytes.length > MAX_DAILY_TEXT_BYTES ? { content: textBefore(bytes, MAX_DAILY_TEXT_BYTES), cut: true } : { content: text };
}

/** Whether GET could still send this text. One that it could not would be out of reach here for good. */
function canBeSent(text: string): boolean {
  return answerBytes({ ok: true, memory: text, days: [], older: false, daily: 'unavailable' }) <= MAX_TEXT_ANSWER_BYTES;
}

function changeText(text: string, range: TextRange, daily: boolean): RangeResult | { ok: false; status: 413; error: string } {
  if (daily) {
    const sent = dailyTextAsSent(text);
    const end = range.at + range.baseContent.length;
    // The line at the cut reaches further than the caller can know, unless the cut falls between two lines.
    if (sent.cut && (end > sent.content.length || (end === sent.content.length && !sent.content.endsWith('\n')))) {
      return { ok: false, status: 400, error: 'This part of the file was cut off when it was read, so it cannot be changed here' };
    }
  }
  const changed = replaceRange(text, range);
  if (changed.ok && !canBeSent(changed.text) && canBeSent(text)) {
    return { ok: false, status: 413, error: 'The file would be too large (max 2MB)' };
  }
  return changed;
}

/**
 * PUT /api/memories/text — Replace a range of a notes file, and leave every other byte as it is
 *
 * Body: { file: string | null, at: number, baseContent: string, content: string }
 *
 * `file` is `days[].file` of GET, or null for MEMORY.md. `at` counts UTF-16 units in the text GET sent,
 * and `baseContent` is what it read there. When the file reads otherwise at that place, nothing is
 * written and the answer is 409. The answer has the whole text as it is now, as GET would send it.
 */
app.put(
  '/api/memories/text',
  rateLimitGeneral,
  zValidator('json', updateTextSchema, (result, c) => {
    if (!result.success) {
      const msg = result.error.issues[0]?.message || 'Invalid request';
      return c.json({ ok: false, error: msg }, 400);
    }
  }),
  async (c) => {
    const { agentId, file, ...range } = c.req.valid('json');
    const workspace = resolveWorkspaceOrResponse(c, agentId ?? c.req.query('agentId'));
    if (workspace instanceof Response) return workspace;

    const isLocal = await isWorkspaceLocal(path.dirname(workspace.memoryPath));
    const daily = file !== null;
    if (daily && !isLocal) {
      return c.json({ ok: false, error: 'Daily memory files are not supported for remote workspaces', code: 'REMOTE_WORKSPACE' }, 501);
    }
    const filePath = getMemoryFilePath(workspace, file ?? undefined);

    /** `write` answers the text that is stored now. */
    const change = async (text: string | undefined, write: (next: string) => Promise<string>) => {
      if (text === undefined) return null;
      const changed = changeText(text, range, daily);
      if (!changed.ok || changed.text === text) return { ...changed, written: false };
      return { ...changed, text: await write(changed.text), written: true };
    };

    let result: Awaited<ReturnType<typeof change>>;
    try {
      result = isLocal
        ? await changeLocalNotes(workspace.agentId, async () => change(await readNotesToChange(filePath) ?? undefined, async (next) => {
          await writeTextAtomically(filePath, next);
          return next;
        }))
        : await withMutex(getMutexKey(workspace.agentId), async () => {
          const current = await readRemoteNotesToChange(workspace.agentId);
          // Hermes writes a memory file down in its own form
          return change(current?.content, async (next) => (await writeRemoteNotes(workspace.agentId, next, current?.hash))?.content ?? next);
        });
    } catch (err) {
      if (!isLocal) return remoteMemoryWriteFailure(c, err, 'text update', 'Failed to save the note');
      const refused = refusedChange(c, err);
      if (refused) return refused;
      // Deleted since it was read a moment ago
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error('[memories] PUT text error:', (err as Error).message);
        return c.json({ ok: false, error: 'Failed to save the note' }, 500);
      }
      result = null;
    }

    if (!result) return c.json({ ok: false, error: 'File not found' }, 404);
    if (!result.ok) return c.json({ ok: false, error: result.error }, result.status);

    if (result.written) {
      broadcast('memory.changed', { source: 'api', action: 'update', file: path.basename(filePath), agentId: workspace.agentId });
    }
    return c.json({ ok: true, file, ...(daily ? dailyTextAsSent(result.text) : { content: result.text }) });
  },
);

/**
 * GET /api/memories/section — Get raw markdown content of a section
 *
 * Query params:
 *   - title: Section title (required)
 *   - date: For daily files, the date (YYYY-MM-DD). Omit for MEMORY.md
 *
 * Returns: { ok: true, content: string } or { ok: false, error: string }
 */
app.get('/api/memories/section', rateLimitGeneral, async (c) => {
  const title = c.req.query('title');
  const date = c.req.query('date');

  if (!title) {
    return c.json({ ok: false, error: 'Missing title parameter' }, 400);
  }

  // Validate filename to prevent path traversal
  if (date && (!SAFE_FILENAME.test(date) || date.includes('..'))) {
    return c.json({ ok: false, error: 'Invalid filename' }, 400);
  }

  const workspace = resolveWorkspaceOrResponse(c, c.req.query('agentId'));
  if (workspace instanceof Response) return workspace;

  try {
    const filePath = getMemoryFilePath(workspace, date);
    const isLocal = await isWorkspaceLocal(path.dirname(workspace.memoryPath));
    if (date && !isLocal) {
      return c.json({ ok: false, error: 'Daily memory files are not available for remote workspaces', remoteWorkspace: true }, 404);
    }
    let content: string | null;
    if (isLocal) {
      content = await readMemoryFile(filePath);
    } else {
      try {
        content = (await gatewayFilesGet(workspace.agentId, 'MEMORY.md'))?.content ?? null;
      } catch (err) {
        const missing = unsupportedRequirement(err);
        if (missing) return gatewayUnsupportedRead(c, missing);
        return c.json({ ok: false, error: 'Could not read the memory file. Try again.' }, 502);
      }
    }
    if (!content) {
      return c.json({ ok: false, error: 'File not found' }, 404);
    }

    const lines = content.replace(/\r\n/g, '\n').split('\n');
    let sectionStart = -1;
    let sectionEnd = lines.length;

    // A day with no ## sections is one entry: its body is the section
    const wholeDay = date ? wholeDayEntry(lines, date) : null;
    if (wholeDay && wholeDay.title === title) {
      return c.json({ ok: true, content: wholeDay.body.join('\n').trim() });
    }

    // Find the section
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (sectionStart === -1) {
        if (trimmed.startsWith('## ') && trimmed.slice(3).trim() === title) {
          sectionStart = i;
        }
      } else {
        if (trimmed.startsWith('## ')) {
          sectionEnd = i;
          break;
        }
      }
    }

    if (sectionStart === -1) {
      return c.json({ ok: false, error: 'Section not found' }, 404);
    }

    // Extract section content (excluding the header itself)
    const sectionLines = lines.slice(sectionStart + 1, sectionEnd);
    const sectionContent = sectionLines.join('\n').trim();

    return c.json({ ok: true, content: sectionContent });
  } catch (err) {
    console.error('[memories] GET section error:', (err as Error).message);
    return c.json({ ok: false, error: 'Failed to read memory section' }, 500);
  }
});

/**
 * POST /api/memories — Store a new memory
 *
 * Body: { text: string, section?: string, category?: string, importance?: number }
 *
 * Writes the memory as a bullet point to MEMORY.md under the given section,
 * and also stores it in the gateway's LanceDB for vector search.
 */
app.post(
  '/api/memories',
  rateLimitGeneral,
  zValidator('json', createMemorySchema, (result, c) => {
    if (!result.success) {
      const msg = result.error.issues[0]?.message || 'Invalid request';
      return c.json({ ok: false, error: msg }, 400);
    }
  }),
  async (c) => {
    try {
      const body = c.req.valid('json');
      const workspace = resolveWorkspaceOrResponse(c, body.agentId ?? c.req.query('agentId'));
      if (workspace instanceof Response) return workspace;

      // A memory is one bullet. Line breaks would leave the lines after the first outside it: the list
      // would not show them and Delete would not remove them, so fold the text onto one line.
      const trimmedText = body.text.split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean).join(' ');
      const safeSection = (body.section ?? '').replace(/[\r\n]/g, ' ').trim();
      const section = safeSection || 'General';

      // 1. Write to MEMORY.md (primary display source)
      const isLocal = await isWorkspaceLocal(path.dirname(workspace.memoryPath));
      if (isLocal) {
        await changeLocalNotes(workspace.agentId, () => appendToMemoryFile(trimmedText, section, workspace.memoryPath));
      } else {
        // Remote workspace — read via gateway, modify in memory, write back
        try {
          await withMutex(getMutexKey(workspace.agentId), async () => {
            const file = await readRemoteNotesToChange(workspace.agentId);
            await writeRemoteNotes(workspace.agentId, appendItem(file?.content ?? NEW_MEMORY_FILE, trimmedText, section), file?.hash);
          });
        } catch (err) {
          return remoteMemoryWriteFailure(c, err, 'MEMORY.md write', 'Failed to store memory (remote workspace)');
        }
      }

      // 2. Also store in gateway LanceDB (for vector search) — best effort
      try {
        await invokeGatewayTool('memory_store', {
          text: trimmedText,
          category: body.category || 'other',
          importance: body.importance ?? 0.7,
        });
      } catch (err) {
        // Gateway store is best-effort; file write is what matters. A gateway without the tool is not news.
        if (!unsupportedRequirement(err)) {
          console.warn('[memories] Gateway memory_store failed (non-fatal):', (err as Error).message);
        }
      }

      // Broadcast memory change to all SSE clients
      broadcast('memory.changed', { source: 'api', action: 'create', section, agentId: workspace.agentId });

      return c.json({ ok: true, result: { written: true, section } });
    } catch (err) {
      const refused = refusedChange(c, err);
      if (refused) return refused;
      console.error('[memories] POST error:', (err as Error).message);
      return c.json({ ok: false, error: 'Failed to store memory' }, 500);
    }
  },
);

/**
 * PUT /api/memories/section — Update a section's content
 *
 * Body: { title: string, content: string, baseContent?: string, date?: string }
 *
 * `baseContent` is the section text the editor was opened on (what GET returned). When it is
 * sent and the section no longer reads that way, nothing is written and the answer is 409.
 */
const updateSectionSchema = z.object({
  title: z.string().min(1, 'Title is required').max(200, 'Title too long'),
  content: z.string().max(50000, 'Content too long'),
  baseContent: z.string().max(50000, 'Content too long').optional(),
  date: z.string().max(100).optional(),
  agentId: z.string().max(200).optional(),
});

app.put(
  '/api/memories/section',
  rateLimitGeneral,
  zValidator('json', updateSectionSchema, (result, c) => {
    if (!result.success) {
      const msg = result.error.issues[0]?.message || 'Invalid request';
      return c.json({ ok: false, error: msg }, 400);
    }
  }),
  async (c) => {
    try {
      const { title, content, baseContent, date, agentId } = c.req.valid('json');

      // Validate filename to prevent path traversal
      if (date && (!SAFE_FILENAME.test(date) || date.includes('..'))) {
        return c.json({ ok: false, error: 'Invalid filename' }, 400);
      }

      const workspace = resolveWorkspaceOrResponse(c, agentId ?? c.req.query('agentId'));
      if (workspace instanceof Response) return workspace;
      const filePath = getMemoryFilePath(workspace, date);

      /** Replace a section's content in a markdown string. */
      function replaceSectionContent(fileContent: string): { ok: true; newContent: string } | { ok: false; error: string; status: 404 | 409 } {
        const newline = fileContent.includes('\r\n') ? '\r\n' : '\n';
        const lines = fileContent.replace(/\r\n/g, '\n').split('\n');
        const normalizedBase = baseContent?.replace(/\r\n/g, '\n');
        const normalizedContent = content.replace(/\r\n/g, '\n');
        let sectionStart = -1;
        let sectionEnd = lines.length;

        // A day with no ## sections is one entry: its body is the section, under the heading that opens the file
        const wholeDay = date ? wholeDayEntry(lines, date) : null;
        if (wholeDay && wholeDay.title === title) {
          if (normalizedBase !== undefined && normalizedBase !== wholeDay.body.join('\n').trim()) {
            return { ok: false, error: 'Section changed since you opened it', status: 409 };
          }
          const joined = cleanBlankLines([...wholeDay.head, normalizedContent, '']).join('\n');
          return { ok: true, newContent: newline === '\r\n' ? joined.replace(/\n/g, '\r\n') : joined };
        }

        for (let i = 0; i < lines.length; i++) {
          const trimmed = lines[i].trim();
          if (sectionStart === -1) {
            if (trimmed.startsWith('## ') && trimmed.slice(3).trim() === title) {
              sectionStart = i;
            }
          } else {
            if (trimmed.startsWith('## ')) {
              sectionEnd = i;
              break;
            }
          }
        }

        if (sectionStart === -1) {
          return { ok: false, error: 'Section not found', status: 404 };
        }

        // The section may have changed since the editor loaded it (an agent appended bullets, or a
        // draft saved days ago came back). Compare as GET reads it, and leave the file alone on a mismatch.
        const currentContent = lines.slice(sectionStart + 1, sectionEnd).join('\n').trim();
        if (normalizedBase !== undefined && normalizedBase !== currentContent) {
          return { ok: false, error: 'Section changed since you opened it', status: 409 };
        }

        const newLines = [
          ...lines.slice(0, sectionStart + 1),
          normalizedContent,
          '',
          ...lines.slice(sectionEnd),
        ];
        const cleaned = cleanBlankLines(newLines);
        const joined = cleaned.join('\n');
        return { ok: true, newContent: newline === '\r\n' ? joined.replace(/\n/g, '\r\n') : joined };
      }

      // Try local first
      const isLocal = await isWorkspaceLocal(path.dirname(workspace.memoryPath));
      if (date && !isLocal) {
        return c.json({ ok: false, error: 'Daily memory files are not supported for remote workspaces', code: 'REMOTE_WORKSPACE' }, 501);
      }
      let result: { ok: true } | { ok: false; error: string; status: 404 | 409 };

      if (isLocal) {
        result = await changeLocalNotes(workspace.agentId, async () => {
          const fileContent = await readMemoryFile(filePath);
          if (!fileContent) {
            return { ok: false as const, error: 'File not found', status: 404 as const };
          }
          const replaced = replaceSectionContent(fileContent);
          if (!replaced.ok) return replaced;
          await writeTextAtomically(filePath, replaced.newContent);
          return { ok: true as const };
        });
      } else {
        // Gateway fallback for MEMORY.md
        try {
          result = await withMutex(getMutexKey(workspace.agentId), async () => {
            const file = await gatewayFilesGet(workspace.agentId, 'MEMORY.md');
            if (!file) {
              return { ok: false as const, error: 'File not found', status: 404 as const };
            }
            const replaced = replaceSectionContent(file.content);
            if (!replaced.ok) {
              return replaced;
            }
            await gatewayFilesSet(workspace.agentId, 'MEMORY.md', replaced.newContent);
            return { ok: true as const };
          });
        } catch (err) {
          return remoteMemoryWriteFailure(c, err, 'section update', 'Failed to update memory section');
        }
      }

      if (!result.ok) {
        return c.json({ ok: false, error: result.error }, result.status);
      }

      broadcast('memory.changed', {
        source: 'api',
        action: 'update',
        file: path.basename(filePath),
        section: title,
        agentId: workspace.agentId,
      });

      return c.json({
        ok: true,
        result: {
          updated: true,
          file: path.basename(filePath),
          section: title,
        }
      });
    } catch (err) {
      console.error('[memories] PUT section error:', (err as Error).message);
      return c.json({ ok: false, error: 'Failed to update memory section' }, 500);
    }
  },
);

/**
 * DELETE /api/memories — Delete a memory from MEMORY.md
 *
 * Body: { query: string, type?: 'section' | 'item' | 'daily' }
 */
app.delete(
  '/api/memories',
  rateLimitGeneral,
  zValidator('json', deleteMemorySchema, (result, c) => {
    if (!result.success) {
      const msg = result.error.issues[0]?.message || 'Invalid request';
      return c.json({ ok: false, error: msg }, 400);
    }
  }),
  async (c) => {
    try {
      const body = c.req.valid('json');
      const workspace = resolveWorkspaceOrResponse(c, body.agentId ?? c.req.query('agentId'));
      if (workspace instanceof Response) return workspace;

      const isDailyType = body.type === 'daily';
      const isLocal = await isWorkspaceLocal(path.dirname(workspace.memoryPath));
      if ((isDailyType || Boolean(body.date)) && !isLocal) {
        return c.json({ ok: false, error: 'Daily memory files are not supported for remote workspaces', code: 'REMOTE_WORKSPACE' }, 501);
      }

      let result: { deleted: boolean; file?: string };

      if (isLocal) {
        result = await changeLocalNotes(workspace.agentId, () => deleteMemory({
          text: body.query,
          type: body.type,
          section: body.section,
          date: body.date,
        }, workspace));
      } else {
        // Gateway fallback for MEMORY.md
        try {
          result = await withMutex(getMutexKey(workspace.agentId), async () => {
            const file = await readRemoteNotesToChange(workspace.agentId);
            if (!file) return { deleted: false };
            const rest = body.type === 'section'
              ? deleteSection(file.content, body.query)
              : deleteItem(file.content, body.query, body.section);
            if (rest === null) return { deleted: false };
            await writeRemoteNotes(workspace.agentId, rest, file.hash);
            return { deleted: true, file: 'MEMORY.md' };
          });
        } catch (err) {
          return remoteMemoryWriteFailure(c, err, 'delete', 'Failed to delete memory');
        }
      }

      if (result.deleted) {
        broadcast('memory.changed', {
          source: 'api',
          action: 'delete',
          file: result.file,
          agentId: workspace.agentId,
        });

        return c.json({
          ok: true,
          result: {
            deleted: 1,
            source: 'file',
            file: result.file,
            type: body.type || 'item',
          }
        });
      } else {
        const file = isDailyType ? `memory/${body.date}.md` : 'MEMORY.md';
        return c.json({ ok: false, error: `Memory not found in ${file}` }, 404);
      }
    } catch (err) {
      const refused = refusedChange(c, err);
      if (refused) return refused;
      console.error('[memories] DELETE error:', (err as Error).message);
      return c.json({ ok: false, error: 'Failed to delete memory' }, 500);
    }
  },
);

export default app;
