/**
 * Transcript rows for ended ask_user prompts: what the operator answered, kept
 * where the prompt ended, derived on every render so history reloads never lose
 * or duplicate them.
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
 * Put each ended prompt's summary into the transcript after the last row at or
 * before the time it ended. Derived on every render, so a history reload never
 * loses it and it never duplicates.
 */
export function withQuestionSummaries(messages: ChatMsg[], resolved: QuestionPrompt[]): ChatMsg[] {
  if (resolved.length === 0) return messages;
  const result = [...messages];
  for (const prompt of resolved) {
    const row = questionSummaryMessage(prompt);
    const at = row.timestamp.getTime();
    let index = result.length;
    while (index > 0 && result[index - 1].timestamp.getTime() > at) index -= 1;
    result.splice(index, 0, row);
  }
  return result;
}
