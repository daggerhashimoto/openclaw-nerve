/**
 * Memory API Routes
 *
 * GET  /api/memories     — Parsed memory data from MEMORY.md + daily files
 * GET  /api/memories/text — MEMORY.md and the daily files as they are written
 * POST /api/memories     — Store a new memory via gateway RPC
 * DELETE /api/memories   — Delete a memory via gateway RPC
 *
 * Response: Array of { type: "section"|"item"|"daily", text, date? }
 */

import { Hono, type Context } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { invokeGatewayTool } from '../lib/gateway-client.js';
import { writeTextAtomically } from '../lib/files.js';
import { rateLimitGeneral } from '../middleware/rate-limit.js';
import { broadcast } from './events.js';
import { withMutex } from '../lib/mutex.js';
import type { MemoryItem } from '../types.js';
import { resolveAgentWorkspace, type AgentWorkspace } from '../lib/agent-workspace.js';
import { isWorkspaceLocal } from '../lib/workspace-detect.js';
import { gatewayFilesGet, gatewayFilesSet } from '../lib/gateway-rpc.js';
import { gatewayUnsupportedAction, gatewayUnsupportedRead, unsupportedRequirement } from '../lib/gateway-support.js';

/**
 * A failed write to MEMORY.md through the gateway. "Not available on this gateway" when it does
 * not take the write; the gateway's own reason with 422 when it refused it (a content check, a size
 * limit, a file changed since it was read); else the route's usual 500, as before.
 */
function remoteMemoryWriteFailure(c: Context, err: unknown, action: string, fallback: string) {
  const missing = unsupportedRequirement(err);
  if (missing) return gatewayUnsupportedAction(c, missing);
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
 * Delete a section (header + all content until next section) from file content
 */
function deleteSectionFromLines(lines: string[], sectionTitle: string): string[] | null {
  let sectionStart = -1;
  let sectionEnd = lines.length;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (sectionStart === -1) {
      // Looking for the section to delete
      if (trimmed.startsWith('## ') && trimmed.slice(3).trim() === sectionTitle) {
        sectionStart = i;
      }
    } else {
      // Found section, looking for next section header
      if (trimmed.startsWith('## ')) {
        sectionEnd = i;
        break;
      }
    }
  }

  if (sectionStart === -1) {
    return null;
  }

  // Remove lines from sectionStart to sectionEnd (exclusive)
  return [...lines.slice(0, sectionStart), ...lines.slice(sectionEnd)];
}

/**
 * Delete a single line (bullet point) from file content.
 * When `section` is provided, only matches within that `## section`; always removes at most one bullet.
 */
function deleteItemFromLines(lines: string[], itemText: string, section?: string): string[] | null {
  let currentSection: string | null = null;
  let removed = false;

  const filtered = lines.filter((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('## ')) {
      currentSection = trimmed.slice(3).trim();
      return true;
    }
    if (removed) return true;
    if (section !== undefined && currentSection !== section) return true;

    // Match bullet points or numbered lists
    if (/^[-*]\s+/.test(trimmed) || /^\d+\.\s/.test(trimmed)) {
      const clean = trimmed
        .replace(/^[-*]\s+|^\d+\.\s+/, '')
        .replace(/\*\*/g, '')
        .replace(/`/g, '');
      if (clean.trim() === itemText) {
        removed = true;
        return false;
      }
    }
    return true;
  });

  if (!removed) {
    return null;
  }

  return filtered;
}

/**
 * A daily file the agent wrote as notes with no `## ` heading is one entry, the whole file. Its title
 * is the `# ` heading that opens the file, else the file name; `head` is that heading line and `body`
 * the notes below it. Returns null for a file that has `## ` sections, or whose body is empty.
 */
function wholeDayEntry(lines: string[], name: string): { title: string; head: string[]; body: string[] } | null {
  if (lines.some((line) => line.trim().startsWith('## '))) return null;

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

function getMutexKey(agentId: string): string {
  return `memory-file:${agentId}`;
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

  try {
    const filePath = getMemoryFilePath(workspace, type === 'daily' ? date : undefined);
    let content: string;
    try {
      content = await fs.readFile(filePath, 'utf8');
    } catch (readErr) {
      if ((readErr as NodeJS.ErrnoException).code === 'ENOENT') {
        return { deleted: false };
      }
      throw readErr;
    }
    if (!content) {
      return { deleted: false };
    }

    const newline = content.includes('\r\n') ? '\r\n' : '\n';
    const lines = content.replace(/\r\n/g, '\n').split('\n');
    let result: string[] | null = null;

    const wholeDay = type === 'daily' && date ? wholeDayEntry(lines, date) : null;
    if (wholeDay && wholeDay.title === text) {
      // A day with no ## sections is its file: delete the file
      await fs.unlink(filePath);
      return { deleted: true, file: path.basename(filePath) };
    }

    if (type === 'section' || type === 'daily') {
      // Delete entire section (header + content until next section)
      result = deleteSectionFromLines(lines, text);
    } else {
      // Delete single item (bullet point)
      result = deleteItemFromLines(lines, text, section);
    }

    if (!result) {
      return { deleted: false };
    }

    // Clean up and save
    const cleaned = cleanBlankLines(result);
    await writeTextAtomically(filePath, cleaned.join(newline));

    return { deleted: true, file: path.basename(filePath) };
  } catch (err) {
    console.error('[memories] Failed to delete:', (err as Error).message);
    throw err;
  }
}

async function readMemoryFile(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** Insert a single bullet without reformatting other sections. */
function appendMemory(content: string | null, text: string, section: string): string {
  const original = content === null ? '# MEMORY.md\n' : content;
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  const lines = original.split('\n');
  const header = `## ${section}`;
  const start = lines.findIndex(line => line.trim().toLowerCase() === header.toLowerCase());
  if (start === -1) {
    const separator = original.endsWith('\n') ? newline : newline + newline;
    return `${original}${separator}${header}${newline}- ${text}${newline}`;
  }
  let insertAt = start + 1;
  for (let i = start + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('## ')) break;
    if (trimmed) insertAt = i + 1;
  }
  lines.splice(insertAt, 0, `- ${text}${newline === '\r\n' && insertAt < lines.length ? '\r' : ''}`);
  return lines.join('\n');
}

async function appendToMemoryFile(text: string, section: string, filePath: string): Promise<void> {
  const existing = await readMemoryFile(filePath);
  if (existing === null) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    try {
      await writeTextAtomically(filePath, appendMemory(null, text, section), true);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const raced = await readMemoryFile(filePath);
      await writeTextAtomically(filePath, appendMemory(raced, text, section), false);
      return;
    }
  }
  await writeTextAtomically(filePath, appendMemory(existing, text, section), false);
}

/** Parse MEMORY.md content into MemoryItem array. */
function parseMemoryContent(content: string): MemoryItem[] {
  const memories: MemoryItem[] = [];
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('## ')) {
      memories.push({ type: 'section', text: trimmed.slice(3).trim() });
    } else if (/^[-*]\s+/.test(trimmed) || /^\d+\.\s/.test(trimmed)) {
      const clean = trimmed
        .replace(/^[-*]\s+|^\d+\.\s+/, '')
        .replace(/\*\*/g, '')
        .replace(/`/g, '');
      if (clean.length > 0) {
        memories.push({ type: 'item', text: clean });
      }
    }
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
        const lines = fileContent.replace(/\r\n/g, '\n').split('\n');
        const wholeDay = wholeDayEntry(lines, date);
        const titles = wholeDay
          ? [wholeDay.title]
          : lines.map((line) => line.trim()).filter((line) => line.startsWith('## ')).map((line) => line.slice(3).trim());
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

    // A byte 10xxxxxx continues the character before it, and a character has at most three of them.
    let end = maxBytes;
    while (end > maxBytes - 3 && (bytes[end] & 0xc0) === 0x80) end -= 1;
    return { content: bytes.toString('utf8', 0, end), cut: true };
  } finally {
    await file.close();
  }
}

function answerBytes(part: MemoryTextAnswer | DailyText): number {
  return Buffer.byteLength(JSON.stringify(part));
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
      && entry.name.length > '.md'.length && entry.name.endsWith('.md') && SAFE_FILENAME.test(entry.name))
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
        await withMutex(getMutexKey(workspace.agentId), () => appendToMemoryFile(trimmedText, section, workspace.memoryPath));
      } else {
        // Remote workspace — read via gateway, modify in memory, write back
        try {
          await withMutex(getMutexKey(workspace.agentId), async () => {
            const file = await gatewayFilesGet(workspace.agentId, 'MEMORY.md');
            const content = appendMemory(file === null ? null : file.content, trimmedText, section);
            await gatewayFilesSet(workspace.agentId, 'MEMORY.md', content);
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
        result = await withMutex(getMutexKey(workspace.agentId), async () => {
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
        result = await withMutex(getMutexKey(workspace.agentId), () => deleteMemory({
          text: body.query,
          type: body.type,
          section: body.section,
          date: body.date,
        }, workspace));
      } else {
        // Gateway fallback for MEMORY.md
        try {
          result = await withMutex(getMutexKey(workspace.agentId), async () => {
            const file = await gatewayFilesGet(workspace.agentId, 'MEMORY.md');
            if (!file) {
              return { deleted: false };
            }
            const newline = file.content.includes('\r\n') ? '\r\n' : '\n';
            const lines = file.content.replace(/\r\n/g, '\n').split('\n');
            let modified: string[] | null = null;

            if (body.type === 'section') {
              modified = deleteSectionFromLines(lines, body.query);
            } else {
              modified = deleteItemFromLines(lines, body.query, body.section);
            }

            if (modified) {
              const cleaned = cleanBlankLines(modified);
              await gatewayFilesSet(workspace.agentId, 'MEMORY.md', cleaned.join(newline));
              return { deleted: true, file: 'MEMORY.md' };
            }
            return { deleted: false };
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
      console.error('[memories] DELETE error:', (err as Error).message);
      return c.json({ ok: false, error: 'Failed to delete memory' }, 500);
    }
  },
);

export default app;
