/**
 * `sessions_history` over HTTP against the sidecar and the fake: the transcript Nerve's Kanban
 * poller reads a run's result from, with OpenClaw's filters and its 80 KiB bound.
 *
 * The seeded transcript is the captured one in `test/fixtures/messages-default.json` (three tool
 * turns, captured from Hermes v1.0.0 at commit 2e0157dd on 2026-12-09), row for row.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanMessage, HISTORY_MAX_BYTES, measure, OMITTED_TEXT, withoutToolResults } from '../../src/tools/sessionsHistory.js';
import type { FakeHermes } from '../fake-hermes/index.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { detailsOf, invokeTool, MAIN } from './tools-helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const capture = JSON.parse(readFileSync(path.join(here, '../fixtures/messages-default.json'), 'utf8')) as {
  response: { body: { session_id: string; data: Array<Record<string, unknown>> } };
};
const SEEDED_ID = capture.response.body.session_id;
const SEEDED = `agent:hermes:direct:${SEEDED_ID}`;

type Message = Record<string, unknown> & { role: string; content: unknown; __openclaw?: Record<string, unknown> };

let h: Harness;
afterEach(async () => {
  await h?.close();
});

/** The captured transcript, row for row, in a fake session of the same id. */
function seedCapture(fake: FakeHermes): void {
  fake.store.createSession({ id: SEEDED_ID, title: 'paging seed' });
  for (const row of capture.response.body.data) {
    // The fake numbers its rows itself, in the session it is given
    const fields = Object.fromEntries(Object.entries(row).filter(([name]) => name !== 'id' && name !== 'session_id'));
    fake.store.appendRow(SEEDED_ID, fields as { role: string });
  }
}

async function history(args: Record<string, unknown>): Promise<Record<string, unknown> & { messages: Message[] }> {
  return detailsOf(await invokeTool(h.sidecar.port, { tool: 'sessions_history', args, sessionKey: 'main' })) as Record<string, unknown> & { messages: Message[] };
}

/** The text of a message's first text block (what Nerve's getLastAssistantText takes). */
function textOf(message: Message): string | undefined {
  if (typeof message.content === 'string') return message.content;
  const block = (message.content as Array<Record<string, unknown>>).find((b) => b.type === 'text');
  return typeof block?.text === 'string' ? block.text : undefined;
}

describe('sessions_history', () => {
  it('reads the newest window without tool results, as Nerve\'s Kanban poller asks (limit 3)', async () => {
    h = await startHarness({ seed: seedCapture });
    const answer = await invokeTool(h.sidecar.port, { tool: 'sessions_history', args: { sessionKey: SEEDED, limit: 3 }, sessionKey: 'main' });
    expect(answer.status).toBe(200);
    // OpenClaw's envelope: the details, and the same as JSON in the text Nerve parses first
    expect(JSON.parse(answer.body.result!.content[0].text)).toEqual(answer.body.result!.details);
    const details = detailsOf(answer) as { messages: Message[] } & Record<string, unknown>;
    // The last 3 entries are the third turn's call, its result and the reply; the result goes
    expect(details.messages.map((m) => m.role)).toEqual(['assistant', 'assistant']);
    const last = details.messages.at(-1)!;
    expect(textOf(last)).toBe('done 3');
    expect(last.stopReason).toBe('stop');
    expect(last.__openclaw?.id).toMatch(/^h\d+$/);
    expect((details.messages[0].content as Array<{ type: string }>).map((b) => b.type)).toEqual(['toolCall']);
    expect(details).toMatchObject({ sessionKey: SEEDED, truncated: false, droppedMessages: false, contentTruncated: false, contentRedacted: false, hasMore: true });
    expect(details.bytes).toBe(Buffer.byteLength(JSON.stringify(details), 'utf8'));
  });

  it('keeps tool results with includeTools, and only the conversation with conversationOnly', async () => {
    h = await startHarness({ seed: seedCapture });
    const withTools = await history({ sessionKey: SEEDED, limit: 3, includeTools: true });
    expect(withTools.messages.map((m) => m.role)).toEqual(['assistant', 'toolResult', 'assistant']);
    expect(withTools.messages[1]).toMatchObject({ toolName: 'terminal', toolCallId: 'call_87795a2315674b499aaafb8e' });

    const all = await history({ sessionKey: SEEDED, conversationOnly: true, includeTools: true });
    expect(all.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant', 'user', 'assistant', 'assistant', 'user', 'assistant', 'assistant']);
    // The calls' blocks go; the messages that held only a call stay, empty, as OpenClaw leaves them
    for (const m of all.messages) expect((m.content as Array<{ type: string }>).some((b) => b.type === 'toolCall')).toBe(false);
    expect(all.messages.filter((m) => m.role === 'assistant').map(textOf)).toEqual([undefined, 'done 1', undefined, 'done 2', undefined, 'done 3']);
    expect(all.hasMore).toBe(false);
  });

  it('marks the reply that ended a run the sidecar started, so Nerve sees the run is over', async () => {
    h = await startHarness();
    const c = await h.client();
    h.fake.store.scripts.push([
      { tool: 'terminal', preview: 'echo 42', args: { command: 'echo 42' }, result: '42', ms: 5 },
      { delta: 'The answer is 42.' },
      { complete: 'The answer is 42.' },
    ]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'What is 6 x 7?', idempotencyKey: 'run-42' });
    await c.waitForRunEnd('run-42');
    // Nerve sends the bare alias `main` too; the call's own session is the main conversation
    for (const sessionKey of [MAIN, 'main', 'current']) {
      const details = await history({ sessionKey, limit: 3 });
      const last = details.messages.at(-1)!;
      expect(last.role, sessionKey).toBe('assistant');
      expect(textOf(last)).toBe('The answer is 42.');
      expect(last.__openclaw).toMatchObject({ runId: 'run-42', runTerminal: true });
      expect(details.sessionKey).toBe(MAIN);
    }
  });

  it('pages back with the cursor it returns, without overlap', async () => {
    h = await startHarness({ seed: seedCapture });
    const first = await history({ sessionKey: SEEDED, limit: 4, includeTools: true });
    expect(first.hasMore).toBe(true);
    expect(typeof first.olderCursor).toBe('string');
    const second = await history({ sessionKey: SEEDED, limit: 4, includeTools: true, cursor: first.olderCursor });
    const ids = (page: { messages: Message[] }) => page.messages.map((m) => m.__openclaw!.id);
    expect(ids(second).some((id) => ids(first).includes(id))).toBe(false);
    expect(Number(String(ids(second).at(-1)).slice(1))).toBeLessThan(Number(String(ids(first)[0]).slice(1)));
    expect((await invokeTool(h.sidecar.port, { tool: 'sessions_history', args: { sessionKey: SEEDED, cursor: 'garbage' } })).status).toBe(400);
  });

  it('cuts long text at maxChars and says so', async () => {
    h = await startHarness({
      seed: (fake) => {
        fake.store.createSession({ id: 'long_reply' });
        fake.store.seedTurn('long_reply', 'Write a lot', 'x'.repeat(6_000));
      },
    });
    const details = await history({ sessionKey: 'agent:hermes:direct:long_reply', limit: 5 });
    const reply = details.messages.at(-1)!;
    expect(textOf(reply)!.length).toBeLessThan(4_100);
    expect(details).toMatchObject({ truncated: true, contentTruncated: true, droppedMessages: false });
    const wider = await history({ sessionKey: 'agent:hermes:direct:long_reply', limit: 5, maxChars: 10_000 });
    expect(textOf(wider.messages.at(-1)!)).toBe('x'.repeat(6_000));
    expect(wider.contentTruncated).toBe(false);
  });

  it('keeps the result within 80 KiB: fewer messages first, then a placeholder for one too big', async () => {
    h = await startHarness({
      seed: (fake) => {
        fake.store.createSession({ id: 'big_turns' });
        for (let i = 0; i < 30; i += 1) fake.store.seedTurn('big_turns', `turn ${i}`, `${i} `.padEnd(9_000, 'y'));
        fake.store.createSession({ id: 'one_huge' });
        // 40000 three-byte characters: 120 KB in one field, under maxChars
        fake.store.seedTurn('one_huge', 'Write in euros', '€'.repeat(40_000));
      },
    });
    const details = await history({ sessionKey: 'agent:hermes:direct:big_turns', limit: 60, maxChars: 64_000 });
    expect(details.bytes as number).toBeLessThanOrEqual(HISTORY_MAX_BYTES);
    expect(details.bytes).toBe(Buffer.byteLength(JSON.stringify(details), 'utf8'));
    expect(details.messages.length).toBeGreaterThan(0);
    expect(details.messages.length).toBeLessThan(60);
    expect(details).toMatchObject({ droppedMessages: true, truncated: true });
    expect(textOf(details.messages.at(-1)!)).toMatch(/^29 y+$/);

    const huge = await history({ sessionKey: 'agent:hermes:direct:one_huge', limit: 1, maxChars: 64_000 });
    expect(huge.messages).toEqual([expect.objectContaining({ role: 'assistant', content: OMITTED_TEXT, __openclaw: expect.objectContaining({ truncated: true, reason: 'oversized' }) })]);
    expect(huge).toMatchObject({ truncated: true, droppedMessages: true, contentTruncated: true });
    // The reply ended its turn: the placeholder still says so
    expect(huge.messages[0].stopReason).toBe('stop');
  });

  it('keeps the marks of the reply that ended a run when that reply is too big to show', async () => {
    h = await startHarness();
    const c = await h.client();
    h.fake.store.scripts.push([{ delta: 'Here it is.' }, { complete: '€'.repeat(40_000) }]);
    await c.request('chat.send', { sessionKey: MAIN, message: 'Write in euros', idempotencyKey: 'run-huge' });
    await c.waitForRunEnd('run-huge');
    const details = await history({ sessionKey: MAIN, limit: 3, maxChars: 64_000 });
    const last = details.messages.at(-1)!;
    expect(last).toMatchObject({
      role: 'assistant',
      content: OMITTED_TEXT,
      stopReason: 'stop',
      __openclaw: { runId: 'run-huge', runTerminal: true, truncated: true, reason: 'oversized' },
    });
    expect(details.bytes as number).toBeLessThanOrEqual(HISTORY_MAX_BYTES);
  });

  it('answers an own session it does not know as empty, and another agent\'s as not found', async () => {
    h = await startHarness();
    expect(await history({ sessionKey: 'agent:hermes:subagent:never-made' })).toMatchObject({ messages: [], hasMore: false });
    expect(await history({ sessionKey: 'agent:main:main' })).toEqual({
      status: 'error',
      error: 'Session not found: agent:main:main (use the full sessionKey from sessions_list)',
    });
  });

  it('refuses arguments it cannot use, by name', async () => {
    h = await startHarness();
    const port = h.sidecar.port;
    const refused = async (args: Record<string, unknown>) => {
      const answer = await invokeTool(port, { tool: 'sessions_history', args });
      expect(answer.status, JSON.stringify(args)).toBe(400);
      expect(answer.body.error?.type).toBe('tool_error');
      return answer.body.error?.message;
    };
    expect(await refused({})).toBe('sessionKey required');
    expect(await refused({ sessionKey: '  ' })).toBe('sessionKey required');
    expect(await refused({ sessionKey: 5 })).toBe('sessionKey must be a string');
    expect(await refused({ sessionKey: MAIN, offset: 0 })).toBe('sessions_history: the Hermes sidecar does not support offset');
    expect(await refused({ sessionKey: MAIN, messageId: 'h1', sessionId: 'x' })).toBe('sessions_history: the Hermes sidecar does not support messageId, sessionId');
    expect(await refused({ sessionKey: MAIN, limit: 0 })).toBe('limit must be an integer from 1 to 1000');
    expect(await refused({ sessionKey: MAIN, limit: 2.5 })).toBe('limit must be an integer from 1 to 1000');
    expect(await refused({ sessionKey: MAIN, maxChars: 64_001 })).toBe('maxChars must be an integer from 1 to 64000');
    expect(await refused({ sessionKey: MAIN, includeTools: 'yes' })).toBe('includeTools must be true or false');
    expect(await refused({ sessionKey: 'not a key' })).toBe('sessionKey is not a valid session key');
    // A string of digits is a number, as OpenClaw's readers take it
    expect((await invokeTool(port, { tool: 'sessions_history', args: { sessionKey: MAIN, limit: '3' } })).status).toBe(200);
  });
});

describe('sessions_history pieces', () => {
  it('drops tool results only, and takes off what OpenClaw takes off', () => {
    const messages = [{ role: 'user' }, { role: 'toolResult' }, { role: 'tool' }, { role: 'assistant' }, 'odd'];
    expect(withoutToolResults(messages)).toEqual([{ role: 'user' }, { role: 'assistant' }, 'odd']);
    const cleaned = cleanMessage({
      role: 'assistant',
      content: [{ type: 'thinking', thinking: ' ' }, { type: 'thinking', thinking: 'why' }, { type: 'toolCall', id: 'c' }, { type: 'text', text: 'hi' }],
      usage: { input: 1 },
      cost: 0,
      details: {},
      __openclaw: { id: 'h1', truncated: true },
    }, { conversationOnly: true });
    expect(cleaned).toEqual({
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'why' }, { type: 'text', text: 'hi' }], __openclaw: { id: 'h1', truncated: true } },
      truncated: true,
    });
  });

  it('measures a result with its own size in it', () => {
    for (const filler of ['', 'x'.repeat(90), 'x'.repeat(980), '€'.repeat(3_000)]) {
      const details: Record<string, unknown> = { messages: [filler], bytes: 0 };
      const bytes = measure(details);
      expect(bytes).toBe(Buffer.byteLength(JSON.stringify(details), 'utf8'));
    }
  });
});
