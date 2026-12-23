import { useSyncExternalStore } from 'react';
import { textDraftOf, watchTextDrafts, type TextDraft } from './textDrafts';

/** The unsaved text of one thing of one agent, or null. For what only says that there is some. */
export function useTextDraft(kind: string, agentId: string): TextDraft | null {
  return useSyncExternalStore(watchTextDrafts, () => textDraftOf(kind, agentId));
}
