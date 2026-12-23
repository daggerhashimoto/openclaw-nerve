import { fetchAhead } from '@/pwa/quietImport';

/** The renderer comes in a file of its own. A page that opens should find it there. */
export const loadNotesMarkdown = () => import('./NotesMarkdown').then((module) => ({ default: module.NotesMarkdown }));

/** Fetches it ahead of the first line that needs it. A failure is met again, and shown, when one does. */
export function preloadNotesMarkdown(): void {
  void fetchAhead([loadNotesMarkdown]);
}
