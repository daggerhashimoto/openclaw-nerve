/**
 * The `memory_store` tool for `POST /tools/invoke`, on Hermes' memory: Nerve calls it after it has
 * written a new memory into MEMORY.md (server/routes/memories.ts POST /api/memories, `{text,
 * category, importance}`, best effort, its result unread).
 *
 * On OpenClaw the tool saves into a vector store beside the file. Hermes has none: its memory is the
 * file. So the tool is Hermes' own memory `add` on MEMORY.md (memory_tool_store.py:405-421): the text
 * stripped and scanned, a duplicate left alone, refused over the char limit, written under Hermes'
 * lock. After Nerve's own write the entry is already there and the tool answers `duplicate`, so a
 * memory added from Nerve is stored once. Like OpenClaw's memory-lancedb, an exact duplicate is
 * skipped. `category` and `importance` have no place in Hermes' memory and are not kept.
 *
 * `TOOL_HANDLERS` in src/tools/invoke.ts lists `WORKSPACE_TOOL_HANDLERS`. An input error answers
 * 400 and a workspace that is off or busy 503, through the facade's mapping of `MethodError`.
 */
import { ErrorCodes, invalidRequest, MethodError } from '../protocol/frames.js';
import type { SidecarContext } from '../methods/context.js';
import { workspaceFor } from '../methods/workspace.js';
import { ENTRY_DELIMITER, LINE_BREAK_MARK, pyStrip } from './memoryFormat.js';

/** Nerve caps a memory's text at 10000 characters (server/routes/memories.ts createMemorySchema). */
const MAX_TEXT = 10_000;

export async function memoryStore(args: Readonly<Record<string, unknown>>, ctx: SidecarContext): Promise<unknown> {
  const text = args.text;
  if (typeof text !== 'string' || !text.trim()) throw invalidRequest('text is required');
  if (text.length > MAX_TEXT) throw invalidRequest(`text is longer than ${MAX_TEXT} characters`);
  // Nerve shows an entry's line breaks as LINE_BREAK_MARK, and its own write through
  // agents.files.set has already turned them back into line breaks: the same text here matches
  // that entry instead of adding a second one
  // Hermes reads MEMORY.md in text mode, where \r\n and \r are line breaks: so are they here
  const entry = text.split(LINE_BREAK_MARK).join('\n').replace(/\r\n?/g, '\n');
  // The entry delimiter is the file's structure: as content it would split this entry or the next
  // on a later read, also as a last line holding only § (the stripped text is what is stored)
  const content = pyStrip(entry);
  if (content.includes(ENTRY_DELIMITER) || content.endsWith('\n§')) throw invalidRequest('text cannot contain a line holding only §: it separates Hermes\' memory entries');
  const workspace = workspaceFor(ctx);
  if (!workspace) throw new MethodError(ErrorCodes.UNAVAILABLE, 'Hermes\' memory is not available: HERMES_SIDECAR_HERMES_HOME is not set to a home this sidecar can read');
  const added = await workspace.addMemory('memory', entry);
  return {
    content: [{ type: 'text', text: added.action === 'created' ? `Stored in Hermes' memory (${added.usage}).` : 'Already in Hermes\' memory; no duplicate added.' }],
    details: { action: added.action, target: 'memory', usage: added.usage },
  };
}

/** The tools this group adds to `POST /tools/invoke`. */
export const WORKSPACE_TOOL_HANDLERS = {
  memory_store: memoryStore,
} as const;
