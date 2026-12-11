/**
 * Fake Hermes approval answers: `POST /v1/runs/{id}/approval` (gateway/platforms/api_server_runs.py
 * :1396, under the session authority api_server_authority_runs.py:114 `respond_run`). HS-04 owns
 * this area file.
 *
 * A scripted run raises an approval with a tool step's `control: { kind: 'approval', fields }`
 * (store.ts ControlSpec): it emits `approval.request`, lists the prompt in `pending_controls`, sets
 * the run's status to `waiting_for_approval`, and waits. This route answers it through
 * `store.answerControl`, which checks the body exactly as Hermes does, and adds what Hermes does
 * besides:
 * - a choice the prompt did not offer is 400 `invalid_params` (gateway/session_pending_controls.py:106-107);
 * - `always` adds the prompt's pattern to the durable allow-list Hermes writes to config.yaml
 *   (approval/gate.py:492-503 `_persist_choice`), kept here in `approvalsArea(fake).allowlist`;
 * - `approvalsArea(fake).answeredElsewhere` makes the next answers lose a race with another
 *   responder: the prompt is settled with that responder's choice and the answer gets 200
 *   `{status: "already_resolved"}` (session_pending_controls.py:78-81). The other responder's choice
 *   is checked as Hermes checks any (:106-107): one the prompt does not offer is refused, settles
 *   nothing, and the answer goes on as if no one else had answered.
 *
 * `approvalStep()` builds a tool step that asks as the capture test/fixtures/hs-04-approvals-once.sse
 * does, with the fields of the prompt in test/fixtures/hs-04-approvals-once-run-waiting.json.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FakeHermes } from './server.js';
import { sendJson } from './server.js';
import type { ControlSpec, Step } from './store.js';

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/hs-04-approvals-once-run-waiting.json');
const waiting = JSON.parse(readFileSync(fixture, 'utf8')) as { response: { body: { pending_controls: Array<Record<string, unknown>> } } };
const [captured] = waiting.response.body.pending_controls;

/** The approval prompt's own fields as Hermes v1.0.0 sent them: `command`, `description`, `choices`. */
export const CAPTURED_PROMPT_FIELDS: Readonly<{ command: string; description: string; choices: string[] }> = {
  command: captured.command as string,
  description: captured.description as string,
  choices: [...(captured.choices as string[])],
};

export interface ApprovalsArea {
  /** Allow-list entries an `always` answer wrote (Hermes: `command_allowlist` in config.yaml). */
  allowlist: string[];
  /** The next this many answers lose a race with another responder, which chose `elsewhereChoice`. */
  answeredElsewhere: number;
  elsewhereChoice: string;
}

export function approvalsArea(fake: FakeHermes): ApprovalsArea {
  return fake.area<ApprovalsArea>('approvals', () => ({ allowlist: [], answeredElsewhere: 0, elsewhereChoice: 'deny' }));
}

/**
 * A terminal tool step that asks for approval, as captured: `fields` override the captured
 * command, description and choices. Unanswered it fails closed after `timeoutMs` (Hermes: 300 s).
 */
export function approvalStep(options: { fields?: Record<string, unknown>; timeoutMs?: number; ms?: number; result?: string; noCallId?: boolean } = {}): Step {
  const fields = { ...CAPTURED_PROMPT_FIELDS, ...options.fields };
  const control: ControlSpec = { kind: 'approval', fields, ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) };
  return {
    tool: 'terminal',
    preview: typeof fields.command === 'string' ? fields.command : '',
    args: { command: fields.command },
    result: options.result ?? '',
    control,
    ...(options.ms !== undefined ? { ms: options.ms } : {}),
    ...(options.noCallId ? { noCallId: true } : {}),
  };
}

/**
 * Answer a prompt as Hermes does, and do what an accepted answer does besides: `always` adds the
 * prompt's pattern to the allow-list (approval/gate.py:492-503), whoever answered.
 */
function answer(fake: FakeHermes, runId: string, prompt: Record<string, unknown> | undefined, body: unknown): { status: number; body: unknown } {
  const result = fake.store.answerControl(runId, 'approval', body);
  const choice = body && typeof body === 'object' ? (body as Record<string, unknown>).choice : undefined;
  if (result.status === 200 && prompt && choice === 'always') approvalsArea(fake).allowlist.push(String(prompt.description ?? prompt.command ?? ''));
  return result;
}

export function register(fake: FakeHermes): void {
  fake.route('POST', '/v1/runs/:runId/approval', (req, res) => {
    const area = approvalsArea(fake);
    const run = fake.store.runs.get(req.params.runId);
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : null;
    const keys = body ? Object.keys(body).sort().join(',') : '';
    const live = run && (run.status === 'running' || run.status === 'waiting_for_approval');
    const prompt = body && live && keys === 'choice,execution_generation,request_id' && body.execution_generation === run.generation
      ? run.pending.find((p) => p.kind === 'approval' && p.prompt_id === body.request_id)
      : undefined;
    if (run && body && prompt) {
      if (Array.isArray(prompt.choices) && !prompt.choices.includes(body.choice)) {
        sendJson(res, 400, { error: { message: 'invalid_params', type: 'invalid_request_error', param: null, code: 'invalid_params' } });
        return;
      }
      if (area.answeredElsewhere > 0) {
        area.answeredElsewhere -= 1;
        const offered = !Array.isArray(prompt.choices) || prompt.choices.includes(area.elsewhereChoice);
        const other = offered ? answer(fake, run.id, prompt, { ...body, choice: area.elsewhereChoice }) : null;
        if (other?.status === 200) {
          sendJson(res, 200, { run_id: run.id, status: 'already_resolved', prompt_id: prompt.prompt_id });
          return;
        }
      }
    }
    const { status, body: answered } = answer(fake, req.params.runId, prompt, req.body);
    sendJson(res, status, answered);
  });
}
