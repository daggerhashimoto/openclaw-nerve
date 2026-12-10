/**
 * The pure parts of the approvals group (HS-04): reading Hermes' prompts as captured, the decision
 * mapping, the entries Nerve reads, the persisted record, and the errors a late answer gets.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  allowedDecisions,
  approvalId,
  choiceFor,
  goneError,
  LIMITS,
  listEntry,
  parseApprovalPrompt,
  parsePending,
  type PendingApproval,
} from '../../src/methods/approvals.js';
import { expectValidPayload } from '../helpers/schema.js';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');

/** The `data:` payloads of a captured SSE fixture. */
function sseEvents(name: string): Array<Record<string, unknown>> {
  return readFileSync(path.join(fixtures, name), 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

function capture(name: string): { request: { body: unknown }; response: { status: number; body: Record<string, unknown> } } {
  return JSON.parse(readFileSync(path.join(fixtures, name), 'utf8'));
}

const requestEvent = sseEvents('hs-04-approvals-once.sse').find((e) => e.event === 'approval.request')!;

function pending(overrides: Partial<PendingApproval> = {}): PendingApproval {
  const hermesRunId = overrides.hermesRunId ?? 'run_da25312ec42a4d5e8611345fa1eaf905';
  const promptId = overrides.promptId ?? '1947ea279ab64f72b6ae216b03496f97';
  return {
    id: approvalId(hermesRunId, promptId),
    runId: 'nerve-run-1',
    hermesRunId,
    sessionKey: 'agent:hermes:main',
    promptId,
    generation: 1,
    command: 'rm -r hsr0-appr-once',
    description: 'recursive delete',
    choices: ['once', 'deny', 'session', 'always'],
    createdAtMs: 1_796_851_313_621,
    expiresAtMs: null,
    toolCallIds: ['call_c9d94a04301348b78520892f'],
    ...overrides,
  };
}

describe('parseApprovalPrompt', () => {
  it('reads the captured approval.request event', () => {
    expect(parseApprovalPrompt(requestEvent)).toEqual({
      promptId: '1947ea279ab64f72b6ae216b03496f97',
      generation: 1,
      command: 'rm -r hsr0-appr-once',
      description: 'recursive delete',
      choices: ['once', 'deny', 'session', 'always'],
      timeoutS: null,
    });
  });

  it('reads the captured pending_controls entry the same way', () => {
    const [entry] = capture('hs-04-approvals-once-run-waiting.json').response.body.pending_controls as unknown[];
    expect(parseApprovalPrompt(entry)).toEqual(parseApprovalPrompt(requestEvent));
  });

  it('takes the request id from prompt_id, never from a request_id the event does not have', () => {
    // test/fixtures/hs-04-approvals-error-null-request-id.json: request_id null is 409 approval_not_pending
    expect(capture('hs-04-approvals-error-null-request-id.json').response.status).toBe(409);
    expect(requestEvent).not.toHaveProperty('request_id');
    expect(parseApprovalPrompt({ ...requestEvent, prompt_id: undefined, request_id: 'x' })).toBeNull();
  });

  it('refuses what is not an approval prompt or is malformed', () => {
    for (const bad of [
      null, 'x', [], {},
      { ...requestEvent, kind: 'clarify' },
      { ...requestEvent, prompt_id: '' },
      { ...requestEvent, prompt_id: 'has space' },
      { ...requestEvent, prompt_id: 'x'.repeat(LIMITS.maxIdChars + 1) },
      { ...requestEvent, execution_generation: '1' },
      { ...requestEvent, execution_generation: 1.5 },
      { ...requestEvent, execution_generation: -1 },
    ]) expect(parseApprovalPrompt(bad)).toBeNull();
  });

  it('keeps only choices Hermes knows, in its order, and falls back to once and deny', () => {
    expect(parseApprovalPrompt({ ...requestEvent, choices: ['always', 'nope', 'deny', 'once', 'once'] })?.choices).toEqual(['once', 'deny', 'always']);
    expect(parseApprovalPrompt({ ...requestEvent, choices: undefined })?.choices).toEqual(['once', 'deny']);
    expect(parseApprovalPrompt({ ...requestEvent, choices: ['bogus'] })?.choices).toEqual(['once', 'deny']);
  });

  it('caps a long command and says it was cut; a prompt without a command shows its description', () => {
    const long = parseApprovalPrompt({ ...requestEvent, command: 'x'.repeat(LIMITS.maxCommandChars + 10) })!;
    expect(long.command.startsWith('x'.repeat(LIMITS.maxCommandChars))).toBe(true);
    expect(long.command).toMatch(/10 more characters not shown\)$/);
    expect(parseApprovalPrompt({ ...requestEvent, command: '' })?.command).toBe('recursive delete');
    expect(parseApprovalPrompt({ ...requestEvent, command: undefined, description: undefined })?.command).toMatch(/no command text/);
  });

  it('reads a timeout only when Hermes sends a plausible one', () => {
    expect(parseApprovalPrompt({ ...requestEvent, timeout_s: 300 })?.timeoutS).toBe(300);
    for (const bad of [0, -5, 'x', Number.NaN, 10 * 86_400]) expect(parseApprovalPrompt({ ...requestEvent, timeout_s: bad })?.timeoutS).toBeNull();
  });
});

describe('decisions', () => {
  it('maps allow-once to once and deny to deny, whatever the setting', () => {
    for (const mode of ['session', 'always', 'off'] as const) {
      expect(choiceFor('allow-once', mode)).toBe('once');
      expect(choiceFor('deny', mode)).toBe('deny');
    }
  });

  it('maps allow-always to session by default, to always only when set, and to nothing when off', () => {
    expect(choiceFor('allow-always', 'session')).toBe('session');
    expect(choiceFor('allow-always', 'always')).toBe('always');
    expect(choiceFor('allow-always', 'off')).toBeNull();
  });

  it('offers a decision only when Hermes offers its choice, and always offers deny', () => {
    const all = ['once', 'deny', 'session', 'always'] as const;
    expect(allowedDecisions([...all], 'session')).toEqual(['allow-once', 'allow-always', 'deny']);
    expect(allowedDecisions([...all], 'off')).toEqual(['allow-once', 'deny']);
    // smart-denied or edit prompts (session_pending_controls.py:23-35)
    expect(allowedDecisions(['once', 'deny'], 'session')).toEqual(['allow-once', 'deny']);
    expect(allowedDecisions(['once', 'deny'], 'always')).toEqual(['allow-once', 'deny']);
    // allow_session false, allow_permanent true: Nerve's always is not silently made permanent
    expect(allowedDecisions(['once', 'deny', 'always'], 'session')).toEqual(['allow-once', 'deny']);
    expect(allowedDecisions(['once', 'deny', 'always'], 'always')).toEqual(['allow-once', 'allow-always', 'deny']);
    expect(allowedDecisions(['once', 'deny', 'session'], 'always')).toEqual(['allow-once', 'deny']);
  });
});

describe('listEntry', () => {
  it('is what Nerve reads, and validates against the published schema', () => {
    const entry = listEntry(pending(), 'hermes', 'session');
    expect(entry).toEqual({
      id: pending().id,
      approvalKind: 'exec',
      createdAtMs: 1_796_851_313_621,
      request: {
        command: 'rm -r hsr0-appr-once',
        warningText: 'recursive delete',
        agentId: 'hermes',
        sessionKey: 'agent:hermes:main',
        runId: 'nerve-run-1',
        allowedDecisions: ['allow-once', 'allow-always', 'deny'],
      },
    });
    const { allowedDecisions: allowed, ...request } = entry.request as Record<string, unknown>;
    expectValidPayload('hs-04', 'ExecApprovalRequestParams', request);
    expectValidPayload('hs-04', 'ExecApprovalPresentation', { kind: 'exec', commandText: 'rm -r hsr0-appr-once', warningText: 'recursive delete', agentId: 'hermes', allowedDecisions: allowed });
  });

  it('marks allow-always unavailable when it is not offered, and carries an expiry Hermes gave', () => {
    const entry = listEntry(pending({ choices: ['once', 'deny'], expiresAtMs: 1_796_851_613_621, description: null }), 'hermes', 'session');
    expect(entry.expiresAtMs).toBe(1_796_851_613_621);
    expect(entry.request).toMatchObject({ allowedDecisions: ['allow-once', 'deny'], unavailableDecisions: ['allow-always'] });
    expect(entry.request).not.toHaveProperty('warningText');
    const { allowedDecisions: allowed, ...request } = entry.request as Record<string, unknown>;
    expectValidPayload('hs-04', 'ExecApprovalRequestParams', request);
    expectValidPayload('hs-04', 'ExecApprovalPresentation', { kind: 'exec', commandText: 'rm -r hsr0-appr-once', allowedDecisions: allowed });
  });
});

describe('parsePending', () => {
  it('round-trips a record through JSON', () => {
    expect(parsePending(JSON.parse(JSON.stringify(pending())))).toEqual(pending());
  });

  it('drops a record that does not hold together', () => {
    const good = pending() as unknown as Record<string, unknown>;
    for (const bad of [
      null, [], 'x',
      { ...good, id: 'hermes-0000' },
      { ...good, promptId: 'other' },
      { ...good, generation: '1' },
      { ...good, command: '' },
      { ...good, sessionKey: '' },
      { ...good, createdAtMs: -1 },
    ]) expect(parsePending(bad)).toBeNull();
    expect(parsePending({ ...good, choices: ['bogus'], toolCallIds: [1, 'call_x'] })).toMatchObject({ choices: ['once', 'deny'], toolCallIds: ['call_x'] });
  });
});

describe('ids and errors', () => {
  it('derives a stable id per run and prompt', () => {
    expect(approvalId('run_a', 'p')).toBe(approvalId('run_a', 'p'));
    expect(approvalId('run_a', 'p')).not.toBe(approvalId('run_b', 'p'));
    expect(approvalId('run_a', 'p')).toMatch(/^hermes-[0-9a-f]{32}$/);
  });

  it('tells a late answer why, with OpenClaw\'s wording first', () => {
    expect(goneError(null).message).toBe('approval expired or not found');
    expect(goneError('answered', 'deny').message).toBe('approval already resolved (deny)');
    for (const reason of ['settled', 'tool-ended', 'run-ended', 'stale', 'not-pending', 'expired', 'evicted'] as const) {
      const err = goneError(reason);
      expect(err.code).toBe('INVALID_REQUEST');
      expect(err.message).toMatch(/^approval expired or not found: \S/);
      // Nerve takes these messages for "unsupported" and turns the source off: none may look like it
      expect(err.message).not.toMatch(/unknown method|method not found|does not support|missing scope|not authorized|unauthorized|forbidden/i);
    }
  });
});
