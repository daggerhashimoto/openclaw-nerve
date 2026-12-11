/**
 * Approvals: seam for HS-04.
 *
 * HS-04 adds `exec.approval.list` and `exec.approval.resolve` here, and the
 * `exec.approval.requested` / `exec.approval.resolved` events. It watches runs with an `attach`
 * that subscribes to `ctx.runs.onEvent` for Hermes `approval.request` events
 * (gateway/platforms/api_server.py:86-102) and answers through `POST /v1/runs/{id}/approval`
 * (hermes/runs.ts). Until then the group advertises nothing and Nerve turns the approval source off
 * (src/features/attention/execApprovals.ts).
 */
import { defineGroup } from './context.js';

export const group = defineGroup({
  name: 'approvals',
  handlers: {},
});
