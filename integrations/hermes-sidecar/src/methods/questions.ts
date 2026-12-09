/**
 * Questions: seam for HS-05.
 *
 * HS-05 adds `question.list` and `question.resolve` here, and the `question.requested` /
 * `question.resolved` events, mapped onto Hermes `clarify` (POST /v1/runs/{id}/clarify,
 * gateway/platforms/api_server_runs.py:1462) through a `ctx.runs.onEvent` subscription in
 * `attach`. Until then the group advertises nothing and Nerve logs and skips
 * (src/features/questions/useQuestions.ts).
 */
import { defineGroup } from './context.js';

export const group = defineGroup({
  name: 'questions',
  handlers: {},
});
