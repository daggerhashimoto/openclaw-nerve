import { fetchAhead } from '@/pwa/quietImport';

/** CodeMirror comes in a file of its own, so only somebody who edits waits for it. */
export const loadTextEditor = () => import('./TextEditor');

/** Fetches the editor ahead of the press on Edit. A failure is met again, and shown, when it opens. */
export function preloadEditor(): void {
  void fetchAhead([loadTextEditor]);
}
