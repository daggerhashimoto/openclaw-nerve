/**
 * Transcript rows for ended questions, from live events and recorded tool results.
 */
import type { ChatMsg } from '@/features/chat/types';
import {
  answerLabel, outcomeWords, questionRedactions, redactionsForSession, resolvedForSession,
  type QuestionPrompt, type QuestionRedaction, type QuestionsState, type QuestionWindow,
} from './questionModel';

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
  if (prompt.message) lines.push(prompt.message);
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

function inRequester(history: QuestionWindow, live: QuestionWindow): boolean {
  return Boolean(history.sessionKey && history.sessionKey === live.requesterSessionKey);
}

/** Even a single run can ask the same question more than once. */
function overlaps(history: QuestionWindow, live: QuestionWindow): boolean {
  const requester = inRequester(history, live);
  if (!requester && history.sessionKey && live.sessionKey && history.sessionKey !== live.sessionKey) return false;
  // The requester is a different run; its own run id is not the worker's.
  if (!requester && history.runId && live.runId && history.runId !== live.runId) return false;
  // A browser receipt before the gateway issued the request is not a
  // possible end. Keep the request instant, not the entire timeout, for dedup.
  const end = Math.max(live.createdAtMs, live.resolvedAtMs ?? live.expiresAtMs);
  return live.createdAtMs <= (history.resolvedAtMs ?? history.expiresAtMs) && history.createdAtMs <= end;
}

function sameOutcome(a: QuestionPrompt, b: QuestionPrompt): boolean {
  return a.status === b.status && a.questions.every((q, i) => q.isSecret || b.questions[i].isSecret ||
    JSON.stringify(a.answers?.[q.questionId] ?? []) === JSON.stringify(b.answers?.[q.questionId] ?? []));
}

/** Tool results don't record question.requested's id. Match one live prompt to one record. */
function sameRequest(history: QuestionPrompt, live: QuestionPrompt): boolean {
  if (!overlaps(history, live)) return false;
  if (history.id === live.id) return true;
  return history.questions.length === live.questions.length && history.questions.every((question, i) =>
    question.questionId === live.questions[i].questionId && question.question === live.questions[i].question) &&
    // The requester can ask a question that looks the same itself. Two answers are then two rows.
    (!inRequester(history, live) || sameOutcome(history, live));
}

/** Mask matching fields even if the live summary has been evicted. Never insert rows here. */
function redactHistory(messages: ChatMsg[], redactions: QuestionRedaction[]): ChatMsg[] {
  if (!redactions.length) return messages;
  return messages.map((row) => {
    const history = row.questionSummary;
    if (!history) return row;
    const masks = redactions.filter((r) => overlaps(history, r));
    if (!masks.length) return row;
    const questions = history.questions.map((q) =>
      !q.isSecret && masks.some((r) => r.secretIds.includes(q.questionId)) ? { ...q, isSecret: true } : q);
    if (questions.every((q, i) => q === history.questions[i])) return row;
    return { ...questionSummaryMessage({ ...history, questions }), msgId: row.msgId };
  });
}

/** Search also sees rows above the visible window. Redact both without changing paging offsets. */
export function questionTranscript(
  messages: ChatMsg[],
  rowsAbove: ChatMsg[],
  state: Pick<QuestionsState, 'prompts' | 'historyRedactions'> | undefined,
  sessionKey: string,
) {
  if (!state) return { chatMessages: messages, searchRowsAbove: rowsAbove };
  const resolved = resolvedForSession(state, sessionKey);
  const redactions = redactionsForSession(state, sessionKey);
  const searchRowsAbove = redactHistory(rowsAbove, redactions);
  return {
    chatMessages: withQuestionSummaries(messages, resolved, redactions, searchRowsAbove),
    searchRowsAbove,
  };
}

/** Recorded summaries stay at their result, even when the live event reached us after the next reply. */
export function withQuestionSummaries(
  messages: ChatMsg[],
  resolved: QuestionPrompt[],
  redactions = resolved.flatMap(questionRedactions),
  rowsAbove: ChatMsg[] = [],
): ChatMsg[] {
  const safe = redactHistory(messages, redactions);
  if (resolved.length === 0) return safe;
  const result = [...safe];
  // Held rows participate in one-to-one matching without moving the paging boundary.
  const recorded = rowsAbove.filter((m) => m.questionSummary).concat(safe.filter((m) => m.questionSummary));
  for (const prompt of resolved) {
    if (prompt.status === 'pending') continue;
    const match = recorded.findIndex((m) => sameRequest(m.questionSummary!, prompt));
    if (match >= 0) {
      recorded.splice(match, 1);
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
