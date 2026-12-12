/**
 * Hermes clarify prompts as OpenClaw questions and back (src/methods/clarifyPrompts.ts), on the
 * prompts captured from Hermes v1.0.0 at commit 2e0157dd on 2026-12-09 (test/fixtures/questions-*),
 * read by Nerve's own question model.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseQuestionRecord } from '@/features/questions/questionModel';
import type { HermesToolset } from '../../src/hermes/skills.js';
import {
  clarifyAvailability,
  fromHermesTime,
  hermesAnswer,
  mapClarifyPrompt,
  MAX_ANSWER_CHARS,
  QUESTION_ID,
  questionIdFor,
  openClarifyCallFor,
  questionIndexInCall,
  readAnswerValues,
  readClarifyPrompt,
  readClarifyResult,
  splitRecommended,
  stripSkipHint,
  UNLIMITED_HORIZON_MS,
  waitMs,
  type ClarifyPrompt,
} from '../../src/methods/clarifyPrompts.js';
import { capturedClarify, capturedEvents, multiSelectClarify } from '../fake-hermes/clarify.js';
import { expectValidPayload } from '../helpers/schema.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');
const fixture = (name: string) => JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8')) as {
  request: { body: unknown };
  response: { status: number; body: Record<string, unknown> };
};
const same = (text: string) => text;

function promptOf(name: 'choice' | 'free' | 'skip' | 'unanswered'): ClarifyPrompt {
  const event = capturedEvents(name).find((e) => e.event === 'clarify.request');
  const prompt = readClarifyPrompt(event);
  if (!prompt) throw new Error('unreadable capture');
  return prompt;
}

describe('reading a clarify prompt', () => {
  it('reads the captured clarify.request events', () => {
    expect(promptOf('choice')).toEqual({
      promptId: 'e8ac67be2b',
      generation: 1,
      question: 'Which colour do you prefer?\nReply "skip" to skip this question.',
      choices: ['red (Recommended)', 'green', 'blue'],
      multiSelect: false,
      timeoutS: null,
    });
    expect(promptOf('free')).toMatchObject({ question: 'What is your favourite animal?\nReply "skip" to skip this question.', choices: [], multiSelect: false });
  });

  it('reads a pending_controls entry of GET /v1/runs/{id} the same way', () => {
    const waiting = fixture('questions-clarify-choice-run-waiting.json').response.body as { pending_controls: unknown[] };
    expect(readClarifyPrompt(waiting.pending_controls[0])).toEqual(promptOf('choice'));
    const free = fixture('questions-clarify-free-run-waiting.json').response.body as { pending_controls: unknown[] };
    expect(readClarifyPrompt(free.pending_controls[0])).toMatchObject({ promptId: '75f8396cf1', choices: [] });
  });

  it('refuses what is not a clarify prompt', () => {
    const base = { kind: 'clarify', prompt_id: 'abc', execution_generation: 1, question: 'Q?', choices: [], multi_select: false };
    expect(readClarifyPrompt(base)).not.toBeNull();
    expect(readClarifyPrompt({ ...base, kind: 'approval' })).toBeNull();
    expect(readClarifyPrompt({ ...base, prompt_id: '' })).toBeNull();
    expect(readClarifyPrompt({ ...base, prompt_id: 'x'.repeat(300) })).toBeNull();
    expect(readClarifyPrompt({ ...base, execution_generation: '1' })).toBeNull();
    expect(readClarifyPrompt({ ...base, execution_generation: 1.5 })).toBeNull();
    expect(readClarifyPrompt({ ...base, question: '  ' })).toBeNull();
    expect(readClarifyPrompt(null)).toBeNull();
    expect(readClarifyPrompt([base])).toBeNull();
  });

  it('keeps only string choices, at most 16, and multi-select only with choices', () => {
    const prompt = readClarifyPrompt({ prompt_id: 'p', execution_generation: 2, question: 'Q?', choices: ['a', 3, '', ' ', ...Array.from({ length: 20 }, (_, i) => `c${i}`)], multi_select: true });
    expect(prompt?.choices[0]).toBe('a');
    expect(prompt?.choices).toHaveLength(16);
    expect(prompt?.multiSelect).toBe(true);
    expect(readClarifyPrompt({ prompt_id: 'p', execution_generation: 2, question: 'Q?', choices: [], multi_select: true })?.multiSelect).toBe(false);
  });

  it('takes timeout_s only when Hermes sends a positive number', () => {
    const base = { prompt_id: 'p', execution_generation: 1, question: 'Q?' };
    expect(readClarifyPrompt({ ...base, timeout_s: 30 })?.timeoutS).toBe(30);
    expect(readClarifyPrompt({ ...base, timeout_s: 0 })?.timeoutS).toBeNull();
    expect(readClarifyPrompt({ ...base, timeout_s: '30' })?.timeoutS).toBeNull();
  });
});

describe('undoing the decoration', () => {
  it('drops the "reply skip" line in every language Hermes ships, and only that line', () => {
    expect(stripSkipHint('Which colour do you prefer?\nReply "skip" to skip this question.')).toBe('Which colour do you prefer?');
    expect(stripSkipHint('Welche Farbe?\nAntworte mit „skip“, um diese Frage zu überspringen.')).toBe('Welche Farbe?');
    expect(stripSkipHint('どの色？\nこの質問をスキップするには「skip」と返信してください。')).toBe('どの色？');
    expect(stripSkipHint('Quelle couleur ?\nRépondez « skip » pour passer cette question.')).toBe('Quelle couleur ?');
    expect(stripSkipHint('Line one\nline two\nReply "skip" to skip this question.  ')).toBe('Line one\nline two');
    expect(stripSkipHint('Should I reply "skip"?')).toBe('Should I reply "skip"?');
    expect(stripSkipHint('Reply "skip" to skip this question.\nWhich one?')).toBe('Reply "skip" to skip this question.\nWhich one?');
    expect(stripSkipHint('\nReply "skip" to skip this question.')).toBe('\nReply "skip" to skip this question.');
  });

  it('splits Hermes\' recommendation label off a choice as Hermes does', () => {
    expect(splitRecommended('red (Recommended)')).toEqual({ text: 'red', recommended: true });
    expect(splitRecommended(' Red (recommended) ')).toEqual({ text: 'Red', recommended: true });
    expect(splitRecommended('green')).toEqual({ text: 'green', recommended: false });
    expect(splitRecommended('(Recommended)')).toEqual({ text: '(Recommended)', recommended: false });
  });

  it('shows a captured choice prompt as asked, the first choice marked recommended the way Nerve reads it', () => {
    const mapped = mapClarifyPrompt(promptOf('choice'), same);
    expect(mapped.question).toEqual({
      questionId: QUESTION_ID,
      header: '',
      question: 'Which colour do you prefer?',
      options: [{ label: 'red (Recommended)', value: 'clarify-choice:1' }, { label: 'green', value: 'clarify-choice:2' }, { label: 'blue', value: 'clarify-choice:3' }],
    });
    expect(mapped.choices).toEqual(['red', 'green', 'blue']);
    expectValidPayload('questions', 'QuestionRequestQuestion', mapped.question);
    const record = { id: 'hq_1', questions: [mapped.question], agentId: 'hermes', sessionKey: 'agent:hermes:main', runId: 'r', createdAtMs: 1, expiresAtMs: 2, status: 'pending' };
    expectValidPayload('questions', 'QuestionRecord', record);
    // Nerve shows "red" with its recommended badge, and answers with each option's value
    expect(parseQuestionRecord(record)?.questions[0].options).toEqual([
      { label: 'red', value: 'clarify-choice:1', recommended: true },
      { label: 'green', value: 'clarify-choice:2' },
      { label: 'blue', value: 'clarify-choice:3' },
    ]);
  });

  it('shows a free-form prompt with no options, and a multi-select prompt as multi-select', () => {
    expect(mapClarifyPrompt(promptOf('free'), same).question).toEqual({ questionId: QUESTION_ID, header: '', question: 'What is your favourite animal?', options: [] });
    const multi = mapClarifyPrompt(readClarifyPrompt({ prompt_id: 'p', execution_generation: 1, ...multiSelectClarify() })!, same);
    expect(multi.question.multiSelect).toBe(true);
    expect(multi.question.options[0]).toEqual({ label: 'staging (Recommended)', value: 'clarify-choice:1' });
    expectValidPayload('questions', 'QuestionRequestQuestion', multi.question);
  });

  it('scrubs text going to a client, and keeps the choice Hermes takes back', () => {
    const prompt = readClarifyPrompt({ prompt_id: 'p', execution_generation: 1, question: 'Use SECRET?', choices: ['SECRET (Recommended)', 'no'] })!;
    const mapped = mapClarifyPrompt(prompt, (t) => t.replaceAll('SECRET', '***'));
    expect(mapped.question.question).toBe('Use ***?');
    expect(mapped.question.options[0]).toEqual({ label: '*** (Recommended)', value: 'clarify-choice:1' });
    expect(hermesAnswer(mapped, ['clarify-choice:1'])).toMatchObject({ answer: 'SECRET' });
  });

  it('sends typed text as typed even when it reads like an option, and an option as its own choice', () => {
    const scrub = (t: string) => t.replaceAll('SECRET', '[redacted]');
    const mapped = mapClarifyPrompt(readClarifyPrompt({ prompt_id: 'p', execution_generation: 1, question: 'Which token?', choices: ['token SECRET', 'plain'] })!, scrub);
    const [shown] = parseQuestionRecord({ id: 'hq_1', questions: [mapped.question], createdAtMs: 1, expiresAtMs: 2, status: 'pending' })!.questions;
    expect(shown.options.map((o) => o.label)).toEqual(['token [redacted]', 'plain']);
    // Nerve sends a picked option's identity, and "Other" text as typed (questionModel.ts answersForQuestion)
    expect(hermesAnswer(mapped, [shown.options[0].value ?? shown.options[0].label])).toMatchObject({ answer: 'token SECRET' });
    expect(hermesAnswer(mapped, ['token [redacted]'])).toMatchObject({ answer: 'token [redacted]' });
    expect(hermesAnswer(mapped, [shown.options[1].value ?? shown.options[1].label])).toMatchObject({ answer: 'plain' });
  });

  it('keeps two choices that read alike once scrubbed apart, each answering with its own choice', () => {
    const scrub = (t: string) => t.replaceAll('SECRET', '***');
    const plain = mapClarifyPrompt(readClarifyPrompt({ prompt_id: 'p', execution_generation: 1, question: 'Which token?', choices: ['token SECRET', 'token ***'] })!, scrub);
    expect(plain.question.options).toEqual([{ label: 'token ***', value: 'clarify-choice:1' }, { label: 'token *** (2)', value: 'clarify-choice:2' }]);
    expect(hermesAnswer(plain, ['clarify-choice:1'])).toMatchObject({ answer: 'token SECRET' });
    expect(hermesAnswer(plain, ['clarify-choice:2'])).toMatchObject({ answer: 'token ***' });

    const recommended = mapClarifyPrompt(readClarifyPrompt({ prompt_id: 'p', execution_generation: 1, question: 'Which?', choices: ['use SECRET (Recommended)', 'use ***', 'use *** (2)'] })!, scrub);
    expect(recommended.question.options).toEqual([
      { label: 'use *** (Recommended)', value: 'clarify-choice:1' },
      { label: 'use *** (2)', value: 'clarify-choice:2' },
      { label: 'use *** (2) (2)', value: 'clarify-choice:3' },
    ]);
    expect(hermesAnswer(recommended, ['clarify-choice:1'])).toMatchObject({ answer: 'use SECRET' });
    expect(hermesAnswer(recommended, ['clarify-choice:2'])).toMatchObject({ answer: 'use ***' });
    expect(hermesAnswer(recommended, ['clarify-choice:3'])).toMatchObject({ answer: 'use *** (2)' });
    expectValidPayload('questions', 'QuestionRequestQuestion', recommended.question);
    // Nerve shows them apart and answers each with its own value
    const shown = parseQuestionRecord({ id: 'hq_1', questions: [recommended.question], createdAtMs: 1, expiresAtMs: 2, status: 'pending' })!.questions[0].options;
    expect(new Set(shown.map((o) => o.value ?? o.label)).size).toBe(3);
  });

  it('cuts an oversized question or choice, and keeps its short value', () => {
    const long = 'x'.repeat(5_000);
    const mapped = mapClarifyPrompt(readClarifyPrompt({ prompt_id: 'p', execution_generation: 1, question: 'q'.repeat(30_000), choices: [`${long} (Recommended)`, 'b'] })!, same);
    expect(mapped.question.question.length).toBe(20_000);
    expect(mapped.question.options[0]).toEqual({ label: `${long} (Recommended)`, value: 'clarify-choice:1' });
    expectValidPayload('questions', 'QuestionRequestQuestion', mapped.question);
    expect(hermesAnswer(mapped, ['clarify-choice:1'])).toMatchObject({ answer: long });
  });
});

describe('answers', () => {
  const choice = mapClarifyPrompt(promptOf('choice'), same);
  const free = mapClarifyPrompt(promptOf('free'), same);
  const multi = mapClarifyPrompt(readClarifyPrompt({ prompt_id: 'p', execution_generation: 1, ...multiSelectClarify() })!, same);

  it('sends a picked choice as the bare choice', () => {
    expect(hermesAnswer(choice, ['clarify-choice:2'])).toMatchObject({ answer: 'green' });
    expect(hermesAnswer(choice, ['clarify-choice:1'])).toMatchObject({ answer: 'red' });
    // Text is sent as typed, a label included
    expect(hermesAnswer(choice, ['red (Recommended)'])).toMatchObject({ answer: 'red (Recommended)' });
  });

  it('sends typed text as it is, on a free-form question or as "Other" on a choice question', () => {
    // As captured: questions-clarify-free-respond... answer 'a capybara'
    expect(hermesAnswer(free, ['a capybara'])).toMatchObject({ answer: 'a capybara' });
    expect(hermesAnswer(choice, ['purple'])).toMatchObject({ answer: 'purple' });
  });

  it('sends several choices of a multi-select question as a JSON array, typed text included', () => {
    expect(hermesAnswer(multi, ['clarify-choice:1', 'clarify-choice:3'])).toMatchObject({ answer: '["staging","preview"]' });
    expect(hermesAnswer(multi, ['clarify-choice:2'])).toMatchObject({ answer: '["production"]' });
    expect(hermesAnswer(multi, ['clarify-choice:1', 'my laptop, too'])).toMatchObject({ answer: '["staging","my laptop, too"]' });
    expect(hermesAnswer(multi, ['clarify-choice:1', 'clarify-choice:1'])).toMatchObject({ answer: '["staging"]' });
    // The values the answer is made of, as the outcome reports them: empty and repeated ones left out
    expect(hermesAnswer(multi, ['', 'clarify-choice:1', 'clarify-choice:1', 'my laptop'])).toEqual({ answer: '["staging","my laptop"]', values: ['clarify-choice:1', 'my laptop'] });
    expect(hermesAnswer(choice, ['  ', 'clarify-choice:2'])).toEqual({ answer: 'green', values: ['clarify-choice:2'] });
  });

  it('refuses an empty answer, several answers to a single-choice question, and an oversized one', () => {
    expect(hermesAnswer(choice, [])).toEqual({ error: expect.stringContaining('empty') });
    expect(hermesAnswer(choice, ['  '])).toEqual({ error: expect.stringContaining('empty') });
    expect(hermesAnswer(choice, ['clarify-choice:1', 'clarify-choice:2'])).toEqual({ error: 'this question takes one answer' });
    expect(hermesAnswer(free, ['x'.repeat(MAX_ANSWER_CHARS + 1)])).toEqual({ error: expect.stringContaining('longer') });
    expect(hermesAnswer(free, ['x'.repeat(MAX_ANSWER_CHARS)])).toMatchObject({ answer: 'x'.repeat(MAX_ANSWER_CHARS) });
  });

  it('reads the answer map of question.resolve', () => {
    expect(readAnswerValues({ answers: { clarify: ['red'] } })).toEqual({ values: ['red'] });
    expect(readAnswerValues({ answers: { clarify: [] } })).toEqual({ values: [] });
    expect(readAnswerValues(undefined)).toEqual({ error: 'answers.answers is required' });
    expect(readAnswerValues({ clarify: ['red'] })).toEqual({ error: 'answers.answers is required' });
    expect(readAnswerValues({ answers: { clarify: 'red' } })).toMatchObject({ error: expect.stringContaining('list of strings') });
    expect(readAnswerValues({ answers: { clarify: ['red', 3] } })).toMatchObject({ error: expect.stringContaining('list of strings') });
    expect(readAnswerValues({ answers: { clarify: ['a'], other: ['b'] } })).toMatchObject({ error: expect.stringContaining('other') });
    expect(readAnswerValues({ answers: { clarify: Array.from({ length: 65 }, () => 'a') } })).toMatchObject({ error: expect.stringContaining('more than 64') });
  });

  it('answers in the body Hermes takes, as captured', () => {
    // The captured answer bodies hold exactly these strings (questions-clarify-choice-respond.json, questions-clarify-skip-respond.json)
    expect(fixture('questions-clarify-choice-respond.json').request.body).toEqual({ request_id: 'e8ac67be2b', execution_generation: 1, answer: 'green' });
    expect(fixture('questions-clarify-skip-respond.json').request.body).toMatchObject({ answer: '' });
    expect(fixture('questions-clarify-choice-respond.json').response).toMatchObject({ status: 200, body: { status: 'resolved', prompt_id: 'e8ac67be2b' } });
  });
});

describe('the clarify tool\'s result', () => {
  const same = (t: string) => t;
  const choice = mapClarifyPrompt(readClarifyPrompt({ prompt_id: 'p', execution_generation: 1, ...capturedClarify('choice') })!, same);
  // As tools/clarify_tool.py:95-112 writes it: the choices offered without the label, the pick as offered
  const result = (responses: unknown[], outcome = 'submitted') => JSON.stringify({ responses, outcome });
  const response = (fields: Record<string, unknown>) => ({ question: 'Which colour do you prefer?', choices_offered: ['red', 'green', 'blue'], ...fields });

  it('names a picked choice by its option, typed text as typed', () => {
    expect(readClarifyResult(result([response({ status: 'answered', user_response: 'green' })]), choice, 0, 'Which colour do you prefer?', same)).toEqual({ status: 'answered', values: ['clarify-choice:2'] });
    // The recommended choice: its option's value
    expect(readClarifyResult(result([response({ status: 'answered', user_response: 'red' })]), choice, 0, 'q', same)).toEqual({ status: 'answered', values: [choice.question.options[0].value ?? choice.question.options[0].label] });
    expect(readClarifyResult(result([response({ status: 'answered', user_response: 'teal SECRET' })]), choice, 0, 'q', (t) => t.replaceAll('SECRET', '***'))).toEqual({ status: 'answered', values: ['teal ***'] });
  });

  it('reads a skip, a timeout, and a multi-select answer', () => {
    expect(readClarifyResult(result([response({ status: 'skipped', user_response: null })]), choice, 0, 'q', same)).toEqual({ status: 'skipped' });
    expect(readClarifyResult(result([response({ status: 'unanswered', user_response: null })], 'timed_out'), choice, 0, 'q', same)).toEqual({ status: 'unanswered' });
    const multi = mapClarifyPrompt(readClarifyPrompt({ prompt_id: 'p', execution_generation: 1, ...multiSelectClarify() })!, same);
    const picked = { question: 'Which environments should get the fix?', choices_offered: ['staging', 'production', 'preview'], status: 'answered', user_response: ['staging', 'preview'] };
    expect(readClarifyResult(result([picked]), multi, 0, 'q', same)).toEqual({ status: 'answered', values: ['clarify-choice:1', 'clarify-choice:3'] });
  });

  it('finds the question by its place in the call, or by its text when the place is not known', () => {
    const two = result([{ question: 'First?', choices_offered: null, status: 'answered', user_response: 'one' }, response({ status: 'answered', user_response: 'blue' })]);
    expect(readClarifyResult(two, choice, 1, 'ignored', same)).toEqual({ status: 'answered', values: ['clarify-choice:3'] });
    expect(readClarifyResult(two, choice, null, 'Which colour do you prefer?\nReply "skip" to skip this question.', same)).toEqual({ status: 'answered', values: ['clarify-choice:3'] });
    expect(readClarifyResult(two, choice, null, 'Something else?', same)).toBeNull();
    expect(readClarifyResult(two, choice, 5, 'q', same)).toBeNull();
  });

  it('does not pick a response by its text when two questions of the call read the same', () => {
    const twin = result([
      { question: 'Target?', choices_offered: null, status: 'answered', user_response: 'green' },
      { question: 'Target?', choices_offered: null, status: 'answered', user_response: 'blue' },
    ]);
    expect(readClarifyResult(twin, choice, null, 'Target?', same)).toBeNull();
    expect(readClarifyResult(twin, choice, 1, 'Target?', same)).toEqual({ status: 'answered', values: ['blue'] });
  });

  it('ties a question only to an open clarify call that asks it', () => {
    const call = (id: string, ...questions: string[]) => ({ id: 1, role: 'assistant', tool_calls: [{ id, function: { name: 'clarify', arguments: JSON.stringify({ questions: questions.map((question) => ({ question })) }) } }] });
    const done = (id: string) => ({ id: 2, role: 'tool', tool_call_id: id, content: '{}' });
    const asked = 'Which colour do you prefer?\nReply "skip" to skip this question.';
    expect(openClarifyCallFor([call('call_a', 'Which colour do you prefer?')], asked)).toEqual({ id: 'call_a', index: 0 });
    expect(openClarifyCallFor([call('call_a', 'Name?', 'Which colour do you prefer?')], asked)).toEqual({ id: 'call_a', index: 1 });
    // Hermes moved on to another call before the sidecar heard: the newest open call asks something else
    expect(openClarifyCallFor([call('call_a', 'Which colour do you prefer?'), done('call_a'), call('call_b', 'What is your favourite animal?')], asked)).toBeNull();
    // Its own call is done: nothing open asks it
    expect(openClarifyCallFor([call('call_a', 'Which colour do you prefer?'), done('call_a')], asked)).toBeNull();
    // Two questions of the call read the same: which one is not known
    expect(openClarifyCallFor([call('call_a', 'Which colour do you prefer?', 'Which colour do you prefer?')], asked)).toBeNull();
  });

  it('places a question in its clarify call by its text only when no other question there reads the same', () => {
    const args = (...questions: string[]) => JSON.stringify({ questions: questions.map((question) => ({ question })) });
    expect(questionIndexInCall(args('Only?'), 'Anything')).toBe(0);
    expect(questionIndexInCall(args('First?', 'Second?'), 'Second?\nReply "skip" to skip this question.')).toBe(1);
    expect(questionIndexInCall(args('Target?', 'Target?'), 'Target?')).toBeNull();
    expect(questionIndexInCall(args('First?', 'Second?'), 'Third?')).toBeNull();
    expect(questionIndexInCall('not json', 'First?')).toBeNull();
  });

  it('is null for a row that is not a clarify result', () => {
    expect(readClarifyResult('{"output": "", "exit_code": 0, "error": null}', choice, 0, 'q', same)).toBeNull();
    expect(readClarifyResult('not json', choice, 0, 'q', same)).toBeNull();
    expect(readClarifyResult('{"error": "Failed to get user input: boom"}', choice, 0, 'q', same)).toBeNull();
  });
});

describe('ids, times and availability', () => {
  it('gives a prompt of a run one stable, opaque id', () => {
    const id = questionIdFor('run_68cbdc8d10c148c6b0a562f58cab4d43', 'e8ac67be2b');
    expect(id).toMatch(/^hq_[0-9a-f]{24}$/);
    expect(questionIdFor('run_68cbdc8d10c148c6b0a562f58cab4d43', 'e8ac67be2b')).toBe(id);
    expect(questionIdFor('run_other', 'e8ac67be2b')).not.toBe(id);
    expect(questionIdFor('run_68cbdc8d10c148c6b0a562f58cab4d43', 'other')).not.toBe(id);
  });

  it('reads a Hermes timestamp, kept within the last day and not in the future', () => {
    const now = 1_796_852_500_000;
    expect(fromHermesTime(1796852410.0369525, now)).toBe(1_796_852_410_036);
    expect(fromHermesTime(1796852410 + 600, now)).toBe(now);
    expect(fromHermesTime(1, now)).toBe(now - UNLIMITED_HORIZON_MS);
    expect(fromHermesTime('soon', now)).toBe(now);
    expect(fromHermesTime(Number.NaN, now)).toBe(now);
  });

  it('waits as long as the prompt says, else as the setting says; zero is a day', () => {
    const prompt = promptOf('choice');
    expect(waitMs(prompt, 90)).toBe(90_000);
    expect(waitMs({ ...prompt, timeoutS: 30 }, 90)).toBe(30_000);
    expect(waitMs(prompt, 0)).toBe(UNLIMITED_HORIZON_MS);
  });

  it('tells clarify off on Hermes\' default toolsets, on once a toolset with it is enabled, unknown when none names it', () => {
    const captured = (JSON.parse(readFileSync(path.join(FIXTURES, 'toolsets.json'), 'utf8')) as { response: { body: { data: HermesToolset[] } } }).response.body.data;
    expect(clarifyAvailability(captured)).toBe('off');
    expect(clarifyAvailability(captured.map((t) => (t.name === 'clarify' ? { ...t, enabled: true } : t)))).toBe('on');
    expect(clarifyAvailability([{ name: 'hermes-cli', enabled: true, tools: ['terminal', 'clarify'] }])).toBe('on');
    expect(clarifyAvailability(captured.filter((t) => t.name !== 'clarify'))).toBe('unknown');
    expect(clarifyAvailability([])).toBe('unknown');
  });
});

describe('the captures the fake copies', () => {
  it('ask, settle and go on in the order Hermes sends them', () => {
    expect(capturedEvents('choice').map((e) => e.event)).toEqual(['tool.started', 'clarify.request', 'clarify.settled', 'tool.completed', 'message.delta', 'run.completed']);
    // Unanswered: settled 90 s later, and the turn goes on without an answer
    const unanswered = capturedEvents('unanswered');
    const asked = unanswered.find((e) => e.event === 'clarify.request')!.timestamp as number;
    const settled = unanswered.find((e) => e.event === 'clarify.settled')!.timestamp as number;
    expect(Math.round(settled - asked)).toBe(90);
    expect(unanswered.map((e) => e.event).slice(-3)).toEqual(['tool.completed', 'message.delta', 'run.completed']);
    // Clarify off (Hermes' default): no clarify.request at all
    expect(capturedEvents('default-off-api-server').some((e) => e.event === 'clarify.request')).toBe(false);
    expect(capturedClarify('skip').choices).toEqual(['Red (Recommended)', 'Green', 'Blue']);
  });
});
