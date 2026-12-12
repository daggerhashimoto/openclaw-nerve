/**
 * Hermes clarify prompts as OpenClaw questions, and the operator's answers as Hermes clarify
 * answers. Pure functions: the questions group (questions.ts) keeps the pending questions and
 * talks to Hermes.
 *
 * What Hermes sends (gateway/session_pending_controls.py:41-52 `register_clarify`; captured from
 * Hermes v1.0.0 at commit 2e0157dd on 2026-12-09, test/fixtures/questions-clarify-choice.sse):
 * `{kind: "clarify", prompt_id, execution_generation, question, choices, multi_select}`, as the
 * `clarify.request` run event and as an entry of `GET /v1/runs/{id}` `pending_controls`
 * (test/fixtures/questions-clarify-choice-run-waiting.json). The prompt is decorated for chat apps:
 * - the question ends with a line telling a chat user to reply "skip" (gateway/run_turn_runner.py
 *   :741-744, the text `gateway.clarify.skip_hint` of locales/*.yaml);
 * - the first of two or more choices ends with " (Recommended)" (tools/clarify_tool.py:19-25);
 * - a free-form question has `choices: []`.
 * One prompt holds one question: a clarify call with several questions asks them one after the
 * other, and stops at the first one nobody answers (gateway/run_turn_runner.py:722-760).
 *
 * The answer is one string (session_pending_controls.py:97-103): the choice or the typed text, and
 * an empty one skips the question. For a multi-select question it is a JSON array of strings,
 * which the clarify tool decodes (tools/clarify_tool.py:36-47 `_clean_answer`). Hermes drops a
 * " (Recommended)" label from an answer itself and maps a shown choice back to the model's own
 * text (tools/clarify_tool.py:95-112 `_result`).
 */
import { createHash } from 'node:crypto';
import type { HermesToolset } from '../hermes/skills.js';
import type { HermesMessageRow } from '../hermes/types.js';

/** The one question of a clarify prompt, by the id Nerve keys its answer with. */
export const QUESTION_ID = 'clarify';

/** Hermes offers at most 4 choices (tools/clarify_tool.py:8); more than this is not a clarify prompt. */
const MAX_CHOICES = 16;
/** Hermes refuses a longer choice at the source (tools/clarify_tool.py:12). */
const MAX_CHOICE_CHARS = 8_000;
const MAX_QUESTION_CHARS = 20_000;
const MAX_PROMPT_ID_CHARS = 256;
/**
 * The longest answer the sidecar sends. Hermes caps an answer at this length on its attached
 * responder path (session_pending_controls.py:87-90) and has no cap of its own on the API path.
 */
export const MAX_ANSWER_CHARS = 16_384;
const MAX_ANSWER_VALUES = 64;
/** A prompt Hermes waits on without limit still needs an end time in OpenClaw's record. */
export const UNLIMITED_HORIZON_MS = 24 * 60 * 60 * 1000;
/**
 * An option's value: `clarify-choice:<n>`, its place among the choices. Nerve answers with an
 * option's value (src/features/questions/questionModel.ts optionValue) and with typed "Other" text
 * as typed, so a value names an option, and text that reads like an option's label is still text.
 */
const CHOICE_VALUE_PREFIX = 'clarify-choice:';

/**
 * The "reply skip" line Hermes appends to a clarify question on every surface but the local CLI
 * (gateway/run_turn_runner.py:741-744), in each language Hermes ships (`gateway.clarify.skip_hint`
 * in locales/*.yaml at commit 2e0157dd: en.yaml:710, fr.yaml:809, hu.yaml:713, the others :703).
 */
const SKIP_HINTS: ReadonlySet<string> = new Set([
  'Reply "skip" to skip this question.',
  'Antwoord "skip" om hierdie vraag oor te slaan.',
  'رُدّ بـ "skip" لتخطي هذا السؤال.',
  'Antworte mit „skip“, um diese Frage zu überspringen.',
  'Responde "skip" para omitir esta pregunta.',
  'Répondez « skip » pour passer cette question.',
  'Freagair "skip" chun an cheist seo a scipeáil.',
  'Válaszolj „skip” szóval a kérdés kihagyásához.',
  'Rispondi "skip" per saltare questa domanda.',
  'この質問をスキップするには「skip」と返信してください。',
  '이 질문을 건너뛰려면 "skip"이라고 답장하세요.',
  'Responda "skip" para pular esta pergunta.',
  'Ответьте «skip», чтобы пропустить этот вопрос.',
  'Bu soruyu atlamak için "skip" yazın.',
  'Відповідайте «skip», щоб пропустити це питання.',
  '回复“skip”即可跳过此问题。',
  '回覆「skip」即可略過此問題。',
]);

/** Hermes' recommendation label (tools/clarify_tool.py:14), matched without case as Hermes does (:28-33). */
const RECOMMENDED_LABEL = '(Recommended)';

/** A clarify prompt as Hermes sent it, checked. */
export interface ClarifyPrompt {
  promptId: string;
  generation: number;
  /** The question as Hermes sent it, decoration included. */
  question: string;
  choices: string[];
  multiSelect: boolean;
  /** `timeout_s`, which Hermes sends only to its own local apps (gateway/local_viewer_events.py:248-263). */
  timeoutS: number | null;
}

/** One option Nerve shows (OpenClaw's QuestionOption). */
export interface QuestionOption {
  label: string;
  value?: string;
}

/** The question Nerve shows (OpenClaw's QuestionRequestQuestion). */
export interface QuestionItem {
  questionId: string;
  header: string;
  question: string;
  options: QuestionOption[];
  multiSelect?: boolean;
}

/** A clarify prompt as Nerve shows it, and for each option the choice that goes back to Hermes. */
export interface MappedQuestion {
  question: QuestionItem;
  /** Parallel to `question.options`: the choice text Hermes takes, without the label. */
  choices: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** A clarify prompt from a `clarify.request` event or a `pending_controls` entry; null for anything else. */
export function readClarifyPrompt(value: unknown): ClarifyPrompt | null {
  if (!isRecord(value)) return null;
  // The event names the prompt's kind; a pending_controls entry holds approvals too
  if (value.kind !== undefined && value.kind !== 'clarify') return null;
  const promptId = value.prompt_id;
  if (typeof promptId !== 'string' || promptId.length === 0 || promptId.length > MAX_PROMPT_ID_CHARS) return null;
  const generation = value.execution_generation;
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation)) return null;
  if (typeof value.question !== 'string' || value.question.trim().length === 0) return null;
  const choices = Array.isArray(value.choices)
    ? value.choices.filter((c): c is string => typeof c === 'string' && c.trim().length > 0).slice(0, MAX_CHOICES)
    : [];
  const timeout = value.timeout_s;
  return {
    promptId,
    generation,
    question: value.question,
    choices,
    // Hermes sets it only for a question with choices (approval/clarify_gateway.py:57-58)
    multiSelect: value.multi_select === true && choices.length > 0,
    timeoutS: typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0 ? timeout : null,
  };
}

/** The question without the "reply skip" line Hermes added for chat apps; Nerve's form has its own Skip. */
export function stripSkipHint(question: string): string {
  const cut = question.lastIndexOf('\n');
  if (cut < 0 || !SKIP_HINTS.has(question.slice(cut + 1).trim())) return question;
  const head = question.slice(0, cut).trimEnd();
  return head.length > 0 ? head : question;
}

/** A choice without Hermes' recommendation label, and whether it had one (tools/clarify_tool.py:28-33). */
export function splitRecommended(choice: string): { text: string; recommended: boolean } {
  const trimmed = choice.trim();
  if (!trimmed.toLowerCase().endsWith(RECOMMENDED_LABEL.toLowerCase())) return { text: trimmed, recommended: false };
  const text = trimmed.slice(0, -RECOMMENDED_LABEL.length).trim();
  return text.length > 0 ? { text, recommended: true } : { text: trimmed, recommended: false };
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * The prompt as Nerve's question form shows it. The "reply skip" line goes (the form has a Skip
 * button). The recommended choice keeps OpenClaw's own " (Recommended)" label ending, which Nerve
 * shows as a badge (src/features/questions/questionModel.ts parseOption), and its value is the bare
 * choice, so the answer carries the choice as the model wrote it. `scrub` cleans text going to a
 * client.
 *
 * Each option shows a text of its own: two choices that read alike once scrubbed (a credential
 * taken out of both) get " (2)", " (3)" added, as Hermes itself does for choices that redact alike
 * (tools/clarify_tool.py:126-136). Each option's value names its place (`clarify-choice:<n>`), so
 * an answer that names it maps back to its own choice, and typed text is never taken for one.
 */
export function mapClarifyPrompt(prompt: ClarifyPrompt, scrub: (text: string) => string): MappedQuestion {
  const options: QuestionOption[] = [];
  const choices: string[] = [];
  const taken = new Set<string>();
  for (const raw of prompt.choices) {
    const { text, recommended } = splitRecommended(raw);
    const base = clip(scrub(text), MAX_CHOICE_CHARS);
    let shown = base;
    for (let n = 2; taken.has(shown); n++) shown = `${base} (${n})`;
    taken.add(shown);
    options.push({ label: recommended ? `${shown} ${RECOMMENDED_LABEL}` : shown, value: `${CHOICE_VALUE_PREFIX}${options.length + 1}` });
    choices.push(text);
  }
  const question = clip(scrub(stripSkipHint(prompt.question)), MAX_QUESTION_CHARS);
  return {
    question: {
      questionId: QUESTION_ID,
      // Hermes has no short header; Nerve falls back to "Question 1"
      header: '',
      question,
      options,
      ...(prompt.multiSelect ? { multiSelect: true } : {}),
    },
    choices,
  };
}

/**
 * The choice an answer value names (an option's value), or null for typed text, which goes to
 * Hermes as typed even when it reads like an option's label.
 */
function choiceFor(mapped: MappedQuestion, value: string): string | null {
  const at = mapped.question.options.findIndex((option) => option.value === value);
  return at >= 0 ? mapped.choices[at] : null;
}

/**
 * The values of the answer Nerve sends for the clarify question (`answers.answers.clarify`), or a
 * reason it cannot be taken. Throws nothing: the caller turns the reason into an error.
 */
export function readAnswerValues(answers: unknown): { values: string[] } | { error: string } {
  if (!isRecord(answers) || !isRecord(answers.answers)) return { error: 'answers.answers is required' };
  const map = answers.answers;
  const other = Object.keys(map).find((key) => key !== QUESTION_ID);
  if (other !== undefined) return { error: `this question has no part ${other.slice(0, 64)}; answer ${QUESTION_ID}` };
  const raw = map[QUESTION_ID];
  if (!Array.isArray(raw) || !raw.every((v) => typeof v === 'string')) return { error: `answers.answers.${QUESTION_ID} must be a list of strings` };
  if (raw.length > MAX_ANSWER_VALUES) return { error: `answers.answers.${QUESTION_ID} has more than ${MAX_ANSWER_VALUES} values` };
  return { values: raw as string[] };
}

/**
 * The string Hermes takes as the answer: the choice (without its label) or the typed text, or for
 * a multi-select question a JSON array of them. Empty answers are refused: Hermes reads an empty
 * answer as a skip (session_pending_controls.py:102-103), and a skip is its own action in Nerve.
 */
export function hermesAnswer(mapped: MappedQuestion, values: readonly string[]): { answer: string; values: string[] } | { error: string } {
  const given = values.filter((v) => v.trim().length > 0);
  if (given.length === 0) return { error: 'the answer is empty; skip the question instead' };
  const multi = mapped.question.multiSelect === true;
  if (!multi && given.length > 1) return { error: 'this question takes one answer' };
  const picked: string[] = [];
  // The values the answer is made of, one per choice it holds: what the outcome reports
  const kept: string[] = [];
  for (const value of given) {
    const choice = choiceFor(mapped, value) ?? value;
    if (picked.includes(choice)) continue;
    picked.push(choice);
    kept.push(value);
  }
  const answer = multi ? JSON.stringify(picked) : picked[0];
  if (answer.length > MAX_ANSWER_CHARS) return { error: `the answer is longer than ${MAX_ANSWER_CHARS} characters` };
  return { answer, values: kept };
}

/**
 * What the clarify tool's result in the transcript says of one of its questions: `answered` with
 * the answer values as Nerve names them, `skipped`, or `unanswered` (timed out, cancelled, not
 * delivered). The result is the tool row's content, `{responses: [{question, choices_offered,
 * status, user_response}], outcome}` (tools/clarify_tool.py:95-112 `_result`), one response per
 * question of the call, in the order Hermes asked them. `index` is which one; null when the sidecar
 * did not see the call's start, and then the only response, or the one whose question this is.
 * A picked choice comes back as the choice Hermes offered (`choices_offered`), so it is named by
 * the option at the same place; typed text is kept as typed (scrubbed). Null when the content is
 * not such a result or does not hold the question.
 */
export function readClarifyResult(
  content: unknown,
  mapped: MappedQuestion,
  index: number | null,
  question: string,
  scrub: (text: string) => string,
): { status: 'answered'; values: string[] } | { status: 'skipped' | 'unanswered' } | null {
  let parsed: unknown = content;
  if (typeof content === 'string') {
    try {
      parsed = JSON.parse(content);
    } catch {
      return null;
    }
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.responses)) return null;
  const responses = parsed.responses.filter(isRecord);
  if (responses.length !== parsed.responses.length) return null;
  let at = index;
  if (at === null) {
    // By its text only when no other question of the call reads the same (Hermes takes twins, tools/clarify_tool.py:50-84)
    const asked = stripSkipHint(question);
    const matching = responses.flatMap((r, i) => (r.question === asked ? [i] : []));
    at = responses.length === 1 ? 0 : matching.length === 1 ? matching[0] : null;
  }
  const response = at !== null && at >= 0 ? responses[at] : undefined;
  if (!response) return null;
  if (response.status === 'skipped') return { status: 'skipped' };
  if (response.status !== 'answered') return { status: 'unanswered' };
  const given = Array.isArray(response.user_response) ? response.user_response : [response.user_response];
  const offered = Array.isArray(response.choices_offered) ? response.choices_offered : [];
  const values: string[] = [];
  for (const raw of given.slice(0, MAX_ANSWER_VALUES)) {
    if (typeof raw !== 'string' || raw.trim().length === 0) continue;
    const place = offered.indexOf(raw);
    const option = place >= 0 ? mapped.question.options[place] : undefined;
    const value = option ? option.value ?? option.label : clip(scrub(raw), MAX_ANSWER_CHARS);
    if (!values.includes(value)) values.push(value);
  }
  return values.length > 0 ? { status: 'answered', values } : { status: 'skipped' };
}

/**
 * Which question of a clarify call's arguments (`{questions: [{question}]}`, as the transcript holds
 * the call) a prompt asks: the only one, or the one whose text it is when no other reads the same.
 * Null when that cannot be told.
 */
export function questionIndexInCall(args: unknown, rawQuestion: string): number | null {
  let parsed: unknown = args;
  if (typeof args === 'string') {
    try {
      parsed = JSON.parse(args);
    } catch {
      return null;
    }
  }
  const questions = isRecord(parsed) ? parsed.questions : undefined;
  if (!Array.isArray(questions)) return null;
  if (questions.length === 1) return 0;
  const asked = stripSkipHint(rawQuestion);
  const matching = questions.flatMap((q, i) => (isRecord(q) && q.question === asked ? [i] : []));
  return matching.length === 1 ? matching[0] : null;
}

/**
 * The clarify call in a transcript that asks a prompt Hermes waits on, and which of its questions
 * it is: the newest clarify call with no result yet, when one of its questions (only one) is this
 * prompt's question. Hermes writes a call before it runs it and its result when it ends
 * (agent/turn_tool_round.py:139-142, agent/tool_executor.py:205-218), and runs one call at a time,
 * so a call that is open but asks something else means Hermes moved on: null, and nothing is read
 * for the prompt later. A question whose text Hermes redacted in the prompt does not match either.
 */
export function openClarifyCallFor(rows: readonly HermesMessageRow[], rawQuestion: string): { id: string; index: number } | null {
  const done = new Set(rows.filter((row) => row.role === 'tool' && row.tool_call_id).map((row) => row.tool_call_id));
  for (const row of [...rows].reverse()) {
    const call = (row.tool_calls ?? []).find((c) => c.function?.name === 'clarify' && typeof c.id === 'string' && !done.has(c.id));
    if (!call?.id) continue;
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(call.function?.arguments ?? '');
    } catch {
      return null;
    }
    const questions = isRecord(parsed) && Array.isArray(parsed.questions) ? parsed.questions : [];
    const asked = stripSkipHint(rawQuestion);
    const matching = questions.flatMap((q, i) => (isRecord(q) && q.question === asked ? [i] : []));
    return matching.length === 1 ? { id: call.id, index: matching[0] } : null;
  }
  return null;
}

/** A stable id for a prompt of a run, opaque to clients: the same after a restart of the sidecar. */
export function questionIdFor(hermesRunId: string, promptId: string): string {
  return `hq_${createHash('sha256').update(`${hermesRunId}\n${promptId}`, 'utf8').digest('hex').slice(0, 24)}`;
}

/** A Hermes event timestamp (epoch seconds) as epoch ms, kept within the last day; `now` when there is none. */
export function fromHermesTime(timestamp: unknown, now: number): number {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return now;
  return Math.min(now, Math.max(now - UNLIMITED_HORIZON_MS, Math.floor(timestamp * 1000)));
}

/**
 * How long Hermes waits for an answer: the prompt's own `timeout_s` when it sent one, else the
 * setting (Hermes' `agent.clarify_timeout`, 90 s by default, approval/clarify_gateway.py:281-291).
 * Zero means Hermes waits without limit.
 */
export function waitMs(prompt: ClarifyPrompt, settingS: number): number {
  const seconds = prompt.timeoutS ?? settingS;
  return seconds > 0 ? Math.min(seconds * 1000, UNLIMITED_HORIZON_MS) : UNLIMITED_HORIZON_MS;
}

/**
 * Whether Hermes' API platform has the clarify tool, from `GET /v1/toolsets`, which reads the same
 * config each run does (gateway/platforms/api_server.py:2395-2420 and :2215,
 * tools/toolsets.py:977 `_get_platform_tools`): `on` when an enabled toolset holds `clarify`, `off`
 * when toolsets hold it but none is enabled (Hermes' default: the `hermes-api-server` toolset
 * leaves it out, tools/toolsets.py:210-213; test/fixtures/toolsets.json), `unknown` when no
 * toolset names it.
 */
export function clarifyAvailability(toolsets: readonly HermesToolset[]): 'on' | 'off' | 'unknown' {
  const holding = toolsets.filter((toolset) => toolset.tools.includes('clarify'));
  if (holding.some((toolset) => toolset.enabled)) return 'on';
  return holding.length > 0 ? 'off' : 'unknown';
}
