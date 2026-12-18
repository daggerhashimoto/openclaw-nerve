/**
 * Client-side session teardown for sign-out.
 *
 * Signing out must not leave the previous operator's text on a shared or
 * installed device. The worker never caches API responses, so this is
 * defense in depth: drop every cache on the origin and the local state that
 * holds conversation text. Device preferences (theme, agent colors) stay.
 *
 * The HTTP session cookie is untouched here; `/api/auth/logout` clears it.
 */
import { clearBetterClientState } from '@/features/chat/better/store';
import { clearComposerDrafts } from '@/features/chat/composerDrafts';
import { SCRATCHPAD_STORAGE_PREFIX } from '@/features/scratchpad/drafts';

const SENSITIVE_STORAGE_PREFIXES = [
  'nerve-input-history',
  'nerve:workspace:',
  // Better receipts hold the original prompt, its rewrite and the Undo text.
  'nerve:better:',
  // Unsaved note text. Notes the server has not confirmed stay in their outbox: nothing else has them.
  SCRATCHPAD_STORAGE_PREFIX,
] as const;

/**
 * Keys under a sensitive prefix that hold device preferences, not
 * conversation text. Everything else under `nerve:workspace:` is
 * agent-scoped (`nerve:workspace:<agent>:<kind>`) and is cleared.
 */
const PRESERVED_STORAGE_KEYS: ReadonlySet<string> = new Set([
  'nerve:workspace:kanban-visible',
]);

function getLocalStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/**
 * Removes locally persisted conversation state: input history and workspace
 * drafts. Returns the keys removed, for tests and diagnostics.
 */
export function clearLocalSensitiveState(storage: Storage | null = getLocalStorage()): string[] {
  if (!storage) return [];

  const removed: string[] = [];
  try {
    for (let index = storage.length - 1; index >= 0; index -= 1) {
      const key = storage.key(index);
      if (!key) continue;
      const sensitive =
        !PRESERVED_STORAGE_KEYS.has(key) &&
        SENSITIVE_STORAGE_PREFIXES.some((prefix) => key === prefix || key.startsWith(prefix));
      if (sensitive) {
        storage.removeItem(key);
        removed.push(key);
      }
    }
  } catch {
    // Storage can throw in private mode; sign-out continues regardless.
  }
  return removed;
}

/**
 * Deletes every Cache Storage entry for this origin. The worker creates only
 * its own caches, and no origin-shared cache should survive a sign-out.
 */
export async function clearServiceWorkerCaches(): Promise<string[]> {
  if (typeof caches === 'undefined') return [];

  const names = await caches.keys();
  const removed: string[] = [];
  for (const name of names) {
    if (await caches.delete(name)) removed.push(name);
  }
  return removed;
}

/** Sign-out cleanup used by `useAuth.logout`. */
export async function clearClientSessionState(): Promise<void> {
  clearComposerDrafts();
  clearBetterClientState();
  clearLocalSensitiveState();
  // A stalled Cache Storage operation must not keep a confirmed logout locked
  // indefinitely. No conversation or API data is cached by this worker.
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      clearServiceWorkerCaches(),
      new Promise<void>(resolve => { timeout = setTimeout(resolve, 3000); }),
    ]);
  } catch {
    // A cache API failure must not block sign-out.
  } finally {
    clearTimeout(timeout);
  }
  // Unmounting an editor may have flushed a final draft during teardown.
  clearComposerDrafts();
  clearBetterClientState();
  clearLocalSensitiveState();
}
