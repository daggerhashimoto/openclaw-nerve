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

import { Hono } from 'hono';
import { z } from 'zod';
import { rateLimitGeneral, rateLimitPolling } from '../middleware/rate-limit.js';
import { getScratchpadStore, NOTE_TEXT_MAX } from '../lib/scratchpad-store.js';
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

const createSchema = z.object({
  id: z.uuid(),
  text: textSchema,
  createdAt: z.number().int().positive().optional(),
});

app.get('/api/scratchpad/notes', rateLimitPolling, async (c) => {
  try {
    const result = await getScratchpadStore().list();
    broadcastPending();
    return c.json(result);
  } catch (err) {
    return storeError(c, err);
  }
});

app.post('/api/scratchpad/notes', rateLimitGeneral, async (c) => {
  const input = await readBody(c, createSchema);
  if (!input) return invalid(c, `A note needs a UUID and 1 to ${NOTE_TEXT_MAX} characters of text.`);
  try {
    const { note, revision, changed } = await getScratchpadStore().create(input);
    broadcastPending();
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
    broadcastPending();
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
    await getScratchpadStore().remove(id, version.data);
    broadcastPending();
    return c.json({ ok: true });
  } catch (err) {
    return storeError(c, err);
  }
});

export default app;
