import { useSyncExternalStore } from 'react';
import { openPageOf, watchPages } from '@/features/workspace/panel/panelPages';
import { useSidePanelState } from '@/features/workspace/sidePanelState';

const cronPage = () => openPageOf('crons');

/** The cron whose page stands beside the chat, or null. */
export function useOpenCronPage(): string | null {
  const { tab } = useSidePanelState();
  const page = useSyncExternalStore(watchPages, cronPage, cronPage);
  return tab === 'crons' ? page : null;
}
