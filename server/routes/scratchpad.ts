/**
 * Scratchpad API Routes
 *
 * GET    /api/scratchpad/notes      — Every note, archived ones included
 * POST   /api/scratchpad/notes      — Create a note under an ID the device picked
 * PATCH  /api/scratchpad/notes/:id  — Edit the text (versioned), pin, archive or restore
 * DELETE /api/scratchpad/notes/:id  — Delete a note (versioned)
 *
 * Each change is broadcast as `scratchpad.changed`. Notes are private: their text goes to the
 * signed-in clients and nowhere else, so nothing here logs a body or quotes one in an error, and
 * searching is left to the client to keep the words out of the request log.
 * @module
 */

import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { rateLimitGeneral, rateLimitPolling } from '../middleware/rate-limit.js';
import {
  getScratchpadStore,
  NOTE_TEXT_MAX,
  NoteConflictError,
  NoteDeletedError,
  NoteNotFoundError,
  ScratchpadUnreadableError,
} from '../lib/scratchpad-store.js';
import { broadcast } from './events.js';

const app = new Hono();

const textSchema = z.string().max(NOTE_TEXT_MAX).refine((text) => text.trim().length > 0);

const createSchema = z.object({
  id: z.uuid(),
  text: textSchema,
  createdAt: z.number().int().positive().optional(),
});

const patchSchema = z.object({
  text: textSchema.optional(),
  version: z.number().int().positive().optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
})
  .refine((patch) => patch.text !== undefined || patch.pinned !== undefined || patch.archived !== undefined)
  .refine((patch) => patch.text === undefined || patch.version !== undefined);

const versionSchema = z.coerce.number().int().positive();

async function readBody<T>(c: Context, schema: z.ZodType<T>): Promise<T | null> {
  // Neither the JSON error nor the schema error is passed on: both can quote the note.
  const body: unknown = await c.req.json().catch(() => undefined);
  const parsed = schema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

function invalid(c: Context, details: string) {
  return c.json({ error: 'validation_error', details }, 400);
}

function storeError(c: Context, err: unknown) {
  if (err instanceof NoteConflictError) {
    return c.json({ error: 'version_conflict', latest: err.latest, revision: err.revision }, 409);
  }
  if (err instanceof NoteDeletedError) return c.json({ error: 'deleted' }, 410);
  if (err instanceof NoteNotFoundError) return c.json({ error: 'not_found' }, 404);
  if (err instanceof ScratchpadUnreadableError) {
    console.error('[scratchpad]', err.message);
    return c.json({ error: 'store_unreadable' }, 503);
  }
  throw err;
}

app.get('/api/scratchpad/notes', rateLimitPolling, async (c) => {
  try {
    return c.json(await getScratchpadStore().list());
  } catch (err) {
    return storeError(c, err);
  }
});

app.post('/api/scratchpad/notes', rateLimitGeneral, async (c) => {
  const input = await readBody(c, createSchema);
  if (!input) return invalid(c, `A note needs a UUID and 1 to ${NOTE_TEXT_MAX} characters of text.`);
  try {
    const { note, revision, changed } = await getScratchpadStore().create(input);
    if (changed) broadcast('scratchpad.changed', { revision, note });
    return c.json({ note, revision }, changed ? 201 : 200);
  } catch (err) {
    return storeError(c, err);
  }
});

app.patch('/api/scratchpad/notes/:id', rateLimitGeneral, async (c) => {
  const patch = await readBody(c, patchSchema);
  if (!patch) {
    return invalid(c, `Send text of 1 to ${NOTE_TEXT_MAX} characters with its version, pinned or archived.`);
  }
  try {
    const { note, revision, changed } = await getScratchpadStore().update(c.req.param('id'), patch);
    if (changed) broadcast('scratchpad.changed', { revision, note });
    return c.json({ note, revision, changed });
  } catch (err) {
    return storeError(c, err);
  }
});

app.delete('/api/scratchpad/notes/:id', rateLimitGeneral, async (c) => {
  const version = versionSchema.safeParse(c.req.query('version'));
  if (!version.success) return invalid(c, 'Send the version of the note as ?version=.');
  const id = c.req.param('id');
  try {
    const removed = await getScratchpadStore().remove(id, version.data);
    if (removed) broadcast('scratchpad.changed', { revision: removed.revision, deletedId: id });
    return c.json({ ok: true });
  } catch (err) {
    return storeError(c, err);
  }
});

export default app;
