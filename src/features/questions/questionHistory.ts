/**
 * The durable counterpart of question.resolved. Read only a question tool's
 * own result, never prose in chat, and never feed history to the pending store.
 */
import type { ChatMessage, ContentBlock } from '@/types';
import type { ChatMsg } from '@/features/chat/types';
import { isToolErrorBlock, toolBlockId, toolDisplayName, toolResultName, toolResultText } from '@/utils/helpers';
import { parseQuestionRecord, type QuestionPrompt } from './questionModel';
import { questionSummaryMessage } from './questionSummaryRows';

type Fields = Record<string, unknown>;
function record(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function json(value: unknown): Fields | null {
  try {
    const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value;
    return record(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function questionTool(name?: string) {
  const tool = name && toolDisplayName(name);
  return tool === 'ask_user' || tool === 'clarify' ? tool : null;
}

/** Generic tool labels are not evidence of which tool produced a result. */
function knownToolName(name?: string): string | undefined {
  const label = name?.trim();
  return label && label !== 'tool' && label !== 'unknown' ? label : undefined;
}

function secret(value: unknown): boolean {
  return record(value) && Boolean(value.isSecret || value.secretStore || value.sensitive || value.isSensitive);
}

/** OpenClaw writes a readable preamble, a blank line and the machine-readable result. */
function askUser(prompt: QuestionPrompt, text: string): QuestionPrompt[] {
  const separator = text.lastIndexOf('\n\n');
  const result = json(text) ?? (separator >= 0 ? json(text.slice(separator + 2)) : null);
  if (!result) return [];
  if (result.status === 'no_answer') {
    // Cancellation and timeout have the same JSON. Only the preamble distinguishes them.
    if (text.startsWith('No answer arrived;')) return [{ ...prompt, status: 'expired' }];
    if (text.startsWith('The question was cancelled;') || text.startsWith('The user sent a new message instead.')) {
      return [{ ...prompt, status: 'cancelled' }];
    }
  }
  if (result.status === 'expired' || result.status === 'cancelled') return [{ ...prompt, status: result.status }];
  if (result.status !== 'answered' || !record(result.answers)) return [];
  const map = result.answers.answers;
  if (!record(map)) return [];
  const answers: Record<string, string[]> = {};
  for (const q of prompt.questions) {
    if (q.isSecret || secret(result) || secret(result.answers)) {
      q.isSecret = true;
      continue;
    }
    const values = map[q.questionId];
    if (!Array.isArray(values) || (!q.allowEmpty && !values.length) || !values.every((v) => typeof v === 'string')) return [];
    answers[q.questionId] = values;
  }
  return [{ ...prompt, status: 'answered', answers }];
}

/**
 * Hermes asks one question at a time. The single tool result gives them in
 * order, including "unanswered" for questions after the first timeout that
 * the operator never saw.
 */
function clarify(prompt: QuestionPrompt, text: string): QuestionPrompt[] {
  const result = json(text);
  if (!result || !Array.isArray(result.responses)) return [];
  const ended: QuestionPrompt[] = [];
  for (const [index, response] of result.responses.entries()) {
    const question = prompt.questions[index];
    if (!question || !record(response) || response.question !== question.question) break;
    const item = { ...prompt, id: `${prompt.id}:${index}`, questions: [question] };
    if (response.status === 'unanswered') {
      if (result.outcome === 'timed_out') ended.push({ ...item, status: 'expired' });
      break;
    }
    if (response.status === 'skipped') {
      ended.push({ ...item, status: 'cancelled' });
      continue;
    }
    if (response.status !== 'answered') break;
    const value = response.user_response;
    const values = Array.isArray(value) ? value : [value];
    if (secret(response) || secret(result)) question.isSecret = true;
    if (!question.isSecret && (!values.length || !values.every((v) => typeof v === 'string' && v.trim()))) break;
    ended.push({ ...item, status: 'answered', answers: question.isSecret ? {} : { clarify: values } });
  }
  return ended;
}

/** Local to one history turn. A page that brings in the other half rebuilds that turn. */
export class QuestionHistory {
  private readonly calls = new Map<string, { tool: 'ask_user' | 'clarify'; prompt: QuestionPrompt | null; row?: ChatMsg } | null>();
  private readonly otherCalls = new Set<string>();
  private readonly sessionKey?: string;

  constructor(sessionKey?: string) {
    this.sessionKey = sessionKey;
  }

  /** Remember the question, not arbitrary tool arguments or default answers. */
  call(block: ContentBlock, source: ChatMessage, at: number): ContentBlock {
    const id = toolBlockId(block);
    const name = knownToolName(block.name);
    const tool = questionTool(name);
    if (!tool) {
      // An explicit generic call can classify its own ID, never a neighbouring result.
      if (id && (name || block.name === 'tool')) this.otherCalls.add(id);
      // Some providers number the calls of every reply from 0 again. The question that had this id is answered
      if (id && this.calls.get(id) === null) this.calls.delete(id);
      return block;
    }
    const args = json(block.input ?? block.arguments);
    const raw = args?.questions;
    // A requiredAction handoff is a different contract, not a list of questions.
    if (args?.requiredAction && !raw) return block;
    // The row is searchable before a result or live event can flag the answer
    // as private. Never carry raw arguments (including defaults) into it.
    const row = { type: block.type, name: block.name, id };
    if (!args || !Array.isArray(raw) || !raw.every(record)) {
      if (id) this.calls.set(id, { tool, prompt: null });
      return { ...row, input: {} };
    }
    const questions = raw.map((q) => {
      const key = q.id ?? q.questionId;
      const isSecret = secret(q) || secret(args) || secret(block) || secret(source);
      return {
        questionId: tool === 'clarify' ? 'clarify' : typeof key === 'string' ? key.trim() : undefined,
        question: typeof q.question === 'string' ? q.question.trim() : undefined,
        options: isSecret ? [] : q.options,
        allowEmpty: q.allowEmpty,
        isSecret,
      };
    });
    if (id) {
      const duplicate = tool === 'ask_user' && new Set(questions.map((q) => q.questionId)).size !== questions.length;
      const invalid = Boolean(this.calls.get(id)) || duplicate || source.__openclaw?.truncated
        || (source.role !== 'assistant' && source.role !== 'custom');
      const prompt = invalid ? null : parseQuestionRecord({
        id: `history:${tool}:${id}`, questions, message: args.message, runId: source.__openclaw?.runId,
        sessionKey: this.sessionKey, createdAtMs: at,
      });
      this.calls.set(id, { tool, prompt });
    }
    return {
      ...row,
      input: { questions: questions.map(({ questionId, question }) => ({ questionId, question })) },
    };
  }

  /** Keep the call row until its result arrives, possibly in a later entry of this turn. */
  attachCallRow(id: string, row: ChatMsg): void {
    const call = this.calls.get(id);
    if (call) call.row = row;
  }

  /** undefined: not a question result. Never put raw question results in searchable tool rows. */
  result(block: ContentBlock, source: ChatMessage, at: number): ChatMsg[] | undefined {
    const id = toolBlockId(block);
    const name = knownToolName(toolResultName(block));
    if (!id || !this.calls.has(id)) {
      if (questionTool(name)) return [];
      // A partial page can start with a CLI result identified only by call ID.
      // Keep it in raw history, not in rows, until a page supplies the call.
      if (id && !name && !this.otherCalls.has(id)) return [];
      return undefined;
    }
    const call = this.calls.get(id);
    if (!call) return [];
    const { tool } = call;
    const runId = source.__openclaw?.runId ?? call.prompt?.runId;
    if (call.prompt?.runId && runId !== call.prompt.runId) return [];
    if (name && name !== tool) return [];
    this.calls.set(id, null);
    if (isToolErrorBlock(block)) {
      if (call.row) call.row.toolError = true;
      return [];
    }
    if (!call.prompt || source.__openclaw?.truncated) return [];
    const prompt = { ...call.prompt, runId, resolvedAtMs: at, expiresAtMs: at };
    if (secret(block) || secret(source)) {
      for (const q of prompt.questions) q.isSecret = true;
    }
    const text = toolResultText(block).trim();
    return (tool === 'clarify' ? clarify(prompt, text) : askUser(prompt, text)).map(questionSummaryMessage);
  }
}
