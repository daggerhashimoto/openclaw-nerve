/**
 * Session events (HS-07): `sessions.messages.subscribe` and `sessions.messages.unsubscribe`, and
 * the events `session.message` and `sessions.changed`.
 *
 * Nerve subscribes to the session a tab shows, on every connect and every switch
 * (src/contexts/ChatContext.tsx "Subscribe to the open session"), and reads history again once the
 * answer is in. A gateway then sends that connection every row stored in the session as
 * `session.message`, the rows of runs started from another tab or another app included; Nerve
 * shows a turn it did not send only from those (src/test/sim/gatewaySim.ts `commitAndNotify`,
 * src/contexts/ChatContext.channelRuns.test.tsx). The sender's own prompt comes back to it too,
 * carrying its `idempotencyKey`, which is how Nerve keeps from showing it twice.
 *
 * How the rows are found without a push from Hermes, and what it costs: events/service.ts.
 *
 * Params follow SessionsMessagesSubscribeParams and SessionsMessagesUnsubscribeParams in
 * @openclaw/gateway-protocol 2026.12.2. The answer is `{subscribed, key, agentId}`, as Nerve's
 * simulator answers. `mode: "narration"`, `includeApprovals`, `includeLiveToolOutput` and
 * `initialHistory` ask for things Hermes' HTTP API cannot give (narration, live tool output, a
 * history page in the answer); they are refused rather than ignored. A key of another agent
 * answers `subscribed: false`.
 */
import { MethodError, ErrorCodes, invalidRequest } from '../protocol/frames.js';
import { optionalString } from '../protocol/params.js';
import { defineSettings } from '../settings.js';
import { defineGroup, type Handler, type SidecarContext } from './context.js';
import { SessionEvents, unsupportedSubscribeField } from './events/service.js';

export const settings = defineSettings('events', (read) => ({
  enabled: read.boolean('HERMES_SIDECAR_EVENTS', { default: true }),
  pollMs: read.integer('HERMES_SIDECAR_EVENTS_POLL_MS', { default: 2_000, min: 250, max: 60_000 }),
  listPollMs: read.integer('HERMES_SIDECAR_EVENTS_LIST_POLL_MS', { default: 15_000, min: 1_000, max: 600_000 }),
}));

/** The running service of each sidecar (tests run several in one process). */
const services = new WeakMap<SidecarContext, SessionEvents>();

/** The session events service of a sidecar, when the group is attached (tests). */
export function sessionEventsOf(ctx: SidecarContext): SessionEvents | null {
  return services.get(ctx) ?? null;
}

function serviceOf(ctx: SidecarContext): SessionEvents {
  const service = services.get(ctx);
  if (!service) throw new MethodError(ErrorCodes.UNAVAILABLE, 'session events are not running', { retryable: true });
  return service;
}

const subscribe: Handler = async (params, ctx, call) => {
  const key = ctx.keys.check(params.key, 'key');
  const agentId = optionalString(params, 'agentId', { maxLength: 128 });
  optionalString(params, 'subscriptionId', { maxLength: 128 });
  const unsupported = unsupportedSubscribeField(params);
  if (unsupported) throw invalidRequest(`${unsupported} is not supported by the Hermes sidecar`);
  if (!call.connection) throw invalidRequest('a subscription belongs to a client connection');
  if ((agentId && agentId !== ctx.agentId) || !ctx.keys.owns(key)) return { subscribed: false, key };
  return serviceOf(ctx).subscribe(call.connection, key);
};

const unsubscribe: Handler = (params, ctx, call) => {
  const key = ctx.keys.check(params.key, 'key');
  optionalString(params, 'agentId', { maxLength: 128 });
  optionalString(params, 'subscriptionId', { maxLength: 128 });
  if (!call.connection) throw invalidRequest('a subscription belongs to a client connection');
  const service = services.get(ctx);
  return { unsubscribed: service ? service.unsubscribe(call.connection, key) : false, key };
};

export const group = defineGroup({
  name: 'events',
  settings,
  handlers: {
    'sessions.messages.subscribe': subscribe,
    'sessions.messages.unsubscribe': unsubscribe,
  },
  events: ['session.message', 'sessions.changed'],
  enabled: (ctx) => ctx.settings.get(settings).enabled,
  attach: (ctx) => {
    const { pollMs, listPollMs } = ctx.settings.get(settings);
    const service = new SessionEvents(ctx, { pollMs, listPollMs });
    services.set(ctx, service);
    service.start();
    return async () => {
      services.delete(ctx);
      await service.close();
    };
  },
});
