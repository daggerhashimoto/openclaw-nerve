import { describe, expect, it } from 'vitest';
import type { ChatMessage, ContentBlock } from '@/types';
import type { ChatMsg } from '@/features/chat/types';
import { processChatMessages } from '@/features/chat/operations/loadHistory';
import { absorbTail, historyRows, prependPage, screenRows, startHistory } from '@/features/chat/operations/historyPaging';
import { parseQuestionRecord } from './questionModel';
import { withQuestionSummaries } from './questionSummaryRows';

const sessionKey = 'agent:main:main';
const question = { id: 'colour', header: 'Colour', question: 'Which colour?', options: [
  { label: 'Green (Recommended)' }, { label: 'Blue' },
] };
const call: ChatMessage = {
  role: 'assistant', timestamp: 1000, __openclaw: { id: 'a', runId: 'run' },
  content: [{ type: 'toolCall', id: 'call', name: 'ask_user', arguments: { questions: [question] } }],
};
const answered = (answers: Record<string, unknown>) => JSON.stringify({ status: 'answered', answers: { answers } });
const result: ChatMessage = {
  role: 'toolResult', toolName: 'ask_user', toolCallId: 'call', timestamp: 3000, __openclaw: { id: 'r', runId: 'run' },
  content: [{ type: 'text', text: 'Colour: Green (Recommended)\n\n' + answered({ colour: ['Green (Recommended)'] }) }],
};
const reply: ChatMessage = { role: 'assistant', timestamp: 4000, content: 'Done', __openclaw: { id: 'b', runId: 'run' } };
const live = {
  ...parseQuestionRecord({
    id: 'ask_123', runId: 'run', sessionKey, createdAtMs: 1100, status: 'answered',
    questions: [{ ...question, questionId: 'colour' }], answers: { answers: { colour: ['Green (Recommended)'] } },
  })!,
  resolvedAtMs: 5000,
};
const summaries = (rows: ChatMsg[]) => rows.filter((m) => m.questionSummary);
const reload = (raw: ChatMessage[]) => processChatMessages(raw, { sessionKey });
const page = (raw: ChatMessage[]) => ({
  raw, olderCursor: null, sessionId: 'room', complete: true, windowReset: false,
  run: { active: null, run: null }, heartbeatAt: null,
});

describe('question summaries from chat.history', () => {
  it('restores the recorded answer at the result, once, whichever of history and events arrives first', () => {
    expect(summaries(withQuestionSummaries(reload([call]), [live]))).toHaveLength(1);
    const history = reload([call, result, reply]);
    expect(history.map((m) => m.role)).toEqual(['tool', 'system', 'assistant']);
    expect(history[1]).toMatchObject({
      msgId: 'h-r-0', rawText: 'Answered a question\nWhich colour? Green', timestamp: new Date(3000),
      questionSummary: { status: 'answered', runId: 'run' },
    });
    expect(withQuestionSummaries(history, [])).toEqual(history);
    expect(withQuestionSummaries(history, [live])).toEqual(history);
    expect(withQuestionSummaries(history, [{ ...live, status: 'expired' }])).toEqual(history);
    expect(summaries(reload([call, result, result]))).toHaveLength(1);
  });

  it('matches one occurrence only and keeps repeated questions from distinct runs or time windows', () => {
    const rows = reload([call, result]);
    const again = { ...live, id: 'ask_2' };
    expect(summaries(withQuestionSummaries(rows, [live, again]))).toHaveLength(2);
    expect(summaries(withQuestionSummaries(rows, [{ ...again, runId: 'other' }]))).toHaveLength(2);
    expect(summaries(withQuestionSummaries(rows, [{ ...again, createdAtMs: 4500 }]))).toHaveLength(2);
    expect(summaries(withQuestionSummaries(rows, [{ ...again, sessionKey: 'agent:other:main' }]))).toHaveLength(2);
    const noRun = reload([call, result].map((m) => ({ ...m, __openclaw: undefined })));
    expect(summaries(withQuestionSummaries(noRun, [live]))).toHaveLength(1);
    expect(summaries(withQuestionSummaries(noRun, [{ ...again, createdAtMs: 4500 }]))).toHaveLength(2);
  });

  it('rehydrates when an older page supplies the call, and reconciles a refreshed or removed result by entry id', () => {
    const tail = startHistory(page([result, reply]), { sessionKey });
    expect(summaries(historyRows(tail))).toEqual([]);
    const full = prependPage(tail, page([call]), { sessionKey })!;
    const rows = historyRows(full);
    expect(rows).toEqual(reload([call, result, reply]));
    const refreshed = absorbTail(full, page([result, reply]), { sessionKey }).history;
    expect(screenRows(rows, refreshed)).toEqual(rows);
    const cut = absorbTail(full, page([{ ...result, content: '...(truncated)...' }, reply]), { sessionKey }).history;
    expect(summaries(screenRows(rows, cut))).toEqual([]);
  });

  it.each([
    ['No answer arrived; proceed with best judgment.', 'expired'],
    ['The question was cancelled; proceed with best judgment.', 'cancelled'],
  ])('recognises OpenClaw no_answer: %s', (preamble, status) => {
    const rows = reload([call, { ...result, content: preamble + '\n\n{"status":"no_answer"}' }]);
    expect(summaries(rows)[0].questionSummary?.status).toBe(status);
  });

  it('keeps a CLI result at its own entry and associates parallel calls by id, not adjacency', () => {
    const cli: ChatMessage = { ...call, content: [
      { type: 'tool_use', name: 'mcp__openclaw__ask_user', id: 'call', input: { questions: [question] } },
      { type: 'toolCall', name: 'read', id: 'other', arguments: { path: 'README.md' } },
    ] };
    const rows = reload([cli, { role: 'user', timestamp: 3000, __openclaw: { id: 'u' }, content: [
      { type: 'tool_result', tool_use_id: 'other', content: 'read me' },
      { type: 'tool_result', tool_use_id: 'call', content: answered({ colour: ['Purple'] }) },
    ] }]);
    expect(rows[0].toolGroup?.[1].result).toEqual('read me');
    expect(summaries(rows)[0]).toMatchObject({ timestamp: new Date(3000), msgId: 'h-u-0', rawText: expect.stringContaining('Purple') });
  });

  it('does not infer an outcome from missing, failed, ambiguous, unrelated or incomplete data', () => {
    const failed = { ...result, isError: true };
    for (const partial of [
      [call], [result], [result, call], [call, failed], [call, { ...result, toolName: 'read' }],
      [call, { ...result, toolCallId: 'other' }], [call, { ...result, __openclaw: { runId: 'other' } }],
      [call, { ...result, content: '{"status":"no_answer"}' }], [call, { ...result, content: '{"status":"pending"}' }],
      [call, { ...result, content: 'Colour: blue\n\n{"status":' }], [call, { ...result, content: answered({ other: ['Blue'] }) }],
      [{ ...call, content: 'ask_user' }, result],
    ]) expect(summaries(reload(partial))).toEqual([]);
  });

  it('keeps private defaults and responses out of tool rows, summary objects, copy and search, including live rows', () => {
    const privateQuestion = { id: 'pin', question: 'PIN?', isSecret: true, defaultAnswers: ['private-default'] };
    const questions = [question, privateQuestion];
    const answers = { colour: ['Blue'], pin: ['private-answer'], unknown: ['private-extra'] };
    const nested: ContentBlock[] = [
      { type: 'toolCall', name: 'ask_user', id: 'call', arguments: JSON.stringify({ questions }) },
      { type: 'toolResult', toolCallId: 'call', content: 'PIN: private-answer\n\n' + answered(answers) },
    ];
    const rows = reload([{ ...call, role: 'custom', customType: 'openclaw.nested-tool.v1', content: nested }]);
    expect(summaries(rows)[0].rawText).toBe('Answered 2 questions\nWhich colour? Blue\nPIN? Hidden');
    expect(JSON.stringify(rows)).not.toContain('private-');
    const prompt = { ...live, answers, questions: [...live.questions, { ...privateQuestion, header: '', questionId: 'pin', options: [] }] };
    expect(JSON.stringify(withQuestionSummaries([], [prompt]))).not.toContain('private-');
  });

  const withDefaults: ChatMessage = { ...call, content: [{
    type: 'toolCall', id: 'call', name: 'ask_user',
    arguments: { questions: [{ ...question, defaultAnswers: ['private-default'] }] },
  }] };

  it('keeps the question searchable without exposing defaults before any result arrives', () => {
    const rows = reload([withDefaults]);
    expect(rows[0].rawText).toContain('Which colour?');
    expect(JSON.stringify(rows)).not.toContain('private-default');
    expect(summaries(rows)).toEqual([]);
  });

  it.each(['live event', 'result'])('hides defaults and answers when only the %s supplies the privacy flag', (source) => {
    const answers = { colour: ['private-answer'] };
    const content = source === 'result'
      ? JSON.stringify({ status: 'answered', sensitive: true, answers: { answers } })
      : answered(answers);
    const rows = reload([withDefaults, { ...result, content }]);
    const privateLive = { ...live, answers, questions: live.questions.map((q) => ({ ...q, isSecret: true })) };
    const merged = withQuestionSummaries(rows, source === 'live event' ? [privateLive] : []);
    expect(summaries(merged)).toHaveLength(1);
    expect(summaries(merged)[0].rawText).toContain('Hidden');
    expect(JSON.stringify(merged)).not.toContain('private-');
  });

  it('restores only the Hermes questions actually asked, including a multi-select, a skip and the first timeout', () => {
    const questions = ['Where?', 'Why?', 'When?', 'Later?'].map((question) => ({ question }));
    const clarify: ChatMessage = { ...call, content: [{ type: 'toolCall', id: 'call', name: 'clarify', arguments: { questions } }] };
    const responses = [
      { question: 'Where?', status: 'answered', user_response: ['here', 'there'] },
      { question: 'Why?', status: 'skipped', user_response: null },
      { question: 'When?', status: 'unanswered', user_response: null },
      { question: 'Later?', status: 'unanswered', user_response: null },
    ];
    const tool = { ...result, toolName: 'clarify', content: JSON.stringify({ responses, outcome: 'timed_out' }) };
    const rows = reload([clarify, tool, reply]);
    expect(summaries(rows).map((r) => r.rawText)).toEqual([
      'Answered a question\nWhere? here, there', 'Skipped a question\nWhy?', 'A question expired\nWhen?',
    ]);
    const first = { ...live, questions: [{ questionId: 'clarify', question: 'Where?', options: [], header: '' }] };
    expect(withQuestionSummaries(rows, [first])).toEqual(rows);
    const sensitive = { ...responses[0], sensitive: true, user_response: 'private-answer' };
    const hidden = reload([clarify, { ...tool, content: JSON.stringify({ responses: [sensitive], outcome: 'submitted' }) }]);
    expect(summaries(hidden)[0].rawText).toContain('Hidden');
    expect(JSON.stringify(hidden)).not.toContain('private-answer');
  });
});
