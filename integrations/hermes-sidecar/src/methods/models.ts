/**
 * Models (HS-02): `models.list`, the models Hermes can run with the providers it holds credentials
 * for (methods/modelCatalog.ts, from Hermes `GET /api/model/options`).
 *
 * Nerve reads it in server/routes/gateway.ts (`getGatewayModelCatalog`, `buildCatalogFromModelsList`)
 * for the model picker of src/features/chat/components/useModelEffort.ts:
 * - `id` is the model reference `<provider>/<model>` (mapping/models.ts `formatModelRef`), with
 *   `provider` beside it, so Nerve keeps the id as it is (`qualifyCatalogModel`);
 * - `name` is the model id, which is all Hermes says about a model; `providerName` is Hermes' name
 *   for the provider, which Nerve shows as the harness (`OpenCode Go - deepseek-v4.1-flash`);
 * - the configured default carries the tag `default`, which Nerve takes as the primary model;
 * - every row is `available: true`: rows Hermes cannot run are never listed.
 *
 * Nothing else is published: Hermes' per-model `reasoning` flag defaults to true when it does not
 * know (hermes_cli/inventory.py:526 `_apply_capabilities`), and the sidecar has no thinking levels,
 * context windows or aliases to report.
 *
 * Shape: ModelsListParams / ModelsListResult in @openclaw/gateway-protocol 2026.12.2.
 */
import { invalidRequest } from '../protocol/frames.js';
import { optionalBoolean, optionalString } from '../protocol/params.js';
import { defineGroup, type Handler } from './context.js';
import { catalogSettings, modelCatalog, type CatalogModel } from './modelCatalog.js';

/** One ModelsListResult row. */
export function modelRow(model: CatalogModel): Record<string, unknown> {
  return {
    id: model.ref,
    name: model.model,
    provider: model.provider,
    ...(model.providerName ? { providerName: model.providerName } : {}),
    available: true,
    ...(model.isDefault ? { tags: ['default'] } : {}),
  };
}

const list: Handler = async (params, ctx) => {
  // One sidecar runs one agent: another agent's catalog is not here (OpenClaw answers an agent id
  // it does not know with an error too, which Nerve's route takes as "no catalog")
  const agentId = optionalString(params, 'agentId', { maxLength: 128 });
  if (agentId && agentId !== ctx.agentId) throw invalidRequest(`unknown agent id: ${agentId}`);
  const sessionKey = optionalString(params, 'sessionKey', { maxLength: 512 });
  if (sessionKey && !ctx.keys.owns(sessionKey)) throw invalidRequest(`session ${sessionKey.slice(0, 80)} does not belong to agent ${ctx.agentId}`);
  const provider = optionalString(params, 'provider', { maxLength: 256 });
  // `refresh` reads Hermes again instead of the cache; `view` and the detail flags change nothing:
  // the catalog only ever holds models Hermes can run
  const refresh = optionalBoolean(params, 'refresh') === true;
  optionalBoolean(params, 'includeDetails');
  const { catalog } = await modelCatalog(ctx).get({ fresh: refresh });
  const models = catalog.models.filter((m) => !provider || m.provider === provider).map(modelRow);
  return { models };
};

export const group = defineGroup({
  name: 'models',
  settings: catalogSettings,
  handlers: {
    'models.list': list,
  },
});
