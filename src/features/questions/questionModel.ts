/**
 * OpenClaw `ask_user` questions: the gateway's question records, the operator's
 * drafts, and the answers Nerve sends back.
 *
 * An agent that calls `ask_user` registers a Gateway question and waits. The
 * gateway broadcasts `question.requested` (a QuestionRecord) and, when the
 * prompt ends, `question.resolved` ({ id, status, answers? }). Clients recover
 * pending prompts with `question.list` and answer with `question.resolve`
 * ({ id, answers: { answers: { [questionId]: string[] } } }, or { id, cancel: true }
 * to skip). Free text ("Other") is always allowed.
 *
 * Everything here is pure so the dock's state and the answer payload can be
 * tested without a gateway.
 */

export type QuestionStatus = 'pending' | 'answered' | 'cancelled' | 'expired';

export interface QuestionOption {
  label: string;
  description?: string;
  /** The value the answer carries; the label when absent. */
  value?: string;
  /** The agent's recommended choice: its label ended in "(Recommended)", which the label no longer shows, or it came picked. */
  recommended?: boolean;
}

export interface QuestionItem {
  questionId: string;
  header: string;
  question: string;
  options: QuestionOption[];
  multiSelect?: boolean;
  allowEmpty?: boolean;
  /** "lines": the free-text answer is split into one value per line. */
  answerFormat?: 'lines';
  defaultAnswers?: string[];
  isSecret?: boolean;
}

export interface QuestionPrompt {
  id: string;
  questions: QuestionItem[];
  agentId?: string;
  /** Canonical session key (agent:<id>:<rest>) when the record names a session. */
  sessionKey?: string;
  /** Only a canonical requester explicitly authorized by the Gateway, never inferred from parentage. */
  requesterSessionKey?: string;
  message?: string;
  runId?: string;
  createdAtMs: number;
  expiresAtMs: number;
  /** Distinguish missing gateway times from local defaults used for the dock. */
  localCreatedAt?: true;
  localExpiry?: true;
  status: QuestionStatus;
  /** Answers by questionId, present once answered. */
  answers?: Record<string, string[]>;
  /** When this browser saw the prompt end (for ordering summaries in the transcript). */
  resolvedAtMs?: number;
  /** Only the tab's timer ended this prompt; the gateway can still renew or resolve it. */
  locallyExpired?: boolean;
}

export interface QuestionDraft {
  /** Selected option values (value ?? label), in selection order. */
  selected: string[];
  freeText: string;
}

export type PromptDrafts = Record<string, QuestionDraft>;

export type QuestionWindow = Pick<QuestionPrompt, 'sessionKey' | 'requesterSessionKey' | 'runId' | 'createdAtMs' | 'resolvedAtMs' | 'expiresAtMs'>;

/** A tab-local privacy decision, without wording, options, defaults or answers. */
export interface QuestionRedaction extends QuestionWindow {
  secretIds: string[];
}

export function questionRedactions(prompt: QuestionPrompt): QuestionRedaction[] {
  const secretIds = prompt.questions.filter((q) => q.isSecret).map((q) => q.questionId);
  if (!secretIds.length) return [];
  // Only gateway times bound privacy. A local dock timeout says nothing
  // about when the answer will be recorded, so leave that end open.
  const { sessionKey, runId } = prompt;
  const createdAtMs = prompt.localCreatedAt ? 0 : prompt.createdAtMs;
  const expiresAtMs = prompt.localExpiry ? Number.MAX_SAFE_INTEGER : prompt.expiresAtMs;
  return [{ sessionKey, requesterSessionKey: prompt.requesterSessionKey, runId, createdAtMs, expiresAtMs, secretIds }];
}

/** What the operator had typed, picked and reached in a question when the line dropped. Never a private answer. */
export interface KeptDraft {
  /** The question as it was put then (see askedAs). */
  asked: string;
  /** Its fields and chats, for what is written on while the line is down. */
  prompt: Pick<QuestionPrompt, 'questions' | 'sessionKey' | 'requesterSessionKey'>;
  drafts: PromptDrafts;
  step: number;
  /** The words among it, for when the question does not come back. */
  left?: LeftAnswer;
}

/** Words the operator wrote for a question that ended without them, and the chats it stood in. Never a private answer. */
export interface LeftAnswer {
  sessionKey?: string;
  requesterSessionKey?: string;
  text: string;
}

export interface QuestionsState {
  prompts: Record<string, QuestionPrompt>;
  /** Half-written answers by question id, from a drop of the line until the gateway says which questions still wait. */
  kept?: Record<string, KeptDraft>;
  /** Written answers by question id whose question is over, until the message box of its chat takes them. */
  left?: Record<string, LeftAnswer>;
  /** Private fields outlive both resolved-prompt eviction and pending-list recovery. */
  historyRedactions?: QuestionRedaction[];
  drafts: Record<string, PromptDrafts>;
  /** The question each prompt's stepper shows. */
  steps: Record<string, number>;
  submitting: Record<string, boolean>;
  errors: Record<string, string | null>;
  /** A note the dock shows once, e.g. after a composer message was routed into it. */
  notices: Record<string, string | null>;
}

export const EMPTY_QUESTIONS_STATE: QuestionsState = {
  prompts: {},
  drafts: {},
  steps: {},
  submitting: {},
  errors: {},
  notices: {},
};

/** How many ended prompts are kept for transcript summaries. */
const MAX_RESOLVED_KEPT = 50;

// ─── Parsing ────────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** OpenClaw asks agents to mark their recommended option by ending its label with " (Recommended)". */
const RECOMMENDED_SUFFIX = /\s*\(recommended\)\s*$/iu;

function parseOption(raw: unknown): QuestionOption | null {
  if (!isRecord(raw)) return null;
  const label = nonEmptyString(raw.label);
  if (!label) return null;
  const value = typeof raw.value === 'string' && raw.value ? raw.value : undefined;
  const shown = label.replace(RECOMMENDED_SUFFIX, '').trim();
  // The suffix becomes a badge; the answer still carries the label exactly as the agent wrote it.
  const recommended = RECOMMENDED_SUFFIX.test(label) && shown !== '';
  return {
    label: recommended ? shown : label,
    ...(typeof raw.description === 'string' && raw.description ? { description: raw.description } : {}),
    ...(value || recommended ? { value: value ?? label } : {}),
    ...(recommended ? { recommended: true } : {}),
  };
}

function parseQuestion(raw: unknown): QuestionItem | null {
  if (!isRecord(raw)) return null;
  const questionId = nonEmptyString(raw.questionId);
  const question = nonEmptyString(raw.question);
  if (!questionId || !question) return null;
  const options = Array.isArray(raw.options)
    ? raw.options.map(parseOption).filter((o): o is QuestionOption => o !== null)
    : [];
  const privateField = raw.isSecret === true || Boolean(raw.secretStore);
  const defaults = Array.isArray(raw.defaultAnswers) && raw.defaultAnswers.every((v) => typeof v === 'string')
    ? raw.defaultAnswers as string[]
    : undefined;
  const preferred = new Set(defaults);
  return {
    questionId,
    header: typeof raw.header === 'string' ? raw.header : '',
    question,
    options: privateField ? [] : options.map((option) => (preferred.has(optionValue(option)) ? { ...option, recommended: true } : option)),
    ...(raw.multiSelect === true ? { multiSelect: true } : {}),
    ...(raw.allowEmpty === true ? { allowEmpty: true } : {}),
    ...(raw.answerFormat === 'lines' ? { answerFormat: 'lines' as const } : {}),
    ...(!privateField && defaults && defaults.length > 0 ? { defaultAnswers: defaults } : {}),
    ...(privateField ? { isSecret: true } : {}),
  };
}

/**
 * The gateway names sessions canonically (agent:<agentId>:<rest>); an older or
 * bare key ("main") is qualified with the record's agent so it matches Nerve's keys.
 */
export function canonicalQuestionSessionKey(sessionKey: string | undefined, agentId: string | undefined): string | undefined {
  if (!sessionKey) return undefined;
  if (sessionKey.startsWith('agent:')) return sessionKey;
  return `agent:${agentId || 'main'}:${sessionKey}`;
}

function parseStatus(value: unknown): QuestionStatus | null {
  return value === 'pending' || value === 'answered' || value === 'cancelled' || value === 'expired' ? value : null;
}

function parseAnswers(raw: unknown): Record<string, string[]> | undefined {
  // The protocol wraps the map: { answers: { [questionId]: string[] } }
  const inner = isRecord(raw) && isRecord(raw.answers) ? raw.answers : null;
  if (!inner) return undefined;
  const out: Record<string, string[]> = {};
  for (const [key, values] of Object.entries(inner)) {
    if (Array.isArray(values)) out[key] = values.filter((v): v is string => typeof v === 'string');
  }
  return out;
}

/** Parse a QuestionRecord (question.requested payload, question.list / question.get entries). */
export function parseQuestionRecord(raw: unknown): QuestionPrompt | null {
  if (!isRecord(raw)) return null;
  const id = nonEmptyString(raw.id);
  if (!id || !Array.isArray(raw.questions)) return null;
  const questions = raw.questions.map(parseQuestion);
  if (questions.length === 0 || questions.some((q) => q === null)) return null;
  const created = finiteNumber(raw.createdAtMs);
  const expires = finiteNumber(raw.expiresAtMs);
  const createdAtMs = created ?? Date.now();
  const expiresAtMs = expires ?? createdAtMs + 15 * 60_000;
  const agentId = nonEmptyString(raw.agentId) ?? undefined;
  const sessionKey = canonicalQuestionSessionKey(nonEmptyString(raw.sessionKey) ?? undefined, agentId);
  const requester = nonEmptyString(raw.requesterSessionKey);
  const requesterSessionKey = sessionKey && requester && requester !== sessionKey &&
    /^agent:[^:\s]+:[^\s]+$/u.test(requester) ? requester : undefined;
  const message = nonEmptyString(raw.message);
  const status = parseStatus(raw.status) ?? 'pending';
  const answers = parseAnswers(raw.answers);
  if (answers) for (const q of questions) if (q?.isSecret) delete answers[q.questionId];
  return {
    id,
    ...(requesterSessionKey ? { requesterSessionKey } : {}),
    ...(message && !questions.some(q => q?.question === message) ? { message } : {}),
    questions: questions as QuestionItem[],
    ...(agentId ? { agentId } : {}),
    ...(sessionKey ? { sessionKey } : {}),
    ...(nonEmptyString(raw.runId) ? { runId: raw.runId as string } : {}),
    createdAtMs,
    expiresAtMs,
    ...(created === null ? { localCreatedAt: true as const } : {}),
    ...(expires === null ? { localExpiry: true as const } : {}),
    status,
    ...(answers ? { answers } : {}),
  };
}

export interface QuestionResolvedEvent {
  id: string;
  status: Exclude<QuestionStatus, 'pending'>;
  answers?: Record<string, string[]>;
}

/** Parse a question.resolved payload. */
export function parseQuestionResolved(raw: unknown): QuestionResolvedEvent | null {
  if (!isRecord(raw)) return null;
  const id = nonEmptyString(raw.id);
  const status = parseStatus(raw.status);
  if (!id || !status || status === 'pending') return null;
  const answers = parseAnswers(raw.answers);
  return { id, status, ...(answers ? { answers } : {}) };
}

// ─── Drafts and answers ─────────────────────────────────────────────────────

export function optionValue(option: QuestionOption): string {
  return option.value ?? option.label;
}

/** The starting draft for a question: the agent's defaults, split into choices and free text. */
export function initialDraft(question: QuestionItem): QuestionDraft {
  if (!question.defaultAnswers || question.isSecret) return { selected: [], freeText: '' };
  const values = new Set(question.options.map(optionValue));
  return {
    selected: question.defaultAnswers.filter((v) => values.has(v)),
    freeText: question.defaultAnswers.filter((v) => !values.has(v)).join(question.answerFormat === 'lines' ? '\n' : ''),
  };
}

export function initialDrafts(prompt: QuestionPrompt): PromptDrafts {
  return Object.fromEntries(prompt.questions.map((q) => [q.questionId, initialDraft(q)]));
}

/** The values one question's draft answers with: chosen options, then the free text. */
export function answersForQuestion(question: QuestionItem, draft: QuestionDraft | undefined): string[] {
  const text = question.isSecret ? draft?.freeText : draft?.freeText.trim();
  const free = text
    ? (question.answerFormat === 'lines' ? text.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean) : [text])
    : [];
  return [...(draft?.selected ?? []), ...free];
}

export function isQuestionAnswered(question: QuestionItem, draft: QuestionDraft | undefined): boolean {
  return Boolean(question.allowEmpty) || answersForQuestion(question, draft).length > 0;
}

/** Every question has an answer (or may be left empty): the prompt can be submitted. */
export function canSubmitPrompt(prompt: QuestionPrompt, drafts: PromptDrafts | undefined): boolean {
  return prompt.questions.every((q) => isQuestionAnswered(q, drafts?.[q.questionId]));
}

/** The index of the first question still without an answer, or -1. */
export function firstUnansweredIndex(prompt: QuestionPrompt, drafts: PromptDrafts | undefined): number {
  return prompt.questions.findIndex((q) => !isQuestionAnswered(q, drafts?.[q.questionId]));
}

/** The answer map question.resolve takes, keyed by questionId. */
export function buildAnswerMap(prompt: QuestionPrompt, drafts: PromptDrafts | undefined): Record<string, string[]> {
  return Object.fromEntries(prompt.questions.map((q) => [q.questionId, answersForQuestion(q, drafts?.[q.questionId])]));
}

/** Params for question.resolve: the answers envelope, or a skip. */
export function buildResolveParams(
  prompt: QuestionPrompt,
  drafts: PromptDrafts | undefined,
  action: 'submit' | 'skip',
): { id: string; answers: { answers: Record<string, string[]> } } | { id: string; cancel: true } {
  if (action === 'skip') return { id: prompt.id, cancel: true };
  return { id: prompt.id, answers: { answers: buildAnswerMap(prompt, drafts) } };
}

/**
 * Choose an option, or toggle it where several may be chosen. A single-select pick replaces the choice and
 * clears typed text. Picked again it stays picked: whoever presses the option the agent prefers wants it.
 */
export function toggleOption(question: QuestionItem, draft: QuestionDraft | undefined, value: string): QuestionDraft {
  const current = draft ?? { selected: [], freeText: '' };
  if (question.multiSelect) {
    const selected = current.selected.includes(value)
      ? current.selected.filter((v) => v !== value)
      : [...current.selected, value];
    return { selected, freeText: current.freeText };
  }
  return { selected: [value], freeText: '' };
}

/**
 * The same by its number key. An option that came picked is not taken away by it: nobody can tell from the
 * key whether they meant to pick it or to let go of it. A press on the option itself still does that.
 */
export function pickByKey(question: QuestionItem, draft: QuestionDraft | undefined, value: string): QuestionDraft {
  const current = draft ?? { selected: [], freeText: '' };
  if (question.multiSelect && current.selected.includes(value) && question.defaultAnswers?.includes(value)) return current;
  return toggleOption(question, current, value);
}

/** Type a free-text answer. On a single-select question typed text replaces the chosen option. */
export function setFreeText(question: QuestionItem, draft: QuestionDraft | undefined, text: string): QuestionDraft {
  const current = draft ?? { selected: [], freeText: '' };
  if (question.multiSelect) return { selected: current.selected, freeText: text };
  return { selected: text.trim() ? [] : current.selected, freeText: text };
}

// ─── Routing a composer message into the dock ──────────────────────────────

/** One typed value as an answer: an option number or label picks that option, anything else is free text. */
export function draftFromTypedAnswer(question: QuestionItem, typed: string): QuestionDraft {
  if (question.isSecret) return { selected: [], freeText: typed };
  const text = typed.trim();
  const parts = question.multiSelect ? text.split(/\s*,\s*/u).filter(Boolean) : [text];
  const selected: string[] = [];
  const free: string[] = [];
  for (const part of parts) {
    const asNumber = /^\d+$/u.test(part) ? Number(part) : NaN;
    const byNumber = Number.isInteger(asNumber) && asNumber >= 1 && asNumber <= question.options.length
      ? question.options[asNumber - 1]
      : undefined;
    const typed = part.toLowerCase();
    // A shown label first, then a value, then the option's number.
    const byLabel = question.options.find((o) => o.label.toLowerCase() === typed)
      ?? question.options.find((o) => optionValue(o).toLowerCase() === typed);
    // A label the user can see wins over an option's position, so an option shown as "2" is picked by typing 2.
    const match = byLabel ?? byNumber;
    if (match && !selected.includes(optionValue(match))) selected.push(optionValue(match));
    else if (!match) free.push(part);
  }
  if (!question.multiSelect && free.length > 0) return { selected: [], freeText: text };
  return { selected, freeText: free.join(', ') };
}

/**
 * Spread a message typed into the normal composer over the prompt's questions,
 * the way OpenClaw reads a plain-text answer: `id: answer` or `1: answer` lines,
 * or one line per question. Anything else lands in the current question.
 * Returns the questionIds it filled.
 */
export function routeTypedMessage(
  prompt: QuestionPrompt,
  drafts: PromptDrafts | undefined,
  currentIndex: number,
  message: string,
): { drafts: PromptDrafts; filled: string[] } {
  const next: PromptDrafts = { ...(drafts ?? {}) };
  const text = message.trim();
  const filled: string[] = [];
  if (!text) return { drafts: next, filled };
  const lines = text.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);

  // `id: answer` and `1: answer` lines are read for any prompt, a single question included.
  const keyed = new Map<string, string>();
  let allKeyed = lines.length > 0;
  for (const line of lines) {
    const m = /^([a-z][a-z0-9_-]*|\d+)\s*[:.)]\s*(.+)$/iu.exec(line);
    const key = m?.[1];
    const question = key === undefined
      ? undefined
      : /^\d+$/u.test(key)
        ? prompt.questions[Number(key) - 1]
        : prompt.questions.find((q) => q.questionId.toLowerCase() === key.toLowerCase());
    if (!m || !question) { allKeyed = false; break; }
    keyed.set(question.questionId, m[2]);
  }
  if (allKeyed && keyed.size > 0) {
    for (const [questionId, value] of keyed) {
      const question = prompt.questions.find((q) => q.questionId === questionId)!;
      next[questionId] = draftFromTypedAnswer(question, value);
      filled.push(questionId);
    }
    return { drafts: next, filled };
  }
  if (prompt.questions.length > 1 && lines.length === prompt.questions.length) {
    prompt.questions.forEach((question, i) => {
      next[question.questionId] = draftFromTypedAnswer(question, lines[i]);
      filled.push(question.questionId);
    });
    return { drafts: next, filled };
  }

  const index = Math.min(Math.max(currentIndex, 0), prompt.questions.length - 1);
  const question = prompt.questions[index];
  next[question.questionId] = draftFromTypedAnswer(question, question.isSecret ? message : text);
  filled.push(question.questionId);
  return { drafts: next, filled };
}

/**
 * What stands in a question's own answer, read the way a typed message is: an option's number or
 * label picks it, and `1: …` lines answer several questions. Null when the words are the answer as
 * they stand. Something read differently is shown to the operator before it is sent.
 */
export function readTypedAnswer(
  prompt: QuestionPrompt,
  drafts: PromptDrafts | undefined,
  index: number,
): { drafts: PromptDrafts; filled: string[] } | null {
  const question = prompt.questions[index];
  const draft = question && drafts?.[question.questionId];
  if (!draft?.freeText.trim() || question.isSecret) return null;
  // Words for another question do not stay in this one
  const without = { ...drafts, [question.questionId]: { ...draft, freeText: '' } };
  const routed = routeTypedMessage(prompt, without, index, draft.freeText);
  const here = routed.drafts[question.questionId];
  const onlyHere = routed.filled.every((id) => id === question.questionId);
  if (onlyHere && here.selected.length === 0) return null;
  if (!question.multiSelect || !onlyHere) return routed;
  // Several answers are allowed, so what is typed joins what is picked
  const selected = [...draft.selected, ...here.selected.filter((value) => !draft.selected.includes(value))];
  return { drafts: { ...routed.drafts, [question.questionId]: { ...here, selected } }, filled: routed.filled };
}

// ─── State transitions ──────────────────────────────────────────────────────

function withoutKey<T>(map: Record<string, T>, key: string): Record<string, T> {
  if (!(key in map)) return map;
  const next = { ...map };
  delete next[key];
  return next;
}

/** Keep only field IDs and their windows, never an answer or an inferred outcome. */
function retainPrivacy(state: QuestionsState, removed: QuestionPrompt[]): QuestionsState {
  const redactions = removed.flatMap(questionRedactions);
  return redactions.length
    ? { ...state, historyRedactions: [...(state.historyRedactions ?? []), ...redactions] }
    : state;
}

/** The operator's own words in a request, without private answers and without the agent's defaults. */
function writtenIn(questions: QuestionItem[], drafts: PromptDrafts | undefined): string {
  return questions.flatMap((question) => {
    const text = drafts?.[question.questionId]?.freeText.trim();
    return text && !question.isSecret && text !== initialDraft(question).freeText.trim() ? [text] : [];
  }).join('\n\n');
}

function leftOf({ questions, sessionKey, requesterSessionKey }: KeptDraft['prompt'], drafts: PromptDrafts | undefined): LeftAnswer | undefined {
  const text = writtenIn(questions, drafts);
  return text ? { sessionKey, requesterSessionKey, text } : undefined;
}

function withLeft(state: QuestionsState, id: string, left: LeftAnswer | undefined): QuestionsState {
  return left ? { ...state, left: { ...state.left, [id]: left } } : state;
}

/** A request ended without the answer the operator was writing: their words wait for the chat's message box. */
function keepWritten(state: QuestionsState, prompt: QuestionPrompt): QuestionsState {
  return state.submitting[prompt.id] ? state : withLeft(state, prompt.id, leftOf(prompt, state.drafts[prompt.id]));
}

/** The message box has taken the words. */
export function takeLeft(state: QuestionsState, id: string): QuestionsState {
  return state.left && id in state.left ? { ...state, left: withoutKey(state.left, id) } : state;
}

/** Drop the oldest ended prompts so summaries do not grow without bound. */
function pruneResolved(state: QuestionsState): QuestionsState {
  const ended = Object.values(state.prompts).filter((p) => p.status !== 'pending');
  if (ended.length <= MAX_RESOLVED_KEPT) return state;
  ended.sort((a, b) => (a.resolvedAtMs ?? 0) - (b.resolvedAtMs ?? 0));
  const evicted = ended.slice(0, ended.length - MAX_RESOLVED_KEPT);
  const drop = new Set(evicted.map((p) => p.id));
  return {
    ...retainPrivacy(state, evicted),
    prompts: Object.fromEntries(Object.entries(state.prompts).filter(([id]) => !drop.has(id))),
  };
}

/** The question as put: other rooms, words, options or fields make it another question, which an old draft does not answer. */
function askedAs(prompt: QuestionPrompt): string {
  return JSON.stringify([prompt.sessionKey, prompt.requesterSessionKey, prompt.questions]);
}

/**
 * The line dropped, or another connection came. Every waiting question goes, with the requester links
 * and what was being submitted: only the next connection's list says what this viewer may see and
 * answer. What the operator had written waits under the question's id when the viewer is the same
 * (`keepDrafts`), without the private fields.
 */
export function suspendPending(state: QuestionsState, keepDrafts: boolean): QuestionsState {
  const all = Object.values(state.prompts);
  const stale = all.filter((p) => p.status === 'pending' || p.requesterSessionKey);
  if (!stale.length) return keepDrafts || (!state.kept && !state.left) ? state : { ...state, kept: undefined, left: undefined };
  const written = stale.filter((p) => p.status === 'pending').map((p): [string, KeptDraft] => {
    const open = p.questions.filter((q) => !q.isSecret && state.drafts[p.id]?.[q.questionId]);
    return [p.id, {
      asked: askedAs(p),
      prompt: p,
      drafts: Object.fromEntries(open.map((q) => [q.questionId, state.drafts[p.id][q.questionId]])),
      step: state.steps[p.id] ?? 0,
      left: leftOf(p, state.drafts[p.id]),
    }];
  });
  return {
    ...EMPTY_QUESTIONS_STATE,
    prompts: Object.fromEntries(all.filter((p) => p.status !== 'pending').map((p) => [p.id, { ...p, requesterSessionKey: undefined }])),
    historyRedactions: [...(state.historyRedactions ?? []), ...stale.flatMap(questionRedactions)],
    ...(keepDrafts ? { kept: { ...state.kept, ...Object.fromEntries(written) }, left: state.left } : {}),
  };
}

/** Words for a question the line has taken away. They wait with the others until it is back. */
export function writeKept(state: QuestionsState, id: string, questionId: string, text: string): QuestionsState {
  const kept = state.kept?.[id];
  const question = kept?.prompt.questions.find((q) => q.questionId === questionId);
  if (!kept || !question || question.isSecret) return state;
  const drafts = { ...kept.drafts, [questionId]: setFreeText(question, kept.drafts[questionId], text) };
  return { ...state, kept: { ...state.kept, [id]: { ...kept, drafts, left: leftOf(kept.prompt, drafts) } } };
}

function withoutKept(state: QuestionsState, id: string): QuestionsState {
  return state.kept && id in state.kept ? { ...state, kept: withoutKey(state.kept, id) } : state;
}

/**
 * A prompt arrived (question.requested, or recovered from question.list). Drafts are kept, and one from
 * before the line dropped comes back when the question is still put the same way.
 */
export function applyRequested(state: QuestionsState, prompt: QuestionPrompt): QuestionsState {
  const existing = state.prompts[prompt.id];
  // An ended prompt does not come back to life from a late or replayed request.
  if (existing && existing.status !== 'pending') return state;
  // A requester losing access must not leave its draft behind for the worker or another requester.
  if (existing && (existing.requesterSessionKey !== prompt.requesterSessionKey || existing.sessionKey !== prompt.sessionKey)) {
    state = dropPrompt(state, prompt.id);
  } else if (existing && prompt.expiresAtMs < existing.expiresAtMs) {
    // A late snapshot or replay must not roll back a renewal.
    return state;
  }
  if (prompt.status !== 'pending') return state;
  const kept = state.kept?.[prompt.id];
  const back = kept?.asked === askedAs(prompt) ? kept : undefined;
  // What was written may be the private answer already
  const becamePrivate = prompt.questions.some((q) => q.isSecret && kept?.drafts[q.questionId]);
  const sameChats = kept?.left?.sessionKey === prompt.sessionKey && kept?.left?.requesterSessionKey === prompt.requesterSessionKey;
  return {
    ...withLeft(withoutKept(state, prompt.id), prompt.id, back || !sameChats || becamePrivate ? undefined : kept?.left),
    prompts: { ...state.prompts, [prompt.id]: prompt },
    drafts: state.drafts[prompt.id] ? state.drafts : { ...state.drafts, [prompt.id]: { ...initialDrafts(prompt), ...back?.drafts } },
    steps: prompt.id in state.steps ? state.steps : { ...state.steps, [prompt.id]: back?.step ?? 0 },
  };
}

/** A prompt ended (question.resolved, a resolve response, or local expiry). */
export function applyResolved(
  state: QuestionsState,
  event: QuestionResolvedEvent | { id: string; status: 'local-expiry' },
  nowMs: number,
): QuestionsState {
  // It can end before the new connection has listed it: nothing is left to answer then.
  state = withLeft(withoutKept(state, event.id), event.id, state.kept?.[event.id]?.left);
  const prompt = state.prompts[event.id];
  if (!prompt || (prompt.status !== 'pending' && !prompt.locallyExpired)) return state;
  state = keepWritten(state, prompt);
  const ended: QuestionPrompt = {
    ...prompt,
    locallyExpired: event.status === 'local-expiry',
    status: event.status === 'local-expiry' ? 'expired' : event.status,
    ...(event.status === 'answered' && event.answers ? { answers: event.answers } : {}),
    resolvedAtMs: nowMs,
  };
  // Summaries and search rows carry the ended prompt. Drop the value, even when the gateway
  // echoed it back, so an export or preview cannot expose what the masked field held.
  if (ended.answers) {
    for (const question of ended.questions) {
      if (question.isSecret) ended.answers = withoutKey(ended.answers, question.questionId);
    }
  }
  return pruneResolved({
    ...state,
    prompts: { ...state.prompts, [event.id]: ended },
    drafts: withoutKey(state.drafts, event.id),
    steps: withoutKey(state.steps, event.id),
    submitting: withoutKey(state.submitting, event.id),
    errors: withoutKey(state.errors, event.id),
    notices: withoutKey(state.notices, event.id),
  });
}

/**
 * The gateway's pending list after a (re)connect or session switch. Every listed
 * prompt is pending; a prompt this browser thought pending but the gateway no
 * longer lists ended while we were away, so it leaves the dock without a summary.
 */
export function applyPendingList(
  state: QuestionsState,
  listed: QuestionPrompt[],
  /** Prompts requested while the list was in flight: newer than its snapshot, so kept. */
  arrivedDuringList: ReadonlySet<string> = new Set(),
  nowMs = Date.now(),
): QuestionsState {
  let next = state;
  const listedIds = new Set(listed.map((p) => p.id));
  for (const prompt of listed) {
    if (prompt.status !== 'pending' || arrivedDuringList.has(prompt.id)) continue;
    const existing = next.prompts[prompt.id];
    if (existing?.locallyExpired) {
      if (prompt.expiresAtMs <= existing.expiresAtMs || prompt.expiresAtMs <= nowMs) continue;
      next = dropPrompt(next, prompt.id);
    }
    next = applyRequested(next, prompt);
  }
  for (const prompt of Object.values(next.prompts)) {
    if (prompt.status === 'pending' && !listedIds.has(prompt.id) && !arrivedDuringList.has(prompt.id)) {
      next = dropPrompt(keepWritten(next, prompt), prompt.id);
    }
  }
  if (!next.kept) return next;
  // What the list does not hand back is gone, but the operator's words are not.
  for (const [id, kept] of Object.entries(next.kept)) next = withLeft(next, id, kept.left);
  return { ...next, kept: undefined };
}

/** A missing prompt leaves the dock. Its privacy flags still apply to a later history read. */
export function dropPrompt(state: QuestionsState, id: string): QuestionsState {
  const prompt = state.prompts[id];
  if (!prompt) return state;
  return {
    ...retainPrivacy(state, [prompt]),
    prompts: withoutKey(state.prompts, id),
    drafts: withoutKey(state.drafts, id),
    steps: withoutKey(state.steps, id),
    submitting: withoutKey(state.submitting, id),
    errors: withoutKey(state.errors, id),
    notices: withoutKey(state.notices, id),
  };
}

/** Pending prompts whose time ran out. A short grace lets the gateway's own expiry arrive first. */
export function expiredPromptIds(state: QuestionsState, nowMs: number, graceMs = 2000): string[] {
  return Object.values(state.prompts)
    .filter((p) => p.status === 'pending' && p.expiresAtMs + graceMs <= nowMs)
    .map((p) => p.id);
}

export function nextExpiryMs(state: QuestionsState): number | null {
  const times = Object.values(state.prompts).filter((p) => p.status === 'pending').map((p) => p.expiresAtMs);
  return times.length > 0 ? Math.min(...times) : null;
}

export function updateDraft(state: QuestionsState, promptId: string, questionId: string, draft: QuestionDraft): QuestionsState {
  if (state.prompts[promptId]?.status !== 'pending') return state;
  return {
    ...state,
    drafts: { ...state.drafts, [promptId]: { ...(state.drafts[promptId] ?? {}), [questionId]: draft } },
    errors: withoutKey(state.errors, promptId),
  };
}

export function setSubmitting(state: QuestionsState, promptId: string, submitting: boolean, error: string | null = null): QuestionsState {
  if (!state.prompts[promptId]) return state;
  return {
    ...state,
    submitting: submitting ? { ...state.submitting, [promptId]: true } : withoutKey(state.submitting, promptId),
    errors: error ? { ...state.errors, [promptId]: error } : withoutKey(state.errors, promptId),
  };
}

export function setNotice(state: QuestionsState, promptId: string, notice: string | null): QuestionsState {
  if (!state.prompts[promptId]) return state;
  return { ...state, notices: notice ? { ...state.notices, [promptId]: notice } : withoutKey(state.notices, promptId) };
}

export function setStep(state: QuestionsState, promptId: string, step: number): QuestionsState {
  const prompt = state.prompts[promptId];
  if (!prompt) return state;
  const clamped = Math.min(Math.max(step, 0), prompt.questions.length - 1);
  return { ...state, steps: { ...state.steps, [promptId]: clamped } };
}

// ─── Selectors ──────────────────────────────────────────────────────────────

/** One prompt, even when the worker and the requester both display it. */
export function promptSessions(prompt: Pick<QuestionPrompt, 'sessionKey' | 'requesterSessionKey'>): string[] {
  if (!prompt.sessionKey) return [];
  return prompt.requesterSessionKey ? [prompt.sessionKey, prompt.requesterSessionKey] : [prompt.sessionKey];
}

export function promptBelongsTo(prompt: Pick<QuestionPrompt, 'sessionKey' | 'requesterSessionKey'>, sessionKey: string): boolean {
  return !prompt.sessionKey || prompt.sessionKey === sessionKey || prompt.requesterSessionKey === sessionKey;
}

/** Pending prompts for a session, oldest first. */
export function pendingForSession(state: Pick<QuestionsState, 'prompts'>, sessionKey: string): QuestionPrompt[] {
  return Object.values(state.prompts)
    .filter((p) => p.status === 'pending' && promptBelongsTo(p, sessionKey))
    .sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id));
}

/** Sessionless prompts protect matching history wherever they could appear in the dock.
 * Unlike summary insertion, privacy does not require an outcome or an explicit room. */
export function redactionsForSession(state: Pick<QuestionsState, 'prompts' | 'historyRedactions'>, sessionKey: string): QuestionRedaction[] {
  return [
    ...(state.historyRedactions ?? []).filter((r) => promptBelongsTo(r, sessionKey)),
    ...Object.values(state.prompts).filter((p) => promptBelongsTo(p, sessionKey)).flatMap(questionRedactions),
  ];
}

/** Words left over from questions of a chat that ended while the operator was writing. */
export function leftForSession(state: QuestionsState, sessionKey: string): { id: string; text: string }[] {
  return Object.entries(state.left ?? {}).flatMap(([id, left]) => (promptBelongsTo(left, sessionKey) ? [{ id, text: left.text }] : []));
}

/** Ended prompts for a session, in the order they ended: the transcript's summaries. */
export function resolvedForSession(state: Pick<QuestionsState, 'prompts'>, sessionKey: string): QuestionPrompt[] {
  return Object.values(state.prompts)
    .filter((p) => p.status !== 'pending' && !!p.sessionKey && promptBelongsTo(p, sessionKey))
    .sort((a, b) => (a.resolvedAtMs ?? 0) - (b.resolvedAtMs ?? 0));
}

/** Sessions with a prompt waiting on the operator: a blocked agent shows in the agents column. */
export function sessionsAwaitingAnswer(state: Pick<QuestionsState, 'prompts'>): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const prompt of Object.values(state.prompts)) {
    if (prompt.status === 'pending') for (const key of promptSessions(prompt)) out[key] = true;
  }
  return out;
}

/** One answer value in words: an option's label when the value names one. */
export function answerLabel(question: QuestionItem, value: string): string {
  const option = question.options.find((o) => optionValue(o) === value);
  return option?.label ?? value;
}

/** A prompt's outcome in a few words, for the transcript summary header. */
export function outcomeWords(prompt: QuestionPrompt): string {
  const n = prompt.questions.length;
  const noun = n === 1 ? 'question' : `${n} questions`;
  switch (prompt.status) {
    case 'answered':
      return n === 1 ? 'Answered a question' : `Answered ${noun}`;
    case 'cancelled':
      return n === 1 ? 'Skipped a question' : `Skipped ${noun}`;
    case 'expired':
      return n === 1 ? 'A question expired' : `${n} questions expired`;
    default:
      return n === 1 ? 'Question waiting on you' : `${n} questions waiting on you`;
  }
}

/** Remaining time as a short mono measure: "14:32", or "0:05". */
export function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (v: number) => String(v).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
