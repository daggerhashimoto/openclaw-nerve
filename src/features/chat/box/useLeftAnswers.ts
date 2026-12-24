import { useLayoutEffect } from 'react';
import { leftForSession } from '@/features/questions/questionModel';
import { useQuestionsContext } from '@/features/questions/QuestionsContext';
import { composerDraftFor } from '../composerDrafts';

/**
 * A question of this chat ended while somebody was still writing the answer. The words come back into
 * the field, marked as an answer, so that they go nowhere before somebody says where.
 */
export function useLeftAnswers(room: string): void {
  const questions = useQuestionsContext();
  const state = questions?.state;
  const takeLeft = questions?.takeLeft;
  useLayoutEffect(() => {
    if (!state?.left || !takeLeft || !room) return;
    for (const { id, text } of leftForSession(state, room)) {
      const draft = composerDraftFor(room);
      const before = draft.read().text;
      draft.update({ text: [before.trim() ? before : '', text].filter(Boolean).join('\n\n'), answering: id });
      takeLeft(id);
    }
  }, [state, takeLeft, room]);
}
