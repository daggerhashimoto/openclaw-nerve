/**
 * What the gateway says while a model provider fails: it waits, tries again, and names each wait.
 *
 * Each wait arrives twice. The chat `status` frame comes first and holds only numbers (`retry`), then
 * the agent frame (`run_status`, phase `retrying`) brings the gateway's own sentence. A connection
 * that gets only the first still has to say something, so that sentence is rebuilt from the numbers.
 */
import { extractText } from '@/utils/helpers';
import type { ChatEventPayload, GatewayEvent, RunRetry } from '@/types';

const finite = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

/** The wait a run's progress event names: `run_status` data, live or from a run's snapshot. */
export function readRetryStatus(data: unknown): RunRetry | null {
  const status = data as { phase?: unknown; message?: unknown; retryAt?: unknown } | null | undefined;
  if (status?.phase !== 'retrying' || typeof status.message !== 'string' || !status.message.trim()) return null;
  const retryAt = finite(status.retryAt);
  return { message: status.message.trim(), ...(retryAt !== undefined ? { retryAt } : {}) };
}

function fromNumbers(retry: NonNullable<ChatEventPayload['retry']>, now: number): RunRetry {
  const retryAt = finite(retry.retryAt);
  const attempt = finite(retry.attempt);
  const max = finite(retry.maxAttempts);
  const seconds = retryAt === undefined ? '' : ` in ${Math.max(0, Math.ceil((retryAt - now) / 1000))}s`;
  // The gateway counts retries in this sentence and attempts in the frame: the first try is no retry.
  const count = attempt !== undefined && max !== undefined ? ` (${attempt - 1}/${max - 1})` : '';
  const what = retry.reason === 'rate_limit' ? 'Waiting for rate limit. ' : retry.reason === 'output_limit' ? '' : 'Provider temporarily unavailable. ';
  return { message: `${what}Retrying${seconds}${count}.`, rebuilt: true, ...(retryAt !== undefined ? { retryAt } : {}) };
}

/** The wait this frame announces, or null for any other frame. */
export function readRunRetry(event: GatewayEvent, now = Date.now()): RunRetry | null {
  if (event.event === 'agent') {
    const payload = event.payload as { stream?: unknown; data?: unknown } | undefined;
    return payload?.stream === 'run_status' ? readRetryStatus(payload.data) : null;
  }
  if (event.event !== 'chat') return null;
  const payload = event.payload as ChatEventPayload | undefined;
  return payload?.state === 'status' && payload.retry && typeof payload.retry === 'object' ? fromNumbers(payload.retry, now) : null;
}

/** The wait to show once `next` came: the gateway's own sentence stands over one rebuilt for the same wait. */
export function latestRetry(shown: RunRetry | null | undefined, next: RunRetry): RunRetry {
  return shown && shown.retryAt === next.retryAt && (next.rebuilt || shown.message === next.message) ? shown : next;
}

/**
 * Whether a frame carries text and none of it. The gateway clears its preview with one before it asks
 * the model again; nothing is written then, and nothing new came from the model.
 */
export function carriesNoText(event: GatewayEvent): boolean {
  if (event.event === 'agent') {
    const payload = event.payload as { stream?: unknown; data?: { text?: unknown; delta?: unknown } } | undefined;
    const { text, delta } = payload?.data ?? {};
    return payload?.stream === 'assistant' && (typeof text === 'string' || typeof delta === 'string') && !text && !delta;
  }
  if (event.event !== 'chat') return false;
  const payload = event.payload as ChatEventPayload | undefined;
  if (payload?.state !== 'delta') return false;
  return payload.message && typeof payload.message !== 'string' ? !extractText(payload.message) : payload.deltaText === '';
}

function duration(seconds: number): string {
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

/**
 * The gateway's sentence with the time left now in place of the seconds it was written with. `short`
 * keeps only the sentence that holds the time, for a narrow row.
 */
export function retryWords(retry: RunRetry, now: number, short = false): string {
  const parts = retry.message.split(/(?<=\.)\s+/u);
  const message = short ? parts.find((part) => /\b\d+s\b/u.test(part)) ?? retry.message : retry.message;
  if (retry.retryAt === undefined) return message;
  const left = Math.max(0, Math.ceil((retry.retryAt - now) / 1000));
  if (!/\b\d+s\b/u.test(message)) return left > 0 ? `${message} ${duration(left)}` : message;
  return message.replace(/(\bin )?\b\d+s\b/u, (_, lead?: string) => (left === 0 && lead ? 'now' : `${lead ?? ''}${duration(left)}`));
}
