/**
 * Fake Hermes clarify answers: `POST /v1/runs/{id}/clarify` (gateway/platforms/api_server_runs.py
 * :1462, api_server_authority_runs.py:114 `respond_run`). HS-05 owns this area file.
 *
 * A scripted run asks with a tool step `{ tool: 'clarify', control: { kind: 'clarify', fields:
 * { question, choices, multi_select } } }` (store.ts ControlSpec): it emits `clarify.request` and
 * waits; an unanswered one settles after `timeoutMs` with no answer. This route answers through
 * `store.answerControl`; an empty answer skips the question (session_pending_controls.py:97-103).
 * Remember that real Hermes only asks when `clarify` is in the API platform's toolset, which
 * leaves it out by default (tools/toolsets.py:210-213): `enableClarify` turns it on.
 *
 * The prompts come from captures (test/fixtures/questions-clarify-*.sse, captured from Hermes v1.0.0 at
 * commit 2e0157dd on 2026-12-09) with `capturedClarify`. No multi-select prompt was captured;
 * `multiSelectClarify` builds one from the source: the same decoration (tools/clarify_tool.py:19-25,
 * gateway/run_turn_runner.py:741-744) and `multi_select: true` (session_pending_controls.py:41-52).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FakeHermes } from './server.js';
import { sendJson } from './server.js';
import { fakeToolsets } from './skills.js';
import type { Step } from './store.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');

export type CapturedClarify = 'choice' | 'free' | 'skip' | 'unanswered';

/** The events of a captured run stream (test/fixtures/questions-clarify-<name>.sse), in order. */
export function capturedEvents(name: CapturedClarify | 'default-off-api-server'): Array<Record<string, unknown>> {
  const text = readFileSync(path.join(FIXTURES, `questions-clarify-${name}.sse`), 'utf8');
  return text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

/** The prompt fields of a captured `clarify.request`: `question`, `choices`, `multi_select`, as Hermes sent them. */
export function capturedClarify(name: CapturedClarify): { question: string; choices: string[]; multi_select: boolean } {
  const request = capturedEvents(name).find((event) => event.event === 'clarify.request');
  if (!request) throw new Error(`no clarify.request in questions-clarify-${name}.sse`);
  return { question: request.question as string, choices: request.choices as string[], multi_select: request.multi_select as boolean };
}

/** A multi-select prompt decorated as Hermes decorates one (not captured; see above). */
export function multiSelectClarify(): { question: string; choices: string[]; multi_select: boolean } {
  return {
    question: 'Which environments should get the fix?\nReply "skip" to skip this question.',
    choices: ['staging (Recommended)', 'production', 'preview'],
    multi_select: true,
  };
}

/** A tool step that asks a clarify prompt and waits for its answer (or `timeoutMs`). */
export function clarifyStep(fields: { question: string; choices: string[]; multi_select: boolean }, options: { timeoutMs?: number } = {}): Step {
  return {
    tool: 'clarify',
    // Hermes previews the question without its decoration (test/fixtures/questions-clarify-choice.sse)
    preview: fields.question.split('\n')[0],
    args: { questions: [{ question: fields.question.split('\n')[0], choices: fields.choices }] },
    result: '{"responses": [], "outcome": "submitted"}',
    control: { kind: 'clarify', fields: { ...fields }, ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) },
  };
}

/**
 * Turn clarify on for API runs, as Hermes' toolsets report it once its config has
 * `platform_toolsets.api_server: [hermes-api-server, clarify]` (`enabled` is whether the toolset is
 * among the API platform's, gateway/platforms/api_server.py:2405-2415).
 */
export function enableClarify(fake: FakeHermes): void {
  const toolset = fakeToolsets(fake).find((t) => t.name === 'clarify');
  if (toolset) toolset.enabled = true;
  else fakeToolsets(fake).push({ name: 'clarify', enabled: true, configured: true, tools: ['clarify'] });
}

const RECOMMENDED = '(Recommended)';

function bare(choice: string): string {
  const trimmed = choice.trim();
  return trimmed.toLowerCase().endsWith(RECOMMENDED.toLowerCase()) ? trimmed.slice(0, -RECOMMENDED.length).trim() : trimmed;
}

/**
 * The clarify tool's result for an answer, as Hermes writes it to the transcript before
 * `tool.completed` (tools/clarify_tool.py:87-112 `_result`; agent/tool_executor.py:205-218 flushes
 * the tool row before the UI hears of it): one response per question, with `status` answered,
 * skipped or unanswered and `user_response` (the answer without the recommendation label; a
 * multi-select answer's JSON array as a list).
 */
export function clarifyResult(prompt: object, answer: string | null): string {
  const fields = prompt as { question?: unknown; choices?: unknown; multi_select?: unknown };
  const choices = Array.isArray(fields.choices) ? fields.choices.map((c) => bare(String(c))) : [];
  let status = 'unanswered';
  let value: string | string[] | null = null;
  if (answer !== null && answer.trim() === '') status = 'skipped';
  else if (answer !== null) {
    status = 'answered';
    if (fields.multi_select === true) {
      let parsed: unknown = null;
      try { parsed = JSON.parse(answer); } catch { parsed = null; }
      value = (Array.isArray(parsed) ? parsed : [answer]).map((v) => bare(String(v))).filter((v) => v.length > 0);
    } else {
      value = bare(answer);
    }
  }
  const question = String(fields.question ?? '').split('\n')[0];
  return JSON.stringify({ responses: [{ question, choices_offered: choices.length > 0 ? choices : null, status, user_response: value }], outcome: answer === null ? 'timed_out' : 'submitted' });
}

export function register(fake: FakeHermes): void {
  fake.route('POST', '/v1/runs/:runId/clarify', (req, res) => {
    const run = fake.store.runs.get(req.params.runId);
    const asked = run?.pending.find((p) => p.kind === 'clarify' && p.prompt_id === (req.body as { request_id?: unknown } | null)?.request_id);
    const { status, body } = fake.store.answerControl(req.params.runId, 'clarify', req.body);
    // Hermes writes the clarify tool's result to the transcript; the fake's own tool row (an
    // `{output}` row written after it, under the same call id) is not shaped like one
    if (run && asked && status === 200 && (body as { status?: unknown }).status === 'resolved') {
      // The session's rows wherever they live (a rotated session keeps them under its root)
      const rows = fake.store.rowsOf(run.sessionId);
      const call = [...rows].reverse().flatMap((row) => (row.tool_calls ?? []) as Array<{ id?: string; function?: { name?: string } }>).find((c) => c.function?.name === 'clarify');
      const answer = (req.body as { answer?: unknown }).answer;
      if (call?.id && typeof answer === 'string') {
        fake.store.appendRow(run.sessionId, { role: 'tool', content: clarifyResult(asked, answer), tool_call_id: call.id, tool_name: 'clarify' });
      }
    }
    sendJson(res, status, body);
  });
}
