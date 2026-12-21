/**
 * The pure parts of the approvals group: reading Hermes' prompts as captured, the decision
 * mapping, the entries Nerve reads (checked with Nerve's own reader,
 * src/features/attention/execApprovals.ts), the persisted record, and the errors a late answer
 * gets. Then the registry on its own, against a stand-in context: which runs a pass reads, a
 * tool's end, and deadlines.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizeApproval } from '@/features/attention/execApprovals';
import type { RunRef } from '../../src/core/runManager.js';
import type { HermesRunEvent, HermesRunStatus } from '../../src/hermes/types.js';
import { silentLogger } from '../../src/log.js';
import type { SidecarContext } from '../../src/methods/context.js';
import {
  allowedDecisions,
  ApprovalRegistry,
  approvalId,
  choiceFor,
  goneError,
  LIMITS,
  listAnswer,
  listEntry,
  parseApprovalPrompt,
  parsePending,
  warningText,
  type PendingApproval,
  type RegistryOptions,
} from '../../src/methods/approvals.js';
import { HermesError } from '../../src/hermes/http.js';
import { SidecarState } from '../../src/state/store.js';
import { makeTempDir, removeDir } from '../helpers/harness.js';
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

const requestEvent = sseEvents('approvals-once.sse').find((e) => e.event === 'approval.request')!;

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
    const [entry] = capture('approvals-once-run-waiting.json').response.body.pending_controls as unknown[];
    expect(parseApprovalPrompt(entry)).toEqual(parseApprovalPrompt(requestEvent));
  });

  it('takes the request id from prompt_id, never from a request_id the event does not have', () => {
    // test/fixtures/approvals-error-null-request-id.json: request_id null is 409 approval_not_pending
    expect(capture('approvals-error-null-request-id.json').response.status).toBe(409);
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

const SESSION_NOTE = 'recursive delete. Allow always lets commands of this kind ("recursive delete") run without asking for the rest of this Hermes session only.';
const ALWAYS_NOTE = 'recursive delete. Allow always saves commands of this kind ("recursive delete") to Hermes\' permanent allow-list (command_allowlist in its config.yaml): Hermes stops asking about them in every session until the entry is removed.';

/** The published definitions the entry's request and presentation have (the list result itself has none). */
function expectSchemaValid(entry: Record<string, unknown>): void {
  const { allowedDecisions: allowed, ...request } = entry.request as Record<string, unknown> & { command: string; warningText?: string; agentId: string };
  expectValidPayload('approvals', 'ExecApprovalRequestParams', request);
  expectValidPayload('approvals', 'ExecApprovalPresentation', { kind: 'exec', commandText: request.command, warningText: request.warningText ?? null, agentId: request.agentId, allowedDecisions: allowed });
}

describe('listEntry', () => {
  it('is what Nerve\'s reader takes: the command, the warning, the session, the decisions, the deadline', () => {
    const entry = listEntry(pending({ expiresAtMs: 1_796_851_613_621 }), 'hermes', 'session');
    expect(normalizeApproval(entry, 0)).toEqual({
      id: pending().id,
      command: 'rm -r hsr0-appr-once',
      preview: undefined,
      cwd: undefined,
      host: undefined,
      agentId: 'hermes',
      sessionKey: 'agent:hermes:main',
      warning: SESSION_NOTE,
      decisions: ['allow-once', 'allow-always', 'deny'],
      createdAt: 1_796_851_313_621,
      expiresAt: 1_796_851_613_621,
    });
    expect(entry).toMatchObject({ approvalKind: 'exec', request: { runId: 'nerve-run-1' } });
    expectSchemaValid(entry);
  });

  it('says what Allow always does in Hermes, as the setting maps it', () => {
    expect(normalizeApproval(listEntry(pending(), 'hermes', 'always'), 0)?.warning).toBe(ALWAYS_NOTE);
    // Not offered: only Hermes' description
    expect(normalizeApproval(listEntry(pending(), 'hermes', 'off'), 0)?.warning).toBe('recursive delete');
    expect(normalizeApproval(listEntry(pending({ choices: ['once', 'deny'] }), 'hermes', 'session'), 0)?.warning).toBe('recursive delete');
    // No description: the note alone
    expect(warningText(null, ['allow-once', 'allow-always', 'deny'], 'session')).toBe('Allow always lets commands of this kind run without asking for the rest of this Hermes session only.');
    expect(warningText('flagged!', ['allow-once', 'allow-always', 'deny'], 'session')).toMatch(/^flagged! Allow always/);
    // A long description (a consent prompt) is not repeated in the note
    const long = 'd'.repeat(LIMITS.maxQuotedDescriptionChars + 1);
    expect(warningText(long, ['allow-once', 'allow-always', 'deny'], 'session')).toBe(`${long}. Allow always lets commands of this kind run without asking for the rest of this Hermes session only.`);
    expectSchemaValid(listEntry(pending(), 'hermes', 'always'));
  });

  it('marks allow-always unavailable when it is not offered; no deadline and no description stay out', () => {
    const entry = listEntry(pending({ choices: ['once', 'deny'], description: null }), 'hermes', 'session');
    expect(entry).not.toHaveProperty('expiresAtMs');
    expect(entry.request).toMatchObject({ allowedDecisions: ['allow-once', 'deny'], unavailableDecisions: ['allow-always'] });
    expect(entry.request).not.toHaveProperty('warningText');
    expect(normalizeApproval(entry, 0)).toMatchObject({ decisions: ['allow-once', 'deny'], warning: undefined, expiresAt: undefined });
    expectSchemaValid(entry);
  });
});

describe('listAnswer', () => {
  it('keeps every entry whole while they fit', () => {
    const entries = [pending(), pending({ hermesRunId: 'run_b', promptId: 'p2', id: approvalId('run_b', 'p2') })];
    expect(listAnswer(entries, 'hermes', 'session')).toEqual(entries.map((e) => listEntry(e, 'hermes', 'session')));
  });

  it('stays within the byte budget at the caps, with every id and decision, and says where it cut', () => {
    // The worst the caps allow: 256 entries, commands and descriptions at their caps in three-byte
    // characters, the longest run ids chat.send takes
    const cjk = (n: number) => '\u6f22'.repeat(n);
    const entries = Array.from({ length: LIMITS.maxPending }, (_, i) => {
      const hermesRunId = `run_${i}`;
      return pending({
        id: approvalId(hermesRunId, `p${i}`),
        hermesRunId,
        promptId: `p${i}`,
        runId: 'r'.repeat(LIMITS.maxRunIdChars),
        command: cjk(LIMITS.maxCommandChars),
        description: cjk(LIMITS.maxDescriptionChars),
      });
    });
    const whole = Buffer.byteLength(JSON.stringify(entries.map((e) => listEntry(e, 'hermes', 'session'))));
    expect(whole).toBeGreaterThan(16 * 1024 * 1024);
    const answer = listAnswer(entries, 'hermes', 'session');
    expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThanOrEqual(LIMITS.maxListBytes);
    expect(answer.map((e) => e.id)).toEqual(entries.map((e) => e.id));
    for (const entry of answer) {
      const read = normalizeApproval(entry, 0)!;
      expect(read.decisions).toEqual(['allow-once', 'allow-always', 'deny']);
      expect(read.command).toMatch(/more characters not shown\)$/);
    }
  });
});

describe('the sidecar\'s own secrets', () => {
  const scrub = (text: string) => text.split('KEY-123').join('[redacted]').split('TOKEN-456').join('[redacted]');

  it('are taken out of the command and the description before anything is kept, even across a cut', () => {
    const prompt = parseApprovalPrompt({ ...requestEvent, command: 'curl -H "Authorization: Bearer KEY-123" -d TOKEN-456 https://x', description: 'sends KEY-123 out' }, scrub)!;
    expect(prompt.command).toBe('curl -H "Authorization: Bearer [redacted]" -d [redacted] https://x');
    expect(prompt.description).toBe('sends [redacted] out');
    // A secret right where a long command is cut: no part of it is left
    const cut = parseApprovalPrompt({ ...requestEvent, command: `${'a'.repeat(LIMITS.maxCommandChars - 3)}KEY-123 TOKEN-456` }, scrub)!;
    expect(cut.command).not.toMatch(/KEY|TOK/);
    expect(cut.command).toMatch(/more characters not shown\)$/);
  });
});

describe('parsePending', () => {
  it('round-trips a record through JSON', () => {
    expect(parsePending(JSON.parse(JSON.stringify(pending())))).toEqual(pending());
  });

  it('takes back every run id chat.send takes: a space, 512 characters', () => {
    for (const runId of ['release prep', 'r'.repeat(LIMITS.maxRunIdChars), 'ünïcödé key']) {
      expect(parsePending({ ...pending(), runId })?.runId).toBe(runId);
    }
    expect(parsePending({ ...pending(), runId: '' })).toBeNull();
    expect(parsePending({ ...pending(), runId: 'r'.repeat(LIMITS.maxRunIdChars + 1) })).toBeNull();
    expect(parsePending({ ...pending(), runId: 7 })).toBeNull();
  });

  it('comes back from the state file for such a run id', async () => {
    const dir = await makeTempDir('approvals-state');
    try {
      const entry = pending({ runId: 'release prep' });
      const first = await SidecarState.open(dir, { log: silentLogger });
      first.extension<PendingApproval>('approvals', { maxEntries: LIMITS.maxPending, parse: parsePending }).set(entry.id, entry);
      await first.close();
      const second = await SidecarState.open(dir, { log: silentLogger });
      expect(second.extension<PendingApproval>('approvals', { maxEntries: LIMITS.maxPending, parse: parsePending }).get(entry.id)).toEqual(entry);
      await second.close();
    } finally {
      await removeDir(dir);
    }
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

// ─── The registry against a stand-in context ──────────────────────────────────

interface Stand {
  registry: ApprovalRegistry;
  /** Run ids whose status was read, in order. */
  reads: string[];
  broadcasts: Array<{ event: string; payload: Record<string, unknown> }>;
  /** What each run's `pending_controls` lists now. */
  controls: Map<string, unknown[]>;
  /** While set, a status read takes its answer now and returns it when this resolves. */
  hold: Promise<void> | null;
  /** Approval answers sent to Hermes, each waiting until the test settles it. */
  posts: Array<{ runId: string; promptId: string; settle: (outcome: { status: string } | Error) => void }>;
  feed(run: RunRef, event: Record<string, unknown>, replayed?: boolean): void;
}

const stands: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of stands.splice(0)) await close();
});

async function standIn(runs: RunRef[], options: Partial<RegistryOptions> = {}): Promise<Stand> {
  const dir = await makeTempDir('approvals-registry');
  const state = await SidecarState.open(dir, { log: silentLogger });
  const stand = {
    reads: [] as string[],
    broadcasts: [] as Stand['broadcasts'],
    controls: new Map<string, unknown[]>(),
    hold: null as Promise<void> | null,
    posts: [] as Stand['posts'],
  };
  stands.push(async () => {
    // Answers still out fail, so nothing waits past the test
    for (const post of stand.posts.splice(0)) post.settle(new HermesError('network', 'test over'));
    await state.close();
    await removeDir(dir);
  });
  const ctx = {
    agentId: 'hermes',
    state,
    log: silentLogger,
    runs: { activeRuns: () => runs, onEvent: () => () => {} },
    hub: {
      readyCount: 1,
      broadcast: (event: string, payload: Record<string, unknown>) => {
        stand.broadcasts.push({ event, payload });
        return 1;
      },
    },
    hermes: {
      runs: {
        status: async (id: string): Promise<HermesRunStatus> => {
          stand.reads.push(id);
          const answer: HermesRunStatus = { run_id: id, status: 'running', pending_controls: [...(stand.controls.get(id) ?? [])] as HermesRunStatus['pending_controls'] };
          if (stand.hold) await stand.hold;
          return answer;
        },
        approval: (runId: string, answer: { promptId: string }) => new Promise((resolve, reject) => {
          stand.posts.push({
            runId,
            promptId: answer.promptId,
            settle: (outcome) => (outcome instanceof Error ? reject(outcome) : resolve({ run_id: runId, status: outcome.status, prompt_id: answer.promptId })),
          });
        }),
      },
    },
  } as unknown as SidecarContext;
  const registry = new ApprovalRegistry(ctx, { allowAlways: 'session', reconcileMs: 60_000, timeoutS: 300, ...options });
  return Object.assign(stand, { registry, feed: (run: RunRef, event: Record<string, unknown>, replayed = false) => registry.onEvent(run, event as HermesRunEvent, replayed) });
}

const runRef = (i: number): RunRef => ({ runId: `nerve-${i}`, sessionKey: `agent:hermes:direct:s${i}`, hermesRunId: `run_${String(i).padStart(4, '0')}` });
const promptOf = (id: string, extra: Record<string, unknown> = {}) => ({ kind: 'approval', prompt_id: id, execution_generation: 1, command: `rm -r ${id}`, description: 'recursive delete', choices: ['once', 'deny', 'session', 'always'], ...extra });
const named = (stand: Stand, event: string) => stand.broadcasts.filter((b) => b.event === event);

describe('which runs a pass reads', () => {
  it('reads every active run over successive passes when there are more than one pass reads', async () => {
    const runs = Array.from({ length: LIMITS.maxReconcilePerPass + 6 }, (_, i) => runRef(i));
    const stand = await standIn(runs);
    await stand.registry.reconcileAll(true);
    const first = [...stand.reads];
    expect(first).toHaveLength(LIMITS.maxReconcilePerPass);
    expect(new Set(first).size).toBe(LIMITS.maxReconcilePerPass);
    stand.reads.length = 0;
    await stand.registry.reconcileAll(true);
    // The runs the first pass left come first, then the least recently read
    expect(stand.reads.slice(0, 6)).toEqual(runs.slice(LIMITS.maxReconcilePerPass).map((r) => r.hermesRunId));
    expect(new Set([...first, ...stand.reads])).toEqual(new Set(runs.map((r) => r.hermesRunId)));
  });

  it('counts a read a run\'s own events started, and forgets runs that are no longer active', async () => {
    const runs = [runRef(1), runRef(2), runRef(3)];
    const stand = await standIn(runs, {});
    await stand.registry.reconcileRun(runs[0].hermesRunId);
    expect(stand.registry.nextToRead().map((r) => r.runId)).toEqual(['nerve-2', 'nerve-3', 'nerve-1']);
    runs.splice(1, 1);
    expect(stand.registry.nextToRead().map((r) => r.runId)).toEqual(['nerve-3', 'nerve-1']);
  });
});

describe('a tool\'s end', () => {
  it('drops the approval when the tool that asked fails, and a later read that still lists it brings it back', async () => {
    const run = runRef(1);
    const stand = await standIn([run]);
    stand.feed(run, { event: 'tool.started', tool_call_id: 'call_ask' });
    stand.feed(run, { event: 'approval.request', ...promptOf('p1') });
    const id = approvalId(run.hermesRunId, 'p1');
    expect(stand.registry.get(id)?.toolCallIds).toEqual(['call_ask']);
    stand.feed(run, { event: 'tool.completed', tool_call_id: 'call_ask', error: true });
    expect(stand.registry.size).toBe(0);
    expect(named(stand, 'exec.approval.resolved').map((b) => b.payload.id)).toEqual([id]);
    // The inference was wrong: Hermes still lists the prompt
    stand.controls.set(run.hermesRunId, [promptOf('p1')]);
    await stand.registry.reconcileRun(run.hermesRunId);
    expect(stand.registry.get(id)).toMatchObject({ promptId: 'p1', toolCallIds: [] });
    expect(named(stand, 'exec.approval.requested').map((b) => b.payload.id)).toEqual([id, id]);
  });

  it('does not take back a prompt from a read that was sent before the tool ended', async () => {
    const run = runRef(1);
    const stand = await standIn([run]);
    stand.feed(run, { event: 'tool.started', tool_call_id: 'call_ask' });
    stand.feed(run, { event: 'approval.request', ...promptOf('p1') });
    stand.controls.set(run.hermesRunId, [promptOf('p1')]);
    let release = () => {};
    stand.hold = new Promise<void>((resolve) => { release = resolve; });
    const read = stand.registry.reconcileRun(run.hermesRunId);
    stand.feed(run, { event: 'tool.completed', tool_call_id: 'call_ask', error: true });
    stand.hold = null;
    release();
    await read;
    expect(stand.registry.size).toBe(0);
    // A read sent after the tool ended that still lists it is Hermes saying it waits
    await stand.registry.reconcileRun(run.hermesRunId);
    expect(stand.registry.size).toBe(1);
  });

  it('never drops an approval found in pending_controls on another tool\'s end: it reads again instead', async () => {
    const run = runRef(1);
    const stand = await standIn([run]);
    // The status read is ahead of the stream: the asking tool's events have not come yet
    stand.feed(run, { event: 'tool.started', tool_call_id: 'call_other' });
    stand.controls.set(run.hermesRunId, [promptOf('p2')]);
    await stand.registry.reconcileRun(run.hermesRunId);
    const id = approvalId(run.hermesRunId, 'p2');
    expect(stand.registry.get(id)?.toolCallIds).toEqual([]);
    stand.reads.length = 0;
    stand.feed(run, { event: 'tool.completed', tool_call_id: 'call_other', error: true });
    // The tool's end itself started the read (the stand-in records a read before it waits)
    expect(stand.reads).toEqual([run.hermesRunId]);
    expect(stand.registry.get(id)).not.toBeNull();
    // Joins that read: no second one
    await stand.registry.reconcileRun(run.hermesRunId);
    expect(stand.reads).toEqual([run.hermesRunId]);
    expect(stand.registry.get(id)).not.toBeNull();
    // Its event comes late: now the tools that were running are known
    stand.feed(run, { event: 'tool.started', tool_call_id: 'call_ask' });
    stand.feed(run, { event: 'approval.request', ...promptOf('p2') });
    expect(stand.registry.get(id)?.toolCallIds).toEqual(['call_ask']);
    expect(named(stand, 'exec.approval.requested')).toHaveLength(1);
  });
});

describe('deadlines', () => {
  const asked = 1_796_851_313.62;
  const askedMs = Math.round(asked * 1000);

  it('found in pending_controls before its event: the event puts in when Hermes asked, and the tabs get the corrected deadline', async () => {
    const run = runRef(1);
    const now = askedMs + 45_000;
    const stand = await standIn([run], { now: () => now });
    stand.controls.set(run.hermesRunId, [promptOf('p1')]);
    await stand.registry.reconcileRun(run.hermesRunId);
    const id = approvalId(run.hermesRunId, 'p1');
    expect(stand.registry.get(id)).toMatchObject({ createdAtMs: now, expiresAtMs: now + 300_000, timeEstimated: true });
    // An event without a usable time leaves the estimate
    stand.feed(run, { event: 'approval.request', timestamp: 'soon', ...promptOf('p1') });
    expect(stand.registry.get(id)).toMatchObject({ createdAtMs: now, timeEstimated: true });
    stand.feed(run, { event: 'approval.request', timestamp: asked, ...promptOf('p1') });
    expect(stand.registry.get(id)).toMatchObject({ createdAtMs: askedMs, expiresAtMs: askedMs + 300_000, timeEstimated: false });
    const told = named(stand, 'exec.approval.requested');
    expect(told).toHaveLength(2);
    expect(normalizeApproval(told[1].payload, 0)).toMatchObject({ id, createdAt: askedMs, expiresAt: askedMs + 300_000 });
    // Its time is Hermes' from now on: a later event (a replay) changes nothing
    stand.feed(run, { event: 'approval.request', timestamp: asked + 10, ...promptOf('p1') });
    expect(stand.registry.get(id)?.createdAtMs).toBe(askedMs);
    expect(named(stand, 'exec.approval.requested')).toHaveLength(2);
    // Kept across a restart
    expect(parsePending(JSON.parse(JSON.stringify({ ...stand.registry.get(id), timeEstimated: true })))?.timeEstimated).toBe(true);
  });

  it('is the setting from when Hermes asked, or Hermes\' own timeout when it sends one; 0 means none', async () => {
    const run = runRef(1);
    const now = askedMs + 1_000;
    const stand = await standIn([run], { now: () => now });
    stand.feed(run, { event: 'approval.request', timestamp: asked, ...promptOf('p1') });
    stand.feed(run, { event: 'approval.request', timestamp: asked, ...promptOf('p2', { timeout_s: 60 }) });
    expect(stand.registry.get(approvalId(run.hermesRunId, 'p1'))?.expiresAtMs).toBe(askedMs + 300_000);
    expect(stand.registry.get(approvalId(run.hermesRunId, 'p2'))?.expiresAtMs).toBe(askedMs + 60_000);
    const none = await standIn([run], { now: () => now, timeoutS: 0 });
    none.feed(run, { event: 'approval.request', timestamp: asked, ...promptOf('p1') });
    expect(none.registry.get(approvalId(run.hermesRunId, 'p1'))?.expiresAtMs).toBeNull();
    // Found in pending_controls: from when it was found, never earlier than Hermes' own
    const found = await standIn([run], { now: () => now });
    found.controls.set(run.hermesRunId, [promptOf('p3')]);
    await found.registry.reconcileRun(run.hermesRunId);
    expect(found.registry.get(approvalId(run.hermesRunId, 'p3'))?.expiresAtMs).toBe(now + 300_000);
  });

  it('leaves the list past its deadline and a grace, tells the tabs once, and is not taken back', async () => {
    const run = runRef(1);
    let now = askedMs + 1_000;
    const stand = await standIn([run], { now: () => now, timeoutS: 60 });
    stand.feed(run, { event: 'approval.request', timestamp: asked, ...promptOf('p1') });
    const id = approvalId(run.hermesRunId, 'p1');
    now = askedMs + 60_000 + LIMITS.expiryGraceMs - 1;
    expect(stand.registry.list().map((e) => e.id)).toEqual([id]);
    now += 1;
    expect(stand.registry.list()).toEqual([]);
    expect(named(stand, 'exec.approval.resolved').map((b) => b.payload.id)).toEqual([id]);
    stand.controls.set(run.hermesRunId, [promptOf('p1')]);
    await stand.registry.reconcileAll(true);
    expect(stand.registry.size).toBe(0);
    await expect(stand.registry.resolve(id, 'allow-once')).rejects.toMatchObject({ message: 'approval expired or not found: its time to answer is over (Hermes approvals.timeout)' });
  });
});

describe('answers on their way', () => {
  it('a new prompt is not shown while every held one has an answer out: none of those is lost if its answer fails', async () => {
    const runs = Array.from({ length: LIMITS.maxPending / LIMITS.maxPerRun + 1 }, (_, i) => runRef(i));
    const stand = await standIn(runs);
    const held: string[] = [];
    for (const run of runs.slice(0, -1)) {
      for (let i = 0; i < LIMITS.maxPerRun; i++) {
        stand.feed(run, { event: 'approval.request', ...promptOf(`p${i}`) });
        held.push(approvalId(run.hermesRunId, `p${i}`));
      }
    }
    expect(stand.registry.size).toBe(LIMITS.maxPending);
    const answers = held.map((id) => stand.registry.resolve(id, 'allow-once').catch((err: unknown) => err));
    expect(stand.posts).toHaveLength(LIMITS.maxPending);
    // Full, and every one is being answered: the new prompt waits instead of pushing one out
    const extra = runs[runs.length - 1];
    stand.feed(extra, { event: 'approval.request', ...promptOf('p-new') });
    expect(stand.registry.get(approvalId(extra.hermesRunId, 'p-new'))).toBeNull();
    expect(held.every((id) => stand.registry.get(id) !== null)).toBe(true);
    // Hermes is busy: every answer fails, every approval can be answered again
    for (const post of stand.posts.splice(0)) post.settle(new HermesError('http', 'busy', { status: 503 }));
    await Promise.all(answers);
    expect(held.every((id) => stand.registry.get(id) !== null)).toBe(true);
    const retry = stand.registry.resolve(held[0], 'deny');
    expect(stand.posts).toHaveLength(1);
    stand.posts[0].settle({ status: 'resolved' });
    expect(await retry).toEqual({ ok: true });
  });

  it('a replayed approval a tab listed and answered is not announced once Hermes settled it, while that answer is out', async () => {
    const run = runRef(1);
    const stand = await standIn([run]);
    const id = approvalId(run.hermesRunId, 'p1');
    // Rebuilt by a replay, so not announced yet; a tab lists it and answers it
    stand.feed(run, { event: 'approval.request', ...promptOf('p1') }, true);
    expect(stand.registry.list().map((e) => e.id)).toEqual([id]);
    const answer = stand.registry.resolve(id, 'allow-once');
    // Hermes settles it on the live stream before it answers the POST
    stand.feed(run, { event: 'approval.settled', prompt_id: 'p1', execution_generation: 1 });
    expect(named(stand, 'exec.approval.requested')).toEqual([]);
    expect(stand.registry.list()).toEqual([]);
    stand.posts[0].settle({ status: 'resolved' });
    expect(await answer).toEqual({ ok: true });
    expect(named(stand, 'exec.approval.requested')).toEqual([]);
    expect(named(stand, 'exec.approval.resolved').map((b) => b.payload)).toEqual([{ id, decision: 'allow-once', ts: expect.any(Number) }]);
  });

  it('does not resurrect an approval dropped for a final reason when watch was absent', async () => {
    let now = 1_700_000_000_000;
    const run = runRef(1);
    const stand = await standIn([run], { now: () => now, timeoutS: 10 });
    const id = approvalId(run.hermesRunId, 'p-exp');
    // Seed directly into persisted state (simulating restart before any event creates a watch).
    stand.controls.set(run.hermesRunId, [promptOf('p-exp')]);
    await stand.registry.reconcileRun(run.hermesRunId);
    expect(stand.registry.get(id)).not.toBeNull();
    // Expire the entry locally while Hermes still lists it in pending_controls.
    now += 60_000;
    expect(stand.registry.list()).toEqual([]);
    // A subsequent reconcile must not resurrect the expired approval.
    await stand.registry.reconcileRun(run.hermesRunId);
    expect(stand.registry.get(id)).toBeNull();
  });
});
