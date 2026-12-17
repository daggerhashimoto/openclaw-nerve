import { describe, expect, it } from 'vitest';
import type { ChatMessage, ContentBlock } from '@/types';
import type { ChatMsg } from '@/features/chat/types';
import { processChatMessages, splitToolCallMessage } from '@/features/chat/operations/loadHistory';
import { absorbTail, historyRows, prependPage, screenRows, startHistory } from '@/features/chat/operations/historyPaging';
import { holdsQuery } from '@/features/chat/useMessageSearch';
import {
  applyPendingList, applyRequested, applyResolved, EMPTY_QUESTIONS_STATE,
  parseQuestionRecord, pendingForSession, resolvedForSession, type QuestionsState,
} from './questionModel';
import { questionTranscript, withQuestionSummaries } from './questionSummaryRows';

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
    id: 'ask_123', runId: 'run', sessionKey, createdAtMs: 1100, expiresAtMs: 4000, status: 'answered',
    questions: [{ ...question, questionId: 'colour' }], answers: { answers: { colour: ['Green (Recommended)'] } },
  })!,
  resolvedAtMs: 5000,
};
const summaries = (rows: ChatMsg[]) => rows.filter((m) => m.questionSummary);
const reload = (raw: ChatMessage[]) => processChatMessages(raw, { sessionKey });
const projectSession = (state: QuestionsState, rows: ChatMsg[], above: ChatMsg[] = []) =>
  questionTranscript(rows, above, state, sessionKey);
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

  it('requires overlap at both ends even when the same run repeats a question', () => {
    const later = reload([{ ...call, timestamp: 3000 }, { ...result, timestamp: 4000 }]);
    const earlier = { ...live, resolvedAtMs: 2000, answers: { colour: ['Blue'] } };
    const rows = withQuestionSummaries(later, [earlier]);
    expect(summaries(rows).map((row) => row.rawText)).toEqual([
      'Answered a question\nWhich colour? Blue', 'Answered a question\nWhich colour? Green',
    ]);
    expect(withQuestionSummaries(later, [{ ...earlier, resolvedAtMs: 3000 }])).toEqual(later);
    expect(withQuestionSummaries(later, [{ ...live, createdAtMs: 4000 }])).toEqual(later);
    expect(summaries(withQuestionSummaries(later, [{ ...live, createdAtMs: 4001 }]))).toHaveLength(2);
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

  it('withholds ID-only CLI results until an older page identifies their calls', () => {
    const orphan: ChatMessage = {
      role: 'user', timestamp: 3000, __openclaw: { id: 'results', runId: 'run' },
      content: [
        { type: 'tool_result', tool_use_id: 'call', content: answered({ colour: ['private-answer'] }) },
        { type: 'tool_result', tool_use_id: 'other', content: 'file body' },
        { type: 'tool_result', tool_use_id: 'named', name: 'exec', content: 'named output' },
      ],
    };
    const tail = startHistory(page([orphan, reply]), { sessionKey });
    const rows = historyRows(tail);
    expect(JSON.stringify(rows)).not.toContain('private-answer');
    expect(rows.some((row) => holdsQuery(row, 'file body'))).toBe(false);
    expect(rows.some((row) => holdsQuery(row, 'named output'))).toBe(true);
    expect(summaries(rows)).toEqual([]);
    const calls: ChatMessage = { ...call, content: [
      { type: 'tool_use', id: 'call', name: 'mcp__openclaw__ask_user',
        input: { questions: [{ ...question, isSecret: true }] } },
      { type: 'tool_use', id: 'other', name: 'read', input: { path: 'README.md' } },
    ] };
    const full = prependPage(tail, page([calls]), { sessionKey })!;
    const rebuilt = historyRows(full);
    expect(rebuilt).toEqual(reload([calls, orphan, reply]));
    expect(summaries(rebuilt)[0].rawText).toContain('Hidden');
    expect(rebuilt.some((row) => holdsQuery(row, 'file body'))).toBe(true);
    expect(JSON.stringify(rebuilt)).not.toContain('private-answer');
  });

  it('does not attach unclassified results to an unrelated call or expose them as standalone raw rows', () => {
    const rows = splitToolCallMessage({ ...call, content: [
      { type: 'toolCall', id: 'other', name: 'read', arguments: { path: 'file' } },
      { type: 'toolResult', toolCallId: 'missing', content: 'private-orphan' },
      { type: 'toolResult', toolCallId: 'other', content: 'known read' },
    ] });
    expect(rows[0].toolResult).toBe('known read');
    expect(JSON.stringify(rows)).not.toContain('private-orphan');
    for (const toolName of [undefined, 'tool', 'unknown']) {
      expect(splitToolCallMessage({ ...result, toolName, content: 'private-orphan' })).toEqual([]);
    }
    expect(splitToolCallMessage({ ...result, toolName: 'read', content: 'known read' })[0].rawText).toBe('known read');
  });

  it('retains exact-ID generic tool output in groups without exposing missing or explicit question results', () => {
    const rows = reload([{ ...call, content: [
      { type: 'toolCall', id: 'a', name: 'tool' },
      { type: 'toolCall', id: 'b', name: 'tool' },
      { type: 'toolResult', toolCallId: 'missing', content: 'private-orphan' },
      { type: 'toolResult', toolCallId: 'b', toolName: 'clarify', content: 'private-result' },
      { type: 'toolResult', toolCallId: 'a', content: 'generic output' },
    ] }]);
    expect(rows[0].toolGroup?.map((entry) => entry.result)).toEqual(['generic output', undefined]);
    expect(JSON.stringify(rows)).not.toContain('private-');
  });

  it('rejects a wrong tool without consuming the question and suppresses accepted-result replays', () => {
    const valid = { type: 'toolResult', toolName: 'ask_user', toolCallId: 'call', content: answered({ colour: ['Blue'] }) } as const;
    const rows = reload([{ ...call, content: [
      { type: 'toolCall', name: 'ask_user', id: 'call', arguments: { questions: [question] } },
      { ...valid, toolName: 'read', isError: true, content: 'private-mismatch' },
      valid,
      { ...valid, content: answered({ colour: ['private-replay'] }) },
    ] }]);
    expect(summaries(rows).map((row) => row.rawText)).toEqual(['Answered a question\nWhich colour? Blue']);
    expect(rows[0].toolError).toBeUndefined();
    expect(JSON.stringify(rows)).not.toContain('private-');
  });

  it('keeps a failed nested question marked without exposing its result', () => {
    const nested: ContentBlock[] = [
      { type: 'toolCall', name: 'ask_user', id: 'call', arguments: { questions: [question] } },
      { type: 'toolResult', toolCallId: 'call', isError: true, content: 'private-error' },
    ];
    const rows = reload([{ ...call, role: 'custom', customType: 'openclaw.nested-tool.v1', content: nested }]);
    expect(rows).toHaveLength(1);
    expect(rows[0].toolError).toBe(true);
    expect(rows[0].toolResult).toBeUndefined();
    expect(JSON.stringify(rows)).not.toContain('private-error');
  });

  it('marks only the failed question across entries, including grouped CLI tools', () => {
    const rows = reload([call, { ...result, isError: true, content: 'private-error' }]);
    expect(rows[0].toolError).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('private-error');
    const grouped = reload([{ ...call, content: [
      { type: 'tool_use', name: 'clarify', id: 'call', input: { questions: [question] } },
      { type: 'tool_use', name: 'read', id: 'other', input: { path: 'README.md' } },
    ] }, { role: 'user', timestamp: 3000, content: [
      { type: 'tool_result', tool_use_id: 'call', is_error: true, content: 'private-error' },
    ] }]);
    expect(grouped[0].toolGroup?.map((entry) => entry.error)).toEqual([true, undefined]);
    expect(JSON.stringify(grouped)).not.toContain('private-error');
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

  it('keeps live-only secrets hidden on cached and rebuilt rows after 50 newer resolutions', () => {
    const answers = { colour: ['private-answer'] };
    const raw = [withDefaults, { ...result, content: answered(answers) }];
    const cached = reload(raw);
    let state = applyRequested(EMPTY_QUESTIONS_STATE, {
      ...live, status: 'pending', questions: live.questions.map((q) => ({ ...q, isSecret: true })),
    });
    state = applyResolved(state, { id: live.id, status: 'answered', answers }, 3000);
    const project = (rows: ChatMsg[], above: ChatMsg[] = []) =>
      projectSession(state, rows, above);
    expect(summaries(project(cached).chatMessages)[0].rawText).toContain('Hidden');
    expect(JSON.stringify(project([], cached).searchRowsAbove)).not.toContain('private-');
    for (let i = 0; i < 50; i++) {
      const id = 'new-' + i;
      state = applyRequested(state, { ...live, id, status: 'pending', sessionKey: 'agent:other:main' });
      state = applyResolved(state, { id, status: 'expired' }, 4000 + i);
    }
    expect(state.prompts[live.id]).toBeUndefined();
    expect(resolvedForSession(state, sessionKey)).toEqual([]);
    expect(JSON.stringify(state)).not.toContain('private-');
    const offscreen = project([], reload(raw));
    expect(offscreen.chatMessages).toEqual([]);
    expect(offscreen.searchRowsAbove).toHaveLength(cached.length);
    for (const rows of [project(cached).chatMessages, project(reload(raw)).chatMessages, offscreen.searchRowsAbove]) {
      expect(summaries(rows)).toHaveLength(1);
      expect(summaries(rows)[0]).toMatchObject({ msgId: 'h-r-0', rawText: 'Answered a question\nWhich colour? Hidden' });
      expect(rows.some((row) => holdsQuery(row, 'private-answer'))).toBe(false);
      expect(JSON.stringify(rows)).not.toContain('private-');
    }
    const later = reload([{ ...call, timestamp: 5000 }, { ...result, timestamp: 6000 }]);
    expect(project(later).chatMessages).toEqual(later);
    const other = processChatMessages([call, result], { sessionKey: 'agent:other:main' });
    expect(project(other).chatMessages).toEqual(other);
  });

  const secretPrompt = {
    ...live, status: 'pending' as const, resolvedAtMs: undefined, answers: undefined, expiresAtMs: 4000,
    questions: live.questions.map((q) => ({ ...q, isSecret: true, defaultAnswers: ['private-default'] })),
  };
  const secretResult = { ...result, content: answered({ colour: ['private-answer'] }) };
  function expectPrivateHistory(state: QuestionsState) {
    const tail = startHistory(page([secretResult]), { sessionKey });
    const full = prependPage(tail, page([withDefaults]), { sessionKey })!;
    const rows = historyRows(full);
    expect(projectSession(state, []).chatMessages).toEqual([]);
    const visible = projectSession(state, rows).chatMessages;
    const offscreen = projectSession(state, [], rows).searchRowsAbove;
    for (const projected of [visible, offscreen]) {
      expect(projected).toHaveLength(rows.length);
      expect(summaries(projected)[0].rawText).toBe('Answered a question\nWhich colour? Hidden');
      expect(projected.some((row) => holdsQuery(row, 'private-answer'))).toBe(false);
      expect(JSON.stringify(projected)).not.toContain('private-');
    }
    const later = reload([{ ...call, timestamp: 6000 }, { ...result, timestamp: 7000 }]);
    expect(projectSession(state, later).chatMessages).toEqual(later);
  }

  it.each([0, 50])('applies sessionless privacy without inserting a live summary after %i newer resolutions', (count) => {
    let state = applyRequested(EMPTY_QUESTIONS_STATE, { ...secretPrompt, sessionKey: undefined });
    state = applyResolved(state, { id: live.id, status: 'answered', answers: { colour: ['private-answer'] } }, 3000);
    for (let i = 0; i < count; i++) {
      const id = 'new-' + i;
      state = applyRequested(state, { ...live, id, status: 'pending', sessionKey: 'agent:other:main' });
      state = applyResolved(state, { id, status: 'expired' }, 4000 + i);
    }
    expect(Boolean(state.prompts[live.id])).toBe(count === 0);
    expect(resolvedForSession(state, sessionKey)).toEqual([]);
    expectPrivateHistory(state);
  });

  it('redacts a delegated private answer in requester history even when the worker run differs', () => {
    const state = applyRequested(EMPTY_QUESTIONS_STATE, {
      ...secretPrompt, sessionKey: 'agent:worker:main', requesterSessionKey: sessionKey, runId: 'worker-run',
    });
    expectPrivateHistory(state);
    expectPrivateHistory(applyPendingList(state, []));
  });

  it('keeps a delegated answer beside a look-alike question of the requester, and one row for the same answer', () => {
    const rows = reload([call, { ...result, content: answered({ colour: ['Blue'] }) }]);
    const delegated = { ...live, id: 'delegated', sessionKey: 'agent:worker:main', requesterSessionKey: sessionKey, runId: 'worker-run' };
    expect(summaries(withQuestionSummaries(rows, [{ ...delegated, answers: { colour: ['Red'] } }]))).toHaveLength(2);
    expect(summaries(withQuestionSummaries(rows, [{ ...delegated, answers: { colour: ['Blue'] } }]))).toHaveLength(1);
  });

  it('applies pending privacy only to the relevant room and run, without inserting a summary', () => {
    const waiting = applyRequested(EMPTY_QUESTIONS_STATE, secretPrompt);
    expectPrivateHistory(waiting);
    const rows = reload([call, result]);
    const foreign = applyRequested(EMPTY_QUESTIONS_STATE, { ...secretPrompt, sessionKey: 'agent:other:main' });
    expect(projectSession(foreign, rows).chatMessages).toEqual(rows);
    expect(projectSession(applyPendingList(foreign, []), rows).chatMessages).toEqual(rows);
    const otherRun = applyRequested(EMPTY_QUESTIONS_STATE, { ...secretPrompt, sessionKey: undefined, runId: 'other' });
    expect(projectSession(otherRun, rows).chatMessages).toEqual(rows);
  });

  it('keeps a recorded answer private when the browser clock is behind the gateway', () => {
    const waiting = applyRequested(EMPTY_QUESTIONS_STATE, parseQuestionRecord({
      ...secretPrompt, createdAtMs: 10100, expiresAtMs: 15000,
    })!);
    const rows = reload([{ ...call, timestamp: 10000 }, { ...secretResult, timestamp: 11000 }]);
    const ended = applyResolved(waiting, { id: live.id, status: 'answered' }, 9100);
    for (const state of [waiting, ended]) {
      const visible = projectSession(state, rows).chatMessages;
      const above = projectSession(state, [], rows).searchRowsAbove;
      expect(JSON.stringify([visible, above])).not.toContain('private-answer');
      expect(summaries(visible)).toHaveLength(1);
      expect(summaries(visible)[0].rawText).toContain('Hidden');
    }
  });

  it.each([0, 50])('keeps a missing gateway expiry open after %i newer resolutions', (count) => {
    const prompt = parseQuestionRecord({ ...secretPrompt, expiresAtMs: undefined })!;
    const later = prompt.expiresAtMs + 1000;
    const raw = [{ ...call, timestamp: later }, { ...secretResult, timestamp: later + 100 }];
    const rows = reload(raw);
    let state = applyRequested(EMPTY_QUESTIONS_STATE, prompt);
    state = applyResolved(state, { id: prompt.id, status: 'answered' }, 3000);
    for (let i = 0; i < count; i++) {
      const id = 'new-' + i;
      state = applyRequested(state, { ...live, id, status: 'pending', sessionKey: 'agent:other:main' });
      state = applyResolved(state, { id, status: 'expired' }, 4000 + i);
    }
    expect(Boolean(state.prompts[prompt.id])).toBe(count === 0);
    const visible = projectSession(state, rows).chatMessages;
    const above = projectSession(state, [], reload(raw)).searchRowsAbove;
    // Privacy is open-ended, but the earlier resolution still belongs to a separate request.
    expect(summaries(visible)).toHaveLength(count ? 1 : 2);
    for (const projected of [visible, above]) {
      const recorded = projected.find((row) => row.msgId === 'h-r-0')!;
      expect(recorded.rawText).toBe('Answered a question\nWhich colour? Hidden');
      expect(recorded.questionSummary?.answers).toEqual({});
      expect(projected.some((row) => holdsQuery(row, 'private-answer'))).toBe(false);
      expect(JSON.stringify(projected)).not.toContain('private-');
    }
    const otherRun = reload(raw.map((m) => ({ ...m, __openclaw: { ...m.__openclaw, runId: 'other' } })));
    const earlier = reload([{ ...call, timestamp: 100 }, { ...result, timestamp: 200 }]);
    for (const unaffected of [earlier, otherRun]) {
      expect(projectSession(state, [], unaffected).searchRowsAbove).toEqual(unaffected);
    }
    const otherRoom = processChatMessages(raw, { sessionKey: 'agent:other:room' });
    expect(questionTranscript(otherRoom, [], state, 'agent:other:room').chatMessages).toEqual(otherRoom);
  });

  it('does not narrow privacy with a local fallback clock or consume a separate earlier request', () => {
    const rows = reload([call, secretResult]);
    const prompt = parseQuestionRecord({ ...secretPrompt, createdAtMs: undefined, expiresAtMs: undefined })!;
    const waiting = applyRequested(EMPTY_QUESTIONS_STATE, prompt);
    expect(JSON.stringify(projectSession(waiting, rows))).not.toContain('private-answer');
    const earlier = { ...secretPrompt, localExpiry: undefined, createdAtMs: 100, resolvedAtMs: 900, status: 'answered' as const };
    const merged = withQuestionSummaries(rows, [earlier]);
    expect(summaries(merged)).toHaveLength(2);
    expect(JSON.stringify(merged)).not.toContain('private-answer');
  });

  it('counts a live answer only once when its recorded result is above the window', () => {
    const rows = reload([call, result, reply]);
    const above = rows.slice(0, 2);
    const visible = rows.slice(2);
    const state = { ...EMPTY_QUESTIONS_STATE, prompts: { [live.id]: live } };
    const projected = projectSession(state, visible, above);
    expect(projected.chatMessages).toEqual(visible);
    expect(projected.searchRowsAbove).toEqual(above);
    const all = [...projected.searchRowsAbove, ...projected.chatMessages];
    expect(all.filter((m) => holdsQuery(m, 'Green'))).toHaveLength(1);
    expect(projectSession(state, rows).chatMessages).toEqual(all);
    const second = { ...live, id: 'second' };
    const repeated = projectSession({ ...state, prompts: { ...state.prompts, second } }, visible, above);
    expect(summaries(repeated.chatMessages)).toHaveLength(1);
    expect(repeated.searchRowsAbove).toEqual(above);
  });

  it('retains privacy when pending recovery drops a prompt without inventing an outcome', () => {
    const waiting = applyRequested(EMPTY_QUESTIONS_STATE, secretPrompt);
    const state = applyPendingList(waiting, []);
    expect(pendingForSession(state, sessionKey)).toEqual([]);
    expect(resolvedForSession(state, sessionKey)).toEqual([]);
    expect(JSON.stringify(state)).not.toContain('private-');
    expectPrivateHistory(state);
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
