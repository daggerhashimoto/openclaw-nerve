/**
 * Prompts of a Claude CLI agent as chat.history holds them twice.
 *
 * A claude-cli agent's session is mirrored into the gateway transcript: the
 * gateway records the prompt when it is sent (`idempotencyKey: <key>:user`), and
 * the importer later adds the prompt as the Claude CLI received it
 * (`__openclaw.importedFrom: 'claude-cli'`, no key). OpenClaw merges the two rows
 * when the prompt is plain text, but not when files or images came with it, so
 * both reach Nerve, and the imported copy reads differently:
 *
 * - an image turn ends with `@<cache dir>/.openclaw-cli-images/<sha256>.<ext>`
 *   lines, one for each image the CLI was handed;
 * - files sent as native attachments are announced with `[media attached: N files]`
 *   and one `[media attached i/N: <path> (<mime>) | media://inbound/<id> "<name>"]`
 *   line each ahead of the prompt, `[media attached: media://inbound/<id>]` lines
 *   after it, and the text of each file as a `<file name="...">` block.
 *
 * The functions here read those differences out of a prompt's text and drop the
 * imported copy when the gateway's own row is in the read. Pure: no React, no state.
 */
import type { ChatMessage } from '@/types';
import { extractText } from '@/utils/helpers';

/**
 * How far apart (ms) a prompt and its imported copy can be. The copy normally
 * follows within seconds; a prompt that queued behind a running turn reaches the
 * CLI later. OpenClaw's own merge allows the same.
 */
export const TWIN_WINDOW_MS = 5 * 60_000;

/** Where OpenClaw keeps the images it hands a CLI agent (the same test OpenClaw's importer makes). */
function isCliImageCachePath(path: string): boolean {
  const parts = path.replace(/\\/g, '/').split('/');
  return parts.some((part, index) => (
    part === '.openclaw-cli-images'
    || (part === 'openclaw-cli-images' && /^openclaw(?:-\d+)?$/.test(parts[index - 1] ?? ''))
  ));
}

/**
 * Take the trailing `@<path>` lines that name OpenClaw's cached CLI images off a
 * prompt. Only a block at the very end of the text, and only paths in that cache:
 * any other `@` text is left as written.
 */
export function stripTrailingCliImageMentions(text: string): string {
  const lines = text.split('\n');
  let end = lines.length;
  while (end > 0 && !lines[end - 1].trim()) end -= 1;
  const textEnd = end;
  while (end > 0) {
    const line = lines[end - 1].trim();
    if (!line.startsWith('@') || !isCliImageCachePath(line.slice(1))) break;
    end -= 1;
  }
  if (end === textEnd) return text;
  return lines.slice(0, end).join('\n').trimEnd();
}

/** One line of the `[media attached ...]` block that announces native attachments. */
const MEDIA_ATTACHED_LINE = /^\[media attached\b[^\n]*\]$/;
/** The lines that follow the prompt: a reference for each file, then the text of each file. */
const MEDIA_REFERENCE_LINE = /^\[media attached: media:\/\/[^\n]*\]$/;
const FILE_BLOCK_START = /^<file name="/;

/**
 * Take the lines OpenClaw wraps around a prompt that came with native file
 * attachments off it, leaving the prompt. Nothing changes unless the text opens
 * with the `[media attached ...]` block, so a `<file name="...">` in an ordinary
 * message is safe.
 */
export function stripCliMediaAnnotations(text: string): string {
  const lines = text.split('\n');
  let start = 0;
  while (start < lines.length && MEDIA_ATTACHED_LINE.test(lines[start].trim())) start += 1;
  if (start === 0) return text;
  let end = lines.length;
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (MEDIA_REFERENCE_LINE.test(line) || FILE_BLOCK_START.test(line)) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n').trim();
}

/** The prompt as typed: what an imported Claude CLI prompt says without the lines the CLI backend added. */
export function stripCliImportedPrompt(text: string): string {
  return stripCliMediaAnnotations(stripTrailingCliImageMentions(text));
}

/** A row the Claude CLI session import wrote. */
export function isClaudeCliImport(message: ChatMessage): boolean {
  return message.__openclaw?.importedFrom === 'claude-cli';
}

function sendKeyOf(message: ChatMessage): string | undefined {
  return message.idempotencyKey ?? message.__openclaw?.idempotencyKey;
}

function timeOf(message: ChatMessage): number | null {
  for (const raw of [message.timestamp, message.createdAt, message.ts]) {
    if (raw == null) continue;
    const time = new Date(typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw).getTime();
    if (Number.isFinite(time)) return time;
  }
  return null;
}

/** A prompt's words for comparing two copies of it: runs of whitespace as one space. */
export const normalizePromptText = (text: string) => text.replace(/\s+/g, ' ').trim();
const normalize = normalizePromptText;

/**
 * An imported Claude CLI user row with no send key: the copy of a prompt the gateway also
 * records (see the top of this file). Read on its own it cannot be told from a prompt typed
 * in the CLI; the gateway's row is what shows it for a copy.
 */
export function isImportedPromptCopy(message: ChatMessage): boolean {
  return message.role === 'user' && isClaudeCliImport(message) && !sendKeyOf(message);
}

/**
 * Drop the imported copy of a prompt the gateway's own row already holds. A copy
 * is an imported Claude CLI user row with no send key; its twin is an earlier user
 * row that has one, the same words once the CLI's additions are taken off, a few
 * minutes at most before it. Each twin answers one copy. A copy with no twin in
 * the read (an older gateway, a prompt typed in the CLI itself) stays.
 *
 * The copy goes from the list, not from the screen later: it was never a prompt
 * of its own, so the turn it would have started is the gateway row's turn.
 */
export function withoutImportedPromptTwins(messages: ChatMessage[]): ChatMessage[] {
  const isCopy = isImportedPromptCopy;
  if (!messages.some(isCopy)) return messages;

  const taken = new Set<number>();
  const dropped = new Set<number>();
  messages.forEach((message, index) => {
    if (!isCopy(message)) return;
    const copyText = normalize(stripCliImportedPrompt(extractText(message)));
    if (!copyText) return;
    const copyAt = timeOf(message);
    for (let before = index - 1; before >= 0; before -= 1) {
      const twin = messages[before];
      if (twin.role !== 'user' || !sendKeyOf(twin) || taken.has(before)) continue;
      const twinAt = timeOf(twin);
      if (copyAt !== null && twinAt !== null) {
        // Rows go oldest first: a twin past the window means so is every row before it
        if (copyAt - twinAt > TWIN_WINDOW_MS) break;
        if (twinAt - copyAt > TWIN_WINDOW_MS) continue;
      }
      if (normalize(extractText(twin)) !== copyText) continue;
      taken.add(before);
      dropped.add(index);
      break;
    }
  });
  return dropped.size === 0 ? messages : messages.filter((_, index) => !dropped.has(index));
}
