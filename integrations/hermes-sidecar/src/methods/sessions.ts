/**
 * Sessions: `sessions.list` (HS-00). The lifecycle methods (`sessions.create`, `.delete`,
 * `.reset`, `.patch`, `.get`, `.send`, compression rotation as `windowReset`) are HS-01's and go
 * in this file.
 *
 * The list holds `agent:<agentId>:main` (the default conversation, made in Hermes on its first
 * send) and every Hermes session Hermes lists (up to 200, newest activity first, hidden, archived
 * and delegate children left out), each under a stable key (core/sessionDirectory.ts). There is no
 * subagent tree in v1: a `spawnedBy` list is empty.
 */
import type { HermesSession } from '../hermes/types.js';
import { optionalInteger, optionalString } from '../protocol/params.js';
import { defineGroup, type Handler, type SidecarContext } from './context.js';

const DEFAULT_LIMIT = 200;

function ms(seconds: number | null | undefined): number | undefined {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : undefined;
}

/** Hermes reports a model as `provider/model` or bare; Nerve wants the bare id and the provider. */
function splitModel(model: string | null | undefined): { model?: string; modelProvider?: string } {
  if (typeof model !== 'string' || !model) return {};
  const slash = model.indexOf('/');
  return slash > 0 ? { model: model.slice(slash + 1), modelProvider: model.slice(0, slash) } : { model };
}

function row(ctx: SidecarContext, key: string, session: HermesSession | null, fallbackUpdatedAt: number): Record<string, unknown> {
  const isMain = ctx.keys.isMain(key);
  const title = session?.title?.trim() || null;
  const updatedAt = ms(session?.last_active) ?? ms(session?.started_at) ?? fallbackUpdatedAt;
  const running = ctx.runs.isBusy(key);
  const input = session?.input_tokens ?? undefined;
  const output = session?.output_tokens ?? undefined;
  return {
    key,
    sessionKey: key,
    agentId: ctx.agentId,
    kind: 'direct',
    label: isMain ? 'Hermes' : title ?? 'Hermes session',
    displayName: title ?? (isMain ? 'Hermes' : session?.preview?.slice(0, 80) || 'Hermes session'),
    updatedAt,
    lastActivityAt: updatedAt,
    ...(ms(session?.started_at) ? { startedAt: ms(session?.started_at) } : {}),
    ...(session ? { sessionId: session.id } : {}),
    ...splitModel(session?.model),
    ...(typeof input === 'number' ? { inputTokens: input } : {}),
    ...(typeof output === 'number' ? { outputTokens: output } : {}),
    // No `totalTokens`: Nerve reads it as how full the context is (src/App.tsx status bar, the
    // session list, the Desk), and Hermes' counts are totals over the whole session. Hermes reports
    // no context fill, so there is none to send.
    ...(session?.source ? { channel: session.source } : {}),
    hasActiveRun: running,
    ...(running ? { status: 'running' } : {}),
    agentRuntime: { id: 'hermes', source: 'hermes-sidecar' },
    // Model and harness changes arrive with HS-01/HS-02 (sessions.patch is not implemented yet)
    modelSelectionLocked: true,
    runtimeSelectionLocked: true,
  };
}

const list: Handler = async (params, ctx) => {
  const ts = Date.now();
  const limit = optionalInteger(params, 'limit', { min: 1 }) ?? DEFAULT_LIMIT;
  const spawnedBy = optionalString(params, 'spawnedBy', { maxLength: 512 });
  const agentId = optionalString(params, 'agentId', { maxLength: 128 });
  const activeMinutes = optionalInteger(params, 'activeMinutes', { min: 1 });
  if (spawnedBy || (agentId && agentId !== ctx.agentId)) return { ts, count: 0, sessions: [] };

  const hermesSessions = await ctx.directory.listHermes();
  const mainEntry = ctx.state.session(ctx.keys.mainKey);
  const mainSession = mainEntry?.sessionId
    ? hermesSessions.find((s) => s.id === mainEntry.sessionId || (s._lineage_root_id ?? s.id) === mainEntry.lineageRootId) ?? null
    : null;
  const rows = [row(ctx, ctx.keys.mainKey, mainSession, ctx.startedAt)];
  for (const session of hermesSessions) {
    if (session === mainSession) continue;
    const key = ctx.directory.keyFor(session);
    if (key === ctx.keys.mainKey) continue;
    rows.push(row(ctx, key, session, ctx.startedAt));
  }
  const since = activeMinutes ? ts - activeMinutes * 60_000 : null;
  const sessions = rows
    .filter((r) => since === null || (r.updatedAt as number) >= since || r.key === ctx.keys.mainKey)
    .slice(0, limit);
  return { ts, count: sessions.length, sessions };
};

export const group = defineGroup({
  name: 'sessions',
  handlers: {
    'sessions.list': list,
  },
});
