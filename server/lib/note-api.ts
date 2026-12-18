/**
 * Pieces shared by the scratchpad UI API and the agent notes API: request
 * validation, the mapping from store errors to answers, and the live
 * `scratchpad.changed` event. Neither router logs a note body or quotes one in
 * an error.
 * @module
 */

import type { Context } from 'hono';
import { z } from 'zod';
import {
  getScratchpadStore,
  NOTE_TEXT_MAX,
  NoteConflictError,
  NoteDeletedError,
  NoteNotFoundError,
  ScratchpadUnreadableError,
} from './scratchpad-store.js';
import { broadcast } from '../routes/events.js';

export const textSchema = z.string().max(NOTE_TEXT_MAX).refine((text) => text.trim().length > 0);

export const patchSchema = z.object({
  text: textSchema.optional(),
  version: z.number().int().positive().optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
})
  .refine((patch) => patch.text !== undefined || patch.pinned !== undefined || patch.archived !== undefined)
  .refine((patch) => patch.text === undefined || patch.version !== undefined);

export const versionSchema = z.coerce.number().int().positive();

export async function readBody<T>(c: Context, schema: z.ZodType<T>): Promise<T | null> {
  // Neither the JSON error nor the schema error is passed on: both can quote the note.
  const body: unknown = await c.req.json().catch(() => undefined);
  const parsed = schema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

export function invalid(c: Context, details: string) {
  return c.json({ error: 'validation_error', details }, 400);
}

export function storeError(c: Context, err: unknown) {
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

export function broadcastPending() {
  getScratchpadStore().announcePending((change) => broadcast('scratchpad.changed', change));
}
