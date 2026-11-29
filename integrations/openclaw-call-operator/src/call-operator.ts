/**
 * `call_operator` core: ring the operator through Nerve and report the outcome.
 *
 * No OpenClaw imports here, so the request/response logic is testable with a
 * mocked fetch. The plugin entry (index.ts) binds it to the trusted tool
 * context: the calling agent's session key comes from the host, never from
 * the model's arguments.
 */

export type CallUrgency = 'normal' | 'critical';

export type CallOutcome =
  | 'answered'
  | 'declined'
  | 'missed'
  | 'cancelled'
  | 'expired'
  | 'not_placed';

export type NotPlacedCode = 'busy' | 'rate_limited' | 'quiet_hours';

export interface CallOperatorParams {
  reason: string;
  urgency?: CallUrgency;
}

export interface CallOperatorContext {
  agentId?: string;
  sessionKey?: string;
}

export interface CallOperatorConfig {
  /** Nerve origin reachable from the Gateway, e.g. http://127.0.0.1:3080. */
  nerveUrl: string;
  /** NERVE_CALLS_TOKEN from the Nerve server's environment. */
  token: string;
}

/**
 * Tool result details. `outcome` (not `status`) carries the call result and
 * `ok` is always true for a call that was handled: OpenClaw grades a
 * top-level `status` such as `cancelled` as a failed tool call.
 */
export interface CallOperatorResult {
  ok: true;
  outcome: CallOutcome;
  callId?: string;
  code?: NotPlacedCode;
  retryAfterSeconds?: number;
  message: string;
}

export interface CallOperatorDeps {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Called once when the request is ringing. */
  onRinging?: (callId: string) => void;
  /** Long-poll slice; the server caps each wait at 55 s. */
  pollWaitMs?: number;
  /** Delay before retrying a failed poll. */
  retryDelayMs?: number;
  /**
   * Local wait budget in ms, measured on this host's clock. Defaults to the
   * ring window plus a grace period, capped below the tool timeout.
   */
  maxWaitMs?: number;
}

export const DEFAULT_NERVE_URL = 'http://127.0.0.1:3080';
/** Longest ring window Nerve allows (120 s) plus polling slack. */
export const TOOL_TIMEOUT_MS = 180_000;
const RESOLVE_GRACE_MS = 15_000;
/** Extra time a poll may take past its own wait before it is abandoned. */
const POLL_SLACK_MS = 2_000;
const DEFAULT_RING_MS = 45_000;
const MAX_REASON_CHARS = 500;
const AUTH_ERROR_MESSAGE = 'Nerve rejected the calls token. Check that the plugin token matches NERVE_CALLS_TOKEN on the Nerve server.';

/** A poll failure that retrying cannot fix: it is reported to the caller instead of retried. */
class PollFailure extends Error {}

export const CALL_OPERATOR_DESCRIPTION = [
  'Ring the operator (your human) for a live voice call in Nerve.',
  'Only call when talking is genuinely better than a message: a decision that is blocking urgent work,',
  'something time-sensitive the operator must hear now, or a nuanced discussion that would take many messages.',
  'For anything else, send a normal message instead.',
  'The phone rings for about 45 seconds; this tool waits and returns the outcome:',
  'answered, declined, missed, cancelled, expired or not_placed (busy, quiet hours or rate limited).',
  'If answered, the operator is joining a live voice call with you in this session that opens with your reason:',
  'end your turn with one short line and let the call do the talking.',
  'If declined, missed or not placed, send the essentials as a concise message and do not call again right away.',
].join(' ');

const OUTCOME_MESSAGES: Record<Exclude<CallOutcome, 'not_placed'>, string> = {
  answered: 'The operator answered. A live voice call with you is starting in this session and opens with your reason. '
    + 'End this turn now with one short line (for example "Calling you now."). Do not send the details as a message; '
    + 'the voice call will consult you for anything it needs.',
  declined: 'The operator declined the call. Do not call again about this; send the essentials as a concise message instead.',
  missed: 'The operator did not pick up. Send the essentials as a concise message instead; call again only if it becomes truly urgent.',
  cancelled: 'The call was cancelled before anyone answered. Send a message if the operator still needs to know.',
  expired: 'The call could not finish ringing because Nerve restarted. Send the essentials as a message instead.',
};

const NOT_PLACED_MESSAGES: Record<NotPlacedCode, string> = {
  busy: 'The call was not placed: the operator already has a call ringing. Send a message instead.',
  quiet_hours: 'The call was not placed: it is the operator\'s quiet hours. Send a message instead; '
    + 'use urgency "critical" only for a real emergency that justifies waking them.',
  rate_limited: 'The call was not placed: you have called too often in the last hour. Send a message instead.',
};

interface NerveCallRequest {
  id: string;
  state: string;
  createdAt?: number;
  ringUntil?: number;
}

/** Read plugin config, falling back to the Gateway process environment. */
export function resolvePluginConfig(
  config: { nerveUrl?: string; token?: string } | undefined,
  env: Record<string, string | undefined>,
): CallOperatorConfig {
  const nerveUrl = (config?.nerveUrl || env.NERVE_URL || DEFAULT_NERVE_URL).trim().replace(/\/+$/, '');
  const token = (config?.token || env.NERVE_CALLS_TOKEN || '').trim();
  return { nerveUrl, token };
}

/** Subagent sessions do not get the tool; their parent can call instead. */
export function isSubagentSessionKey(sessionKey: string | undefined): boolean {
  return Boolean(sessionKey && /:subagent:/.test(sessionKey));
}

/** The agent-prefixed key Nerve opens the call in, from the trusted tool context. */
export function resolveCallerSessionKey(context: CallOperatorContext): { agentId: string; sessionKey: string } {
  const sessionKey = context.sessionKey?.trim();
  const prefixed = sessionKey ? /^agent:([^:\s]{1,64}):\S{1,200}$/.exec(sessionKey) : null;
  if (prefixed && sessionKey) return { agentId: prefixed[1], sessionKey };
  const agentId = context.agentId?.trim();
  if (agentId && /^[^:\s]{1,64}$/.test(agentId)) {
    const rest = sessionKey && /^\S{1,200}$/.test(sessionKey) ? sessionKey : 'main';
    return { agentId, sessionKey: `agent:${agentId}:${rest}` };
  }
  throw new Error('call_operator can only run inside an agent session.');
}

function abortError(signal: AbortSignal | undefined): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('The call was aborted.');
  error.name = 'AbortError';
  return error;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const body = await response.json();
    return body && typeof body === 'object' ? body as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function errorText(body: Record<string, unknown>, fallback: string): string {
  return typeof body.error === 'string' && body.error.trim() ? body.error.trim() : fallback;
}

function toOutcome(state: string): Exclude<CallOutcome, 'not_placed'> | null {
  switch (state) {
    case 'answered':
    case 'declined':
    case 'missed':
    case 'cancelled':
    case 'expired':
      return state;
    default:
      return null;
  }
}

function resolved(outcome: Exclude<CallOutcome, 'not_placed'>, callId: string): CallOperatorResult {
  return { ok: true, outcome, callId, message: OUTCOME_MESSAGES[outcome] };
}

/** One line the model reads; the full result stays in `details`. */
export function formatOutcomeText(result: CallOperatorResult): string {
  return `Call outcome: ${result.outcome}${result.code ? ` (${result.code})` : ''}. ${result.message}`;
}

/**
 * Place the call, wait while it rings, and return how it ended. Throws for
 * configuration, auth and transport failures; returns `not_placed` for a
 * policy refusal. Aborting the tool call hangs up a ringing request.
 */
export async function placeOperatorCall(
  params: CallOperatorParams,
  context: CallOperatorContext,
  config: CallOperatorConfig,
  deps: CallOperatorDeps = {},
): Promise<CallOperatorResult> {
  const fetchImpl = deps.fetch ?? fetch;
  const { signal } = deps;
  const pollWaitMs = deps.pollWaitMs ?? 25_000;
  const retryDelayMs = deps.retryDelayMs ?? 2_000;

  if (!config.token) {
    throw new Error('call_operator is not configured: set the plugin "token" (or NERVE_CALLS_TOKEN) to Nerve\'s NERVE_CALLS_TOKEN.');
  }
  const reason = (params.reason ?? '').trim().slice(0, MAX_REASON_CHARS);
  if (!reason) throw new Error('call_operator needs a reason the operator can read before answering.');
  const urgency: CallUrgency = params.urgency === 'critical' ? 'critical' : 'normal';
  const caller = resolveCallerSessionKey(context);

  const base = config.nerveUrl.replace(/\/+$/, '');
  const headers = { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' };

  signal?.throwIfAborted();
  const createResponse = await fetchImpl(`${base}/api/calls`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ sessionKey: caller.sessionKey, agentId: caller.agentId, reason, urgency }),
    signal,
  });
  const created = await readJson(createResponse);

  if (createResponse.status === 409 || createResponse.status === 429) {
    const code = created.code === 'busy' || created.code === 'quiet_hours' || created.code === 'rate_limited'
      ? created.code
      : createResponse.status === 429 ? 'rate_limited' : 'busy';
    const retryAfter = Number(created.retryAfterSeconds);
    return {
      ok: true,
      outcome: 'not_placed',
      code,
      ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}),
      message: NOT_PLACED_MESSAGES[code],
    };
  }
  if (createResponse.status === 401 || createResponse.status === 403) {
    throw new Error(AUTH_ERROR_MESSAGE);
  }
  if (!createResponse.ok) {
    throw new Error(`Nerve could not place the call (${createResponse.status}): ${errorText(created, 'unknown error')}`);
  }

  const request = created.request as NerveCallRequest | undefined;
  if (!request?.id) throw new Error('Nerve did not return a call id.');
  const callId = request.id;
  deps.onRinging?.(callId);

  // The ring window is the difference of two Nerve timestamps, so a Gateway
  // clock that is ahead of or behind Nerve's cannot shorten or stretch it.
  // Nerve enforces `ringUntil` itself; this is only the tool's local budget.
  const ringMs = typeof request.ringUntil === 'number' && typeof request.createdAt === 'number'
    && request.ringUntil > request.createdAt
    ? request.ringUntil - request.createdAt
    : DEFAULT_RING_MS;
  const budgetMs = Math.max(0, Math.min(deps.maxWaitMs ?? ringMs + RESOLVE_GRACE_MS, TOOL_TIMEOUT_MS - 5_000));
  const deadline = Date.now() + budgetMs;

  /**
   * Hang up a request that is still ringing. When Nerve says it was no longer
   * ringing (409), it also says how it ended: that is the outcome, not a guess.
   */
  const hangUp = async (): Promise<Exclude<CallOutcome, 'not_placed'> | null> => {
    try {
      const response = await fetchImpl(`${base}/api/calls/${encodeURIComponent(callId)}/cancel`, {
        method: 'POST',
        headers,
        body: '{}',
        signal: AbortSignal.timeout(5_000),
      });
      if (response.status === 409) {
        const body = await readJson(response);
        return toOutcome((body.request as NerveCallRequest | undefined)?.state ?? '');
      }
    } catch {
      // Best effort: the ring window ends the request anyway.
    }
    return null;
  };

  try {
    const immediate = toOutcome(request.state);
    if (immediate) return resolved(immediate, callId);

    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      const remainingMs = Math.max(0, deadline - Date.now());
      const waitMs = Math.min(pollWaitMs, remainingMs);
      const startedAt = Date.now();
      // Bound the request and its body read by the remaining budget, so a hung
      // connection cannot keep the loop from reaching its own timeout.
      const pollTimeout = AbortSignal.timeout(remainingMs + POLL_SLACK_MS);
      const pollSignal = signal ? AbortSignal.any([signal, pollTimeout]) : pollTimeout;
      try {
        const response = await fetchImpl(
          `${base}/api/calls/${encodeURIComponent(callId)}?waitMs=${waitMs}`,
          { method: 'GET', headers, signal: pollSignal },
        );
        if (response.status === 401 || response.status === 403) {
          // Retrying with the same token cannot succeed, and "missed" would be a lie.
          throw new PollFailure(AUTH_ERROR_MESSAGE);
        }
        if (response.status === 404) {
          throw new PollFailure('Nerve no longer knows this call.');
        }
        if (response.ok) {
          const body = await readJson(response);
          const state = (body.request as NerveCallRequest | undefined)?.state ?? '';
          const outcome = toOutcome(state);
          if (outcome) return resolved(outcome, callId);
          // A server that answered early without waiting must not be hammered.
          const elapsed = Date.now() - startedAt;
          if (elapsed < 1_000) await sleep(Math.min(1_000 - elapsed, Math.max(0, deadline - Date.now())), signal);
          continue;
        }
      } catch (error) {
        if (signal?.aborted) throw abortError(signal);
        if (error instanceof PollFailure) throw error;
        // Nerve restarting or a dropped long-poll: retry until the deadline.
      }
      await sleep(Math.min(retryDelayMs, Math.max(0, deadline - Date.now())), signal);
    }

    // Still ringing past the window (Nerve unreachable): hang up and report missed,
    // unless Nerve says the call ended another way in the meantime.
    const settled = await hangUp();
    return resolved(settled ?? 'missed', callId);
  } catch (error) {
    if (signal?.aborted) {
      await hangUp();
      throw abortError(signal);
    }
    throw error;
  }
}
