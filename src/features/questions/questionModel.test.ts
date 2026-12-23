import { describe, expect, it } from 'vitest';
import {
  EMPTY_QUESTIONS_STATE,
  answersForQuestion,
  applyPendingList,
  applyRequested,
  applyResolved,
  buildResolveParams,
  canSubmitPrompt,
  canonicalQuestionSessionKey,
  draftFromTypedAnswer,
  expiredPromptIds,
  firstUnansweredIndex,
  initialDraft,
  outcomeWords,
  parseQuestionRecord,
  pickByKey,
  parseQuestionResolved,
  pendingForSession,
  resolvedForSession,
  routeTypedMessage,
  sessionsAwaitingAnswer,
  setFreeText,
  toggleOption,
  updateDraft,
  formatRemaining,
  type QuestionPrompt,
} from './questionModel';
import { lifestyleRecord } from './testFixtures';

function prompt(overrides: Record<string, unknown> = {}): QuestionPrompt {
  const parsed = parseQuestionRecord(lifestyleRecord(overrides));
  if (!parsed) throw new Error('fixture did not parse');
  return parsed;
}

describe('parseQuestionRecord', () => {
  it('parses a gateway QuestionRecord', () => {
    const p = prompt();
    expect(p.id).toBe('q-1');
    expect(p.sessionKey).toBe('agent:lifestyle:main');
    expect(p.questions.map((q) => q.questionId)).toEqual(['use_moment', 'glance_job', 'tuna_identity']);
    expect(p.questions[1].multiSelect).toBe(true);
    expect(p.questions[1].options[2].value).toBe('commute_time');
    expect(p.status).toBe('pending');
  });

  it('turns a "(Recommended)" suffix into a flag and still answers with the label as written', () => {
    const p = parseQuestionRecord(lifestyleRecord())!;
    const [mornings, evenings] = p.questions[0].options;
    expect(mornings).toEqual({ label: 'Mornings', description: 'Before work', value: 'Mornings (Recommended)', recommended: true });
    expect(evenings).toEqual({ label: 'Evenings' });
    const draft = toggleOption(p.questions[0], undefined, 'Mornings (Recommended)');
    expect(answersForQuestion(p.questions[0], draft)).toEqual(['Mornings (Recommended)']);
    // Typing what the operator sees picks it too.
    expect(draftFromTypedAnswer(p.questions[0], 'mornings').selected).toEqual(['Mornings (Recommended)']);
  });

  it('picks an option shown as a number by typing that number', () => {
    const p = parseQuestionRecord(lifestyleRecord({
      questions: [{ questionId: 'q', header: 'Q', question: 'How many?', options: [{ label: '2 (Recommended)' }, { label: '1' }] }],
    }))!;
    expect(draftFromTypedAnswer(p.questions[0], '2').selected).toEqual(['2 (Recommended)']);
    expect(draftFromTypedAnswer(p.questions[0], '1').selected).toEqual(['1']);
  });

  it('trims a padded recommended label and lets a shown label beat another option\'s value', () => {
    const p = parseQuestionRecord(lifestyleRecord({
      questions: [{
        questionId: 'q', header: 'Q', question: 'Which?',
        options: [{ label: 'A', value: '2' }, { label: '  2 (Recommended)  ' }],
      }],
    }))!;
    expect(p.questions[0].options[1]).toEqual({ label: '2', value: '  2 (Recommended)  ', recommended: true });
    expect(draftFromTypedAnswer(p.questions[0], '2').selected).toEqual(['  2 (Recommended)  ']);
  });

  it('keeps an explicit value and a label that is only the suffix', () => {
    const p = parseQuestionRecord(lifestyleRecord({
      questions: [{
        questionId: 'q', header: 'Q', question: 'Which?',
        options: [{ label: 'Staging (recommended) ', value: 'staging' }, { label: '(Recommended)' }],
      }],
    }))!;
    expect(p.questions[0].options).toEqual([
      { label: 'Staging', value: 'staging', recommended: true },
      { label: '(Recommended)' },
    ]);
  });

  it('rejects malformed records', () => {
    expect(parseQuestionRecord(null)).toBeNull();
    expect(parseQuestionRecord({ id: 'x' })).toBeNull();
    expect(parseQuestionRecord({ id: 'x', questions: [{ header: 'no id' }] })).toBeNull();
  });

  it('qualifies a bare session key with its agent', () => {
    expect(canonicalQuestionSessionKey('main', 'lifestyle')).toBe('agent:lifestyle:main');
    expect(canonicalQuestionSessionKey('agent:main:main', 'other')).toBe('agent:main:main');
    expect(canonicalQuestionSessionKey(undefined, 'x')).toBeUndefined();
  });

  it('parses question.resolved and unwraps the answers envelope', () => {
    expect(parseQuestionResolved({ id: 'q-1', status: 'answered', answers: { answers: { a: ['x'] } } }))
      .toEqual({ id: 'q-1', status: 'answered', answers: { a: ['x'] } });
    expect(parseQuestionResolved({ id: 'q-1', status: 'cancelled' })).toEqual({ id: 'q-1', status: 'cancelled' });
    expect(parseQuestionResolved({ id: 'q-1', status: 'pending' })).toBeNull();
  });
});

describe('drafts and answers', () => {
  const p = prompt();
  const [single, multi] = p.questions;

  it('single select replaces the choice and clears typed text', () => {
    let d = setFreeText(single, undefined, 'At lunch');
    expect(answersForQuestion(single, d)).toEqual(['At lunch']);
    d = toggleOption(single, d, 'Evenings');
    expect(d).toEqual({ selected: ['Evenings'], freeText: '' });
    d = toggleOption(single, d, 'Mornings (Recommended)');
    expect(d.selected).toEqual(['Mornings (Recommended)']);
    // typing replaces the chosen option
    d = setFreeText(single, d, 'Weekends');
    expect(answersForQuestion(single, d)).toEqual(['Weekends']);
  });

  it('multi select toggles choices and keeps typed text alongside them', () => {
    let d = toggleOption(multi, undefined, 'Weather');
    d = toggleOption(multi, d, 'commute_time');
    d = setFreeText(multi, d, '  Tide times  ');
    expect(answersForQuestion(multi, d)).toEqual(['Weather', 'commute_time', 'Tide times']);
    d = toggleOption(multi, d, 'Weather');
    expect(answersForQuestion(multi, d)).toEqual(['commute_time', 'Tide times']);
  });

  it('never takes a pick away when it is picked again', () => {
    const picked = toggleOption(single, undefined, 'Evenings');
    expect(toggleOption(single, picked, 'Evenings').selected).toEqual(['Evenings']);
    expect(pickByKey(single, picked, 'Evenings').selected).toEqual(['Evenings']);
    const preferred = { ...multi, defaultAnswers: ['Weather'] };
    const start = initialDraft(preferred);
    expect(pickByKey(preferred, start, 'Weather').selected).toEqual(['Weather']);
    expect(pickByKey(preferred, start, 'commute_time').selected).toEqual(['Weather', 'commute_time']);
    expect(pickByKey(preferred, pickByKey(preferred, start, 'commute_time'), 'commute_time').selected).toEqual(['Weather']);
    // A press on the option itself lets go of it
    expect(toggleOption(preferred, start, 'Weather').selected).toEqual([]);
  });

  it('says of an option that comes picked that the agent prefers it', () => {
    const options = [{ label: 'Small' }, { label: 'Large', value: 'l' }];
    const [question] = prompt({ questions: [{ questionId: 'q', header: '', question: 'How big?', options, defaultAnswers: ['l'] }] }).questions;
    expect(question.options.map(({ recommended }) => recommended)).toEqual([undefined, true]);
  });

  it('splits a lines answer into one value per line', () => {
    const q = { ...single, answerFormat: 'lines' as const };
    expect(answersForQuestion(q, { selected: [], freeText: 'one\n\n two \n' })).toEqual(['one', 'two']);
  });

  it('seeds defaults as choices and free text', () => {
    expect(initialDraft({ ...multi, defaultAnswers: ['Weather', 'Surf'] })).toEqual({ selected: ['Weather'], freeText: 'Surf' });
  });

  it('submits only when every question has an answer', () => {
    const drafts = {
      use_moment: { selected: ['Evenings'], freeText: '' },
      glance_job: { selected: [], freeText: '' },
      tuna_identity: { selected: ['Skipjack'], freeText: '' },
    };
    expect(canSubmitPrompt(p, drafts)).toBe(false);
    expect(firstUnansweredIndex(p, drafts)).toBe(1);
    drafts.glance_job = { selected: ['Calendar'], freeText: '' };
    expect(canSubmitPrompt(p, drafts)).toBe(true);
    expect(firstUnansweredIndex(p, drafts)).toBe(-1);
  });

  it('builds the question.resolve payload the gateway expects', () => {
    const drafts = {
      use_moment: { selected: ['Mornings (Recommended)'], freeText: '' },
      glance_job: { selected: ['Weather', 'commute_time'], freeText: 'Tides' },
      tuna_identity: { selected: [], freeText: 'Yellowfin' },
    };
    expect(buildResolveParams(p, drafts, 'submit')).toEqual({
      id: 'q-1',
      answers: {
        answers: {
          use_moment: ['Mornings (Recommended)'],
          glance_job: ['Weather', 'commute_time', 'Tides'],
          tuna_identity: ['Yellowfin'],
        },
      },
    });
    expect(buildResolveParams(p, drafts, 'skip')).toEqual({ id: 'q-1', cancel: true });
  });
});

describe('routing a composer message', () => {
  const p = prompt();

  it('reads an option number or label, else free text', () => {
    expect(draftFromTypedAnswer(p.questions[0], '2')).toEqual({ selected: ['Evenings'], freeText: '' });
    expect(draftFromTypedAnswer(p.questions[0], 'evenings')).toEqual({ selected: ['Evenings'], freeText: '' });
    expect(draftFromTypedAnswer(p.questions[0], 'On the train')).toEqual({ selected: [], freeText: 'On the train' });
    expect(draftFromTypedAnswer(p.questions[1], '1, commute, tides')).toEqual({ selected: ['Weather', 'commute_time'], freeText: 'tides' });
  });

  it('spreads id: answer lines over the questions', () => {
    const { drafts, filled } = routeTypedMessage(p, undefined, 0, 'glance_job: 2\ntuna_identity: Albacore');
    expect(filled).toEqual(['glance_job', 'tuna_identity']);
    expect(drafts.glance_job).toEqual({ selected: ['Calendar'], freeText: '' });
    expect(drafts.tuna_identity).toEqual({ selected: ['Albacore'], freeText: '' });
  });

  it('spreads numbered lines and one line per question', () => {
    expect(routeTypedMessage(p, undefined, 0, '1: Evenings\n3) Skipjack').filled).toEqual(['use_moment', 'tuna_identity']);
    const perLine = routeTypedMessage(p, undefined, 0, 'Mornings\nWeather, Calendar\nNo idea, a big one');
    expect(perLine.filled).toEqual(['use_moment', 'glance_job', 'tuna_identity']);
    expect(perLine.drafts.tuna_identity).toEqual({ selected: [], freeText: 'No idea, a big one' });
  });

  it('reads a keyed answer to a single question as its option', () => {
    const single = prompt({ questions: [lifestyleRecord().questions[0]] });
    const { drafts, filled } = routeTypedMessage(single, undefined, 0, '1: Evenings');
    expect(filled).toEqual(['use_moment']);
    expect(drafts.use_moment).toEqual({ selected: ['Evenings'], freeText: '' });
    expect(routeTypedMessage(single, undefined, 0, 'After dinner, mostly').drafts.use_moment)
      .toEqual({ selected: [], freeText: 'After dinner, mostly' });
  });

  it('puts anything else into the current question', () => {
    const { drafts, filled } = routeTypedMessage(p, undefined, 1, 'I just want the weather really');
    expect(filled).toEqual(['glance_job']);
    expect(drafts.glance_job.freeText).toBe('I just want the weather really');
  });
});

describe('store transitions', () => {
  const now = 50_000;

  it('requested adds a pending prompt with fresh drafts; a replay keeps the drafts', () => {
    let s = applyRequested(EMPTY_QUESTIONS_STATE, prompt());
    expect(pendingForSession(s, 'agent:lifestyle:main')).toHaveLength(1);
    s = updateDraft(s, 'q-1', 'use_moment', { selected: ['Evenings'], freeText: '' });
    s = applyRequested(s, prompt());
    expect(s.drafts['q-1'].use_moment.selected).toEqual(['Evenings']);
  });

  it('resolved moves a prompt from the dock to the transcript summaries', () => {
    let s = applyRequested(EMPTY_QUESTIONS_STATE, prompt());
    s = applyResolved(s, { id: 'q-1', status: 'answered', answers: { use_moment: ['Evenings'] } }, now);
    expect(pendingForSession(s, 'agent:lifestyle:main')).toHaveLength(0);
    const [ended] = resolvedForSession(s, 'agent:lifestyle:main');
    expect(ended.status).toBe('answered');
    expect(ended.resolvedAtMs).toBe(now);
    expect(s.drafts['q-1']).toBeUndefined();
    // a late replay of the request does not bring it back
    s = applyRequested(s, prompt());
    expect(pendingForSession(s, 'agent:lifestyle:main')).toHaveLength(0);
  });

  it('ignores a resolution for a prompt it never saw', () => {
    expect(applyResolved(EMPTY_QUESTIONS_STATE, { id: 'nope', status: 'cancelled' }, now)).toBe(EMPTY_QUESTIONS_STATE);
  });

  it('a pending list recovers prompts and drops ones that ended while away', () => {
    let s = applyRequested(EMPTY_QUESTIONS_STATE, prompt({ id: 'old' }));
    s = applyPendingList(s, [prompt({ id: 'q-1' })]);
    expect(Object.keys(s.prompts)).toEqual(['q-1']);
    expect(resolvedForSession(s, 'agent:lifestyle:main')).toHaveLength(0);
  });

  it('a pending list keeps prompts that arrived while it was in flight', () => {
    let s = applyRequested(EMPTY_QUESTIONS_STATE, prompt({ id: 'fresh' }));
    s = applyPendingList(s, [], new Set(['fresh']));
    expect(Object.keys(s.prompts)).toEqual(['fresh']);
  });

  it('only reopens a local timeout for a listed, pending renewal with time left', () => {
    const pending = applyRequested(EMPTY_QUESTIONS_STATE, prompt({ expiresAtMs: 20_000 }));
    const timedOut = applyResolved(pending, { id: 'q-1', status: 'local-expiry' }, 22_000);
    const renewed = prompt({ expiresAtMs: 60_000 });
    expect(applyRequested(timedOut, renewed)).toBe(timedOut);
    for (const stale of [
      prompt({ expiresAtMs: 19_000 }),
      prompt({ expiresAtMs: 20_000 }),
      prompt({ expiresAtMs: 40_000 }),
      prompt({ expiresAtMs: 60_000, status: 'expired' }),
    ]) {
      expect(applyPendingList(timedOut, [stale], new Set(), now)).toBe(timedOut);
    }
    const recovered = applyPendingList(timedOut, [renewed], new Set(), now);
    expect(recovered.prompts['q-1']).toEqual(renewed);
  });

  it('a gateway outcome after a local timeout wins over a late list renewal', () => {
    const pending = applyRequested(EMPTY_QUESTIONS_STATE, prompt({ expiresAtMs: 20_000 }));
    const timedOut = applyResolved(pending, { id: 'q-1', status: 'local-expiry' }, 22_000);
    for (const status of ['answered', 'cancelled', 'expired'] as const) {
      const ended = applyResolved(timedOut, { id: 'q-1', status }, 25_000);
      expect(ended.prompts['q-1'].status).toBe(status);
      expect(applyPendingList(ended, [prompt()], new Set(), now)).toBe(ended);
      expect(applyRequested(ended, prompt())).toBe(ended);
    }
  });

  it('expires prompts after their time plus a grace', () => {
    const s = applyRequested(EMPTY_QUESTIONS_STATE, prompt());
    expect(expiredPromptIds(s, 901_000)).toEqual([]);
    expect(expiredPromptIds(s, 903_000)).toEqual(['q-1']);
  });

  it('marks sessions whose agent waits on an answer', () => {
    let s = applyRequested(EMPTY_QUESTIONS_STATE, prompt());
    expect(sessionsAwaitingAnswer(s)).toEqual({ 'agent:lifestyle:main': true });
    s = applyResolved(s, { id: 'q-1', status: 'cancelled' }, now);
    expect(sessionsAwaitingAnswer(s)).toEqual({});
  });

  it('keeps a prompt in its own session; a sessionless prompt shows anywhere', () => {
    let s = applyRequested(EMPTY_QUESTIONS_STATE, prompt());
    s = applyRequested(s, prompt({ id: 'loose', sessionKey: undefined, agentId: undefined, createdAtMs: 2_000 }));
    expect(pendingForSession(s, 'agent:main:main').map((p) => p.id)).toEqual(['loose']);
    expect(pendingForSession(s, 'agent:lifestyle:main').map((p) => p.id)).toEqual(['q-1', 'loose']);
  });
});

describe('words', () => {
  it('names an outcome and a remaining time', () => {
    expect(outcomeWords({ ...prompt(), status: 'answered' })).toBe('Answered 3 questions');
    expect(outcomeWords({ ...prompt(), status: 'cancelled' })).toBe('Skipped 3 questions');
    expect(outcomeWords({ ...prompt(), status: 'expired', questions: prompt().questions.slice(0, 1) })).toBe('A question expired');
    expect(formatRemaining(14 * 60_000 + 32_000)).toBe('14:32');
    expect(formatRemaining(3_700_000)).toBe('1:01:40');
    expect(formatRemaining(-5)).toBe('0:00');
  });
});
