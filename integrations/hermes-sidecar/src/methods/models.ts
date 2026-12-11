/**
 * Models: seam for HS-02 (roster, models, status).
 *
 * HS-02 adds `models.list` here (from Hermes `GET /v1/models` and `GET /api/model/options`, through
 * hermes/models.ts) and flips its manifest entry to implemented. Until then the group has no
 * handlers and advertises nothing, and Nerve falls back to its config (server/routes/gateway.ts).
 */
import { defineGroup } from './context.js';

export const group = defineGroup({
  name: 'models',
  handlers: {},
});
