import type { ViewMode } from '@/features/command-palette/commands';

/**
 * The view a page load opens on. Attention when nothing is saved, and once for an existing
 * install on the first load after the upgrade (`introFresh`); after that the saved mode, with a
 * saved Tasks or Models view falling back to Chat while that view is hidden.
 */
export function getInitialViewMode(
  canShowKanban: boolean,
  storage: { saved: string | null; introFresh: boolean },
  canShowModels = true,
): ViewMode {
  const { saved, introFresh } = storage;
  if (saved === null || introFresh) return 'attention';
  if (saved === 'kanban') return canShowKanban ? 'kanban' : 'chat';
  if (saved === 'models') return canShowModels ? 'models' : 'chat';
  if (saved === 'chat' || saved === 'attention') return saved;
  return 'attention';
}
