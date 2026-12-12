/**
 * Transcript rows for ended questions, from live events and recorded tool results.
 */
import type { ChatMsg } from '@/features/chat/types';
import { answerLabel, outcomeWords, type QuestionPrompt } from './questionModel';

/** One question's answer in words, or null when the prompt was not answered. */
export function summaryAnswerText(prompt: QuestionPrompt, questionIndex: number): string | null {
  const question = prompt.questions[questionIndex];
  if (prompt.status !== 'answered') return null;
  if (question.isSecret) return 'Hidden';
  const values = prompt.answers?.[question.questionId] ?? [];
  if (values.length === 0) return 'No answer';
  return values.map((v) => answerLabel(question, v)).join(', ');
}

/** Plain text of a summary, for search and copy. */
export function questionSummaryText(prompt: QuestionPrompt): string {
  const lines = [outcomeWords(prompt)];
  prompt.questions.forEach((q, i) => {
    const answer = summaryAnswerText(prompt, i);
    lines.push(answer ? `${q.question} ${answer}` : q.question);
  });
  return lines.join('\n');
}

/** A transcript row for an ended prompt, placed where it ended. */
export function questionSummaryMessage(prompt: QuestionPrompt): ChatMsg {
  // Search and copy use rawText, but the row also holds the prompt itself.
  // Keep neither private defaults nor unrecognised answer fields on that row.
  const answers = Object.fromEntries(prompt.questions.flatMap((q) => {
    const values = prompt.answers?.[q.questionId];
    return !q.isSecret && prompt.status === 'answered' && Array.isArray(values) ? [[q.questionId, values]] : [];
  }));
  prompt = {
    ...prompt,
    questions: prompt.questions.map((q) => q.isSecret
      ? { questionId: q.questionId, question: q.question, header: '', isSecret: true, options: [] }
      : q),
    answers,
  };
  return {
    msgId: `question-${prompt.id}`,
    role: 'system',
    html: '',
    rawText: questionSummaryText(prompt),
    plainText: true,
    timestamp: new Date(prompt.resolvedAtMs ?? prompt.expiresAtMs),
    questionSummary: prompt,
  };
}

/**
 * Tool results don't record question.requested's id. Match one live prompt to
 * one record, never just by the wording (an agent can repeat a question).
 * Without run metadata, require the live request to overlap the recorded call.
 */
function sameRequest(history: QuestionPrompt, live: QuestionPrompt): boolean {
  if (history.sessionKey && live.sessionKey && history.sessionKey !== live.sessionKey) return false;
  if (history.id === live.id) return true;
  if (history.runId && live.runId && history.runId !== live.runId) return false;
  if (live.createdAtMs > (history.resolvedAtMs ?? history.expiresAtMs)) return false;
  if ((!history.runId || !live.runId) && history.createdAtMs > (live.resolvedAtMs ?? live.expiresAtMs)) return false;
  return history.questions.length === live.questions.length && history.questions.every((question, i) =>
    question.questionId === live.questions[i].questionId && question.question === live.questions[i].question);
}

/** Recorded summaries stay at their result, even when the live event reached us after the next reply. */
export function withQuestionSummaries(messages: ChatMsg[], resolved: QuestionPrompt[]): ChatMsg[] {
  if (resolved.length === 0) return messages;
  const result = [...messages];
  const recorded = messages.filter((m) => m.questionSummary);
  for (const prompt of resolved) {
    if (prompt.status === 'pending') continue;
    const match = recorded.findIndex((m) => sameRequest(m.questionSummary!, prompt));
    if (match >= 0) {
      const [row] = recorded.splice(match, 1);
      const history = row.questionSummary!;
      // Never let a less specific history record unhide a live secret.
      if (prompt.questions.some((q, i) => q.isSecret && !history.questions[i]?.isSecret)) {
        const questions = history.questions.map((q, i) => prompt.questions[i]?.isSecret ? { ...q, isSecret: true } : q);
        result[result.indexOf(row)] = { ...questionSummaryMessage({ ...history, questions }), msgId: row.msgId };
      }
      continue;
    }
    const row = questionSummaryMessage(prompt);
    const at = row.timestamp.getTime();
    let index = result.length;
    while (index > 0 && result[index - 1].timestamp.getTime() > at) index -= 1;
    result.splice(index, 0, row);
  }
  return result;
}
