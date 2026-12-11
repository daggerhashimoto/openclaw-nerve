/**
 * Fake Hermes clarify answers: `POST /v1/runs/{id}/clarify` (gateway/platforms/api_server_runs.py
 * :1462, api_server_authority_runs.py:114 `respond_run`). HS-05 owns this area file.
 *
 * A scripted run asks with a tool step `{ tool: 'clarify', control: { kind: 'clarify', fields:
 * { question, choices, multi_select } } }` (store.ts ControlSpec): it emits `clarify.request` and
 * waits; an unanswered one settles after `timeoutMs` with no answer. This route answers through
 * `store.answerControl`; an empty answer skips the question (session_pending_controls.py:97-103).
 * Remember that real Hermes only asks when `clarify` is in the API platform's toolset, which
 * leaves it out by default (tools/toolsets.py:210-213).
 */
import type { FakeHermes } from './server.js';
import { sendJson } from './server.js';

export function register(fake: FakeHermes): void {
  fake.route('POST', '/v1/runs/:runId/clarify', (req, res) => {
    const { status, body } = fake.store.answerControl(req.params.runId, 'clarify', req.body);
    sendJson(res, status, body);
  });
}
