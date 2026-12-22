import type { GatewayEvent } from '@/types';

/**
 * The frames of a run whose model provider fails, in the order an OpenClaw 2026.12 gateway sent them:
 * each status goes out twice (chat first, then agent), a wait is announced the same way, and an empty
 * text frame clears the preview just before the next attempt.
 */
export function failingRun(sessionKey: string, chatRunId: string, agentRunId = chatRunId) {
  let seq = 0;
  const chat = (payload: Record<string, unknown>): GatewayEvent => ({ type: 'event', event: 'chat', payload: { runId: chatRunId, sessionKey, seq: ++seq, ...payload } });
  const agent = (stream: string, data: Record<string, unknown>): GatewayEvent => ({ type: 'event', event: 'agent', payload: { runId: agentRunId, sessionKey, seq, stream, data } });
  const status = (phase: string) => [chat({ state: 'status', phase }), agent('run_status', { phase })];
  const retrying = (n: number, delayMs: number, reason = 'server_error') => {
    const retryAt = Date.now() + delayMs;
    return {
      phase: 'retrying', message: `Provider temporarily unavailable. Retrying in ${Math.ceil(delayMs / 1000)}s (${n}/8).`,
      retryAttempt: n, maxRetries: 8, delayMs, retryAt, attempt: n + 1, maxAttempts: 9, reason,
    };
  };
  return {
    /** An attempt begins and the model is asked. */
    attempt: () => [
      ...status('preparing_context'), agent('lifecycle', { phase: 'start', startedAt: Date.now() }),
      ...status('starting_model'), agent('lifecycle', { phase: 'model', provider: 'stub', model: 'steady' }),
    ],
    /** It failed, and the gateway waits. */
    wait: (n: number, delayMs: number) => {
      const data = retrying(n, delayMs);
      return [
        agent('lifecycle', { phase: 'finishing', error: 'The AI service is having trouble.', aborted: false }),
        chat({ state: 'status', phase: 'starting_model', retry: { attempt: data.attempt, maxAttempts: 9, reason: data.reason, retryAt: data.retryAt } }),
        agent('run_status', data),
      ];
    },
    /** The preview is cleared before the next attempt: text, and none of it. */
    clear: () => agent('assistant', { itemId: 'i:1', text: '', delta: '', replace: true }),
    write: (text: string) => [agent('assistant', { delta: text }), chat({ state: 'delta', deltaText: text })],
    snapshotEvent: (n: number, delayMs: number) => ({ stream: 'run_status', ts: Date.now(), data: retrying(n, delayMs) }),
    fail: (errorMessage: string) => [agent('lifecycle', { phase: 'error', error: errorMessage, endedAt: Date.now() }), chat({ state: 'error', errorMessage })],
    final: (text: string) => [chat({ state: 'final', message: { role: 'assistant', content: [{ type: 'text', text }], timestamp: Date.now() } })],
    abort: () => [chat({ state: 'aborted', stopReason: 'aborted' })],
  };
}
