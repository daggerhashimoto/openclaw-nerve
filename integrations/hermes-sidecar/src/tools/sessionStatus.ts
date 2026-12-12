/**
 * `session_status`: a session's status card, and optionally a new model for it, as OpenClaw
 * 2026.12.2's tool answers (`createSessionStatusTool`): the card as text, and `{ok, sessionKey,
 * agentId, changedModel, statusText, model?, modelProvider?, modelOverride?}` as details.
 *
 * - The card comes from the session's `sessions.list` row: its model, effort, run state and token
 *   counts, and the Hermes version. Nothing the row does not say is shown. A model Hermes did not
 *   report reads "Default model: not reported by Hermes", never a made-up name.
 * - With `model`, the tool sets the session's model with `sessions.patch`, as OpenClaw's does.
 *   `default` (or an empty string) goes back to Hermes' configured model. Without a
 *   `sessions.patch` on this sidecar the change is refused (400), not dropped.
 *
 * Nerve calls it with `{}` for a model and effort it cannot find in `sessions_list` (it reads
 * top-level `model` and `thinking`, which neither OpenClaw nor the sidecar puts there), and with
 * `{model, sessionKey}` to change a model over HTTP when `sessions.patch` over the WebSocket failed
 * (server/routes/gateway.ts session-patch). There it reads `details.changedModel`, and when it is
 * false, the model from the card's `Model: <ref>` line.
 *
 * `changesSince` and `capabilities` are not supported: refused by name.
 */
import { MAX_SESSION_KEY_LENGTH } from '../mapping/sessionKeys.js';
import type { SidecarContext } from '../methods/context.js';
import { MethodError } from '../protocol/frames.js';
import type { ToolHandler } from './invoke.js';
import { listRows, modelRefOf, num, refuseArgs, runStatusOf, shown, str, stringArg, targetKey, textResult, ToolInputError, type Row } from './results.js';

const MAX_MODEL_LENGTH = 256;

/** Text from a row on one line of the card, short. */
function oneLine(value: string, max = 200): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** The status card: one fact a line, from the row only. */
export function statusCard(ctx: SidecarContext, key: string, row: Row, includeHistory = true): string {
  const lines: string[] = [];
  const sessionId = str(row, 'sessionId');
  lines.push(`Session: ${key}${sessionId ? ` (Hermes session ${oneLine(sessionId, 128)})` : ''}`);
  const selected = modelRefOf(row);
  const model = selected ?? (includeHistory ? str(row, 'recordedModel') : undefined);
  // Nerve reads the model from `Model: <ref>`; an unknown model must not look like one
  lines.push(model ? `Model: ${oneLine(model, 256)}` : 'Default model: not reported by Hermes');
  if (model && !selected) lines.push('This model is from the session history. The next turn uses the configured default.');
  const thinking = str(row, 'thinkingLevel') ?? str(row, 'thinking');
  if (thinking) lines.push(`Thinking: ${oneLine(thinking, 32)}`);
  const status = runStatusOf(row);
  if (status) {
    const error = status === 'failed' || status === 'timeout' || status === 'interrupted' ? str(row, 'error') ?? str(row, 'lastRunError') : undefined;
    lines.push(status === 'running' || status === 'queued' ? `Run: ${status}` : `Last run: ${status}${error ? ` (${oneLine(error)})` : ''}`);
  }
  const input = num(row, 'inputTokens');
  const output = num(row, 'outputTokens');
  if (input !== undefined && output !== undefined) lines.push(`Tokens: ${input} in, ${output} out`);
  else if (num(row, 'totalTokens') !== undefined) lines.push(`Tokens: ${num(row, 'totalTokens')}`);
  lines.push(`Runtime: Hermes Agent ${ctx.hermesVersion() ?? '(version not known yet)'} through nerve-hermes-sidecar`);
  return lines.join('\n');
}

/** The model a call asks for: a reference, or null for Hermes' configured default. */
export function requestedModel(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new ToolInputError('model must be a string');
  const model = value.trim();
  if (model === '' || model.toLowerCase() === 'default') return null;
  if (model.length > MAX_MODEL_LENGTH) throw new ToolInputError(`model is longer than ${MAX_MODEL_LENGTH} characters`);
  return model;
}

async function rowOf(ctx: SidecarContext, key: string): Promise<Row | null> {
  return (await listRows(ctx, { limit: 1_000 })).find((row) => row.key === key) ?? null;
}

function entryOf(answer: unknown, key: string): Row | null {
  const entry = (answer as { entry?: unknown } | null)?.entry;
  return entry && typeof entry === 'object' && !Array.isArray(entry) && (entry as Row).key === key ? entry as Row : null;
}

export const sessionStatus: ToolHandler = async (args, ctx, call) => {
  refuseArgs('session_status', args, ['changesSince', 'capabilities'], (name, value) => name === 'capabilities' && value === false);
  const requested = stringArg(args, 'sessionKey', { maxLength: MAX_SESSION_KEY_LENGTH });
  const key = targetKey(ctx, requested ?? call.sessionKey, call.sessionKey);
  if (!ctx.keys.owns(key)) throw new ToolInputError(`Unknown sessionKey: ${shown(key)}`);
  const model = requestedModel(args.model);

  const before = await rowOf(ctx, key);
  let row = before;
  let changedModel = false;
  if (model !== undefined) {
    let answer: unknown;
    try {
      answer = await ctx.invoke('sessions.patch', { key, model });
    } catch (err) {
      if (err instanceof MethodError && err.message === 'unknown method: sessions.patch') {
        throw new ToolInputError('session_status: this sidecar cannot change a session\'s model (it offers no sessions.patch)');
      }
      throw err;
    }
    row = entryOf(answer, key) ?? await rowOf(ctx, key) ?? before;
    changedModel = modelRefOf(row) !== modelRefOf(before);
  }
  if (!row) throw new ToolInputError(`Unknown sessionKey: ${shown(key)}`);

  const statusText = statusCard(ctx, key, row, model === undefined);
  const chosen = modelRefOf(row);
  return textResult(statusText, {
    ok: true,
    sessionKey: key,
    agentId: ctx.agentId,
    changedModel,
    statusText,
    ...(model !== undefined ? {
      ...(str(row, 'model') ? { model: str(row, 'model') } : {}),
      ...(str(row, 'model') && str(row, 'modelProvider') ? { modelProvider: str(row, 'modelProvider') } : {}),
      modelOverride: model === null ? null : chosen ?? model,
    } : {}),
  });
};
