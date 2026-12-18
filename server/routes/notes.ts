/**
 * Agent notes API.
 *
 * Operators (session cookie, or any local caller when NERVE_AUTH is off) and
 * agents holding `Authorization: Bearer $NERVE_NOTES_TOKEN` can list, search,
 * read, create and edit the notes in the scratchpad store. Deleting stays
 * operator-only; an agent archives instead.
 *
 *   GET    /api/notes                 — list, filter and page notes
 *   POST   /api/notes/search          — every term matches; ranked, with snippets
 *   GET    /api/notes/:id             — one note (410 when it was deleted)
 *   POST   /api/notes                 — create or idempotently retry with an id
 *   PATCH  /api/notes/:id             — edit the text (versioned), pin, archive or restore
 *   DELETE /api/notes/:id?version=N   — operator only
 *
 * Every change is broadcast as `scratchpad.changed`. Note text and search
 * words are private: nothing here logs a body, quotes one in an error, or puts
 * a search word in a URL.
 * @module
 */

import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';
import { rateLimitGeneral, rateLimitPolling } from '../middleware/rate-limit.js';
import { resolveNotesCaller, type NotesCaller } from '../lib/notes-auth.js';
import { getScratchpadStore, NOTE_TEXT_MAX, type ScratchpadNote } from '../lib/scratchpad-store.js';
import {
  broadcastPending,
  invalid,
  patchSchema,
  readBody,
  storeError,
  textSchema,
  versionSchema,
} from '../lib/note-api.js';

const app = new Hono();

const SNIPPET_LENGTH = 160;

type Json = (body: unknown, status?: number) => Response;

function requireCaller(c: Context, allowed: readonly NotesCaller[]): NotesCaller | Response {
  const caller = resolveNotesCaller(c);
  const json = c.json.bind(c) as Json;
  if (caller === 'invalid') return json({ error: 'Invalid notes token', code: 'unauthorized' }, 401);
  if (caller === null) return json({ error: 'Authentication required', code: 'unauthorized' }, 401);
  if (!allowed.includes(caller)) return json({ error: 'operator_only' }, 403);
  return caller;
}

const noStore = createMiddleware(async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
});

app.use('/api/notes', noStore);
app.use('/api/notes/*', noStore);

// ── Validation ───────────────────────────────────────────────────────

const archivedSchema = z.enum(['exclude', 'include', 'only']);

const listQuerySchema = z.object({
  archived: archivedSchema.optional(),
  pinned: z.enum(['true', 'false']).optional(),
  limit: z.string().regex(/^\d+$/).optional(),
  offset: z.string().regex(/^\d+$/).optional(),
});

interface ListQuery {
  archived: z.infer<typeof archivedSchema>;
  pinned?: boolean;
  limit: number;
  offset: number;
}

const LIST_QUERY_DETAILS = 'archived is exclude, include or only; pinned is true or false; limit is 1 to 500; offset is 0 or more.';

function parseListQuery(raw: Record<string, string>): ListQuery | null {
  const parsed = listQuerySchema.safeParse(raw);
  if (!parsed.success) return null;
  const limit = parsed.data.limit === undefined ? 100 : Number(parsed.data.limit);
  const offset = parsed.data.offset === undefined ? 0 : Number(parsed.data.offset);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) return null;
  if (!Number.isSafeInteger(offset) || offset < 0) return null;
  return {
    archived: parsed.data.archived ?? 'exclude',
    pinned: parsed.data.pinned === undefined ? undefined : parsed.data.pinned === 'true',
    limit,
    offset,
  };
}

const searchSchema = z.object({
  query: z.string()
    .transform((value) => value.trim())
    .refine((value) => value.length >= 1 && value.length <= 500),
  archived: archivedSchema.default('exclude'),
  limit: z.number().int().min(1).max(100).default(20),
});

const createSchema = z.object({
  id: z.uuid().optional(),
  text: textSchema,
});

// ── Search ───────────────────────────────────────────────────────────

function normalizeChar(char: string): string {
  // Lower-casing one character at a time cannot see the end of a word, so a final sigma stays
  // apart from σ; and ß has no one-letter partner in upper case (STRASSE). Fold both.
  return char.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/ς/gu, 'σ')
    .replace(/ß/gu, 'ss');
}

function normalizeTerm(value: string): string {
  let out = '';
  for (const char of value) out += normalizeChar(char);
  return out;
}

interface NormalizedText {
  text: string;
  /** For each UTF-16 unit of `text`, the code-point index of the source character it came from. */
  source: number[];
}

function normalizeText(value: string): NormalizedText {
  let text = '';
  const source: number[] = [];
  let index = 0;
  for (const char of value) {
    const piece = normalizeChar(char);
    for (const unit of piece) {
      for (let i = 0; i < unit.length; i += 1) source.push(index);
      text += unit;
    }
    index += 1;
  }
  return { text, source };
}

function countOccurrences(haystack: string, term: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(term, from);
    if (at === -1) return count;
    count += 1;
    from = at + term.length;
  }
}

function buildSnippet(original: string, normalized: NormalizedText, startNorm: number, endNorm: number): string {
  const chars = Array.from(original);
  const total = chars.length;
  if (total <= SNIPPET_LENGTH) return chars.join('').replace(/\r\n|\r|\n/g, ' ');
  const startChar = normalized.source[startNorm] ?? 0;
  const endChar = (normalized.source[endNorm - 1] ?? startChar) + 1;
  const center = Math.floor((startChar + endChar) / 2);
  let from = Math.max(0, center - Math.floor(SNIPPET_LENGTH / 2));
  const to = Math.min(total, from + SNIPPET_LENGTH);
  if (to === total) from = Math.max(0, total - SNIPPET_LENGTH);
  const body = chars.slice(from, to).join('').replace(/\r\n|\r|\n/g, ' ');
  return `${from > 0 ? '…' : ''}${body}${to < total ? '…' : ''}`;
}

interface SearchMatch {
  note: ScratchpadNote;
  occurrences: number;
  normalized: NormalizedText;
  matchStart: number;
  matchLength: number;
}

function searchNotes(notes: ScratchpadNote[], query: string, archived: ListQuery['archived'], limit: number) {
  const terms = normalizeTerm(query).split(/\s+/u).filter((term) => term.length > 0);
  const matches: SearchMatch[] = [];
  if (terms.length > 0) {
    for (const note of notes) {
      if (archived === 'exclude' && note.archivedAt !== null) continue;
      if (archived === 'only' && note.archivedAt === null) continue;
      const normalized = normalizeText(note.text);
      let occurrences = 0;
      let matchStart = -1;
      let matchLength = 0;
      let everyTermMatches = true;
      for (const term of terms) {
        const at = normalized.text.indexOf(term);
        if (at === -1) {
          everyTermMatches = false;
          break;
        }
        occurrences += countOccurrences(normalized.text, term);
        if (matchStart === -1 || at < matchStart) {
          matchStart = at;
          matchLength = term.length;
        }
      }
      if (!everyTermMatches) continue;
      matches.push({ note, occurrences, normalized, matchStart, matchLength });
    }
  }
  matches.sort((a, b) =>
    b.occurrences - a.occurrences
    || Number(b.note.pinned) - Number(a.note.pinned)
    || b.note.updatedAt - a.note.updatedAt
    || (a.note.id < b.note.id ? -1 : a.note.id > b.note.id ? 1 : 0));
  const total = matches.length;
  const results = matches.slice(0, limit).map((match) => ({
    note: match.note,
    snippet: buildSnippet(match.note.text, match.normalized, match.matchStart, match.matchStart + match.matchLength),
  }));
  return { results, total };
}

// ── Routes ───────────────────────────────────────────────────────────

app.get('/api/notes', rateLimitPolling, async (c) => {
  const caller = requireCaller(c, ['operator', 'agent']);
  if (caller instanceof Response) return caller;
  const query = parseListQuery(c.req.query());
  if (!query) return invalid(c, LIST_QUERY_DETAILS);
  try {
    const { notes, revision } = await getScratchpadStore().list();
    broadcastPending();
    const filtered = notes.filter((note) => {
      if (query.archived === 'exclude' && note.archivedAt !== null) return false;
      if (query.archived === 'only' && note.archivedAt === null) return false;
      if (query.pinned !== undefined && note.pinned !== query.pinned) return false;
      return true;
    });
    filtered.sort((a, b) =>
      Number(b.pinned) - Number(a.pinned)
      || b.updatedAt - a.updatedAt
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return c.json({
      notes: filtered.slice(query.offset, query.offset + query.limit),
      total: filtered.length,
      revision,
      limit: query.limit,
      offset: query.offset,
    });
  } catch (err) {
    return storeError(c, err);
  }
});

app.post('/api/notes/search', rateLimitGeneral, async (c) => {
  const caller = requireCaller(c, ['operator', 'agent']);
  if (caller instanceof Response) return caller;
  const input = await readBody(c, searchSchema);
  if (!input) {
    return invalid(c, 'Send a query of 1 to 500 characters, archived exclude, include or only, and limit 1 to 100.');
  }
  try {
    const { notes, revision } = await getScratchpadStore().list();
    broadcastPending();
    const { results, total } = searchNotes(notes, input.query, input.archived, input.limit);
    return c.json({ results, total, revision });
  } catch (err) {
    return storeError(c, err);
  }
});

app.get('/api/notes/:id', rateLimitPolling, async (c) => {
  const caller = requireCaller(c, ['operator', 'agent']);
  if (caller instanceof Response) return caller;
  try {
    const { note, revision } = await getScratchpadStore().get(c.req.param('id'));
    broadcastPending();
    return c.json({ note, revision });
  } catch (err) {
    return storeError(c, err);
  }
});

app.post('/api/notes', rateLimitGeneral, async (c) => {
  const caller = requireCaller(c, ['operator', 'agent']);
  if (caller instanceof Response) return caller;
  const input = await readBody(c, createSchema);
  if (!input) return invalid(c, `A note needs 1 to ${NOTE_TEXT_MAX} characters of text and, when sent, a UUID.`);
  try {
    const { note, revision, changed } = await getScratchpadStore().create({
      id: input.id ?? randomUUID(),
      text: input.text,
    });
    broadcastPending();
    return c.json({ note, revision }, changed ? 201 : 200);
  } catch (err) {
    return storeError(c, err);
  }
});

app.patch('/api/notes/:id', rateLimitGeneral, async (c) => {
  const caller = requireCaller(c, ['operator', 'agent']);
  if (caller instanceof Response) return caller;
  const patch = await readBody(c, patchSchema);
  if (!patch) {
    return invalid(c, `Send text of 1 to ${NOTE_TEXT_MAX} characters with its version, pinned or archived.`);
  }
  try {
    const { note, revision, changed } = await getScratchpadStore().update(c.req.param('id'), patch);
    broadcastPending();
    return c.json({ note, revision, changed });
  } catch (err) {
    return storeError(c, err);
  }
});

app.delete('/api/notes/:id', rateLimitGeneral, async (c) => {
  const caller = requireCaller(c, ['operator']);
  if (caller instanceof Response) return caller;
  const version = versionSchema.safeParse(c.req.query('version'));
  if (!version.success) return invalid(c, 'Send the version of the note as ?version=.');
  try {
    await getScratchpadStore().remove(c.req.param('id'), version.data);
    broadcastPending();
    return c.json({ ok: true });
  } catch (err) {
    return storeError(c, err);
  }
});

export default app;
