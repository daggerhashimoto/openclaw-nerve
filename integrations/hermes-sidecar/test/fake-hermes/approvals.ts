/**
 * Fake Hermes approval answers: `POST /v1/runs/{id}/approval` (gateway/platforms/api_server_runs.py
 * :1396, under the session authority api_server_authority_runs.py:114 `respond_run`). HS-04 owns
 * this area file.
 *
 * A scripted run raises an approval with a tool step's `control: { kind: 'approval', fields }`
 * (store.ts ControlSpec): it emits `approval.request`, lists the prompt in `pending_controls`, sets
 * the run's status to `waiting_for_approval`, and waits. This route answers it through
 * `store.answerControl`, which checks the body exactly as Hermes does (captures approvals-*.json).
 * HS-04 adds what else it needs here (the `always` allow-list, say) with `fake.area('approvals', ...)`.
 */
import type { FakeHermes } from './server.js';
import { sendJson } from './server.js';

export function register(fake: FakeHermes): void {
  fake.route('POST', '/v1/runs/:runId/approval', (req, res) => {
    const { status, body } = fake.store.answerControl(req.params.runId, 'approval', req.body);
    sendJson(res, status, body);
  });
}
