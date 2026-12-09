import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SseParser } from '../../src/hermes/sse.js';
import { asRunEvent, type HermesRunEvent } from '../../src/hermes/types.js';
import { RunTranslator, toolArgs } from '../../src/mapping/events.js';

const fixture = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/hermes-v1-runs-events.sse'), 'utf8');

function capturedEvents(): HermesRunEvent[] {
  return new SseParser().push(fixture).map((m) => asRunEvent(m.data)!);
}

const make = () => new RunTranslator({ runId: 'k1', sessionKey: 'agent:hermes:main', agentId: 'hermes', startedAt: 1_000, now: () => 5_000 });

describe('RunTranslator', () => {
  it('turns the captured Hermes run into the frames Nerve reads', () => {
    const t = make();
    const frames = [...t.start()];
    let terminal = null;
    for (const event of capturedEvents()) {
      const out = t.translate(event);
      frames.push(...out.frames);
      terminal = out.terminal ?? terminal;
    }
    expect(terminal).toEqual({ kind: 'completed', status: 'completed', output: 'work dir file for tool test' });
    frames.push(...t.finish(terminal!, null));
    expect(frames.map((f) => f.payload)).toEqual([
      { runId: 'k1', sessionKey: 'agent:hermes:main', agentId: 'hermes', seq: 1, stream: 'lifecycle', ts: 5_000, data: { phase: 'start', startedAt: 1_000 } },
      { runId: 'k1', sessionKey: 'agent:hermes:main', agentId: 'hermes', seq: 2, state: 'status', phase: 'waiting_for_model' },
      { runId: 'k1', sessionKey: 'agent:hermes:main', agentId: 'hermes', seq: 3, stream: 'tool', ts: 5_000, data: { phase: 'start', name: 'terminal', toolCallId: 'call_00cb77c22c9740c4b535dbac', args: { command: 'cat hello.txt' } } },
      { runId: 'k1', sessionKey: 'agent:hermes:main', agentId: 'hermes', seq: 4, stream: 'tool', ts: 5_000, data: { phase: 'result', name: 'terminal', toolCallId: 'call_00cb77c22c9740c4b535dbac', isError: false } },
      { runId: 'k1', sessionKey: 'agent:hermes:main', agentId: 'hermes', seq: 5, state: 'delta', deltaText: '\n\nwork dir file', message: { role: 'assistant', content: [{ type: 'text', text: '\n\nwork dir file' }], timestamp: 5_000 } },
      { runId: 'k1', sessionKey: 'agent:hermes:main', agentId: 'hermes', seq: 6, state: 'delta', deltaText: ' for tool test' },
      { runId: 'k1', sessionKey: 'agent:hermes:main', agentId: 'hermes', seq: 7, stream: 'lifecycle', ts: 5_000, data: { phase: 'end', endedAt: 5_000 } },
      { runId: 'k1', sessionKey: 'agent:hermes:main', agentId: 'hermes', seq: 8, state: 'final', stopReason: 'stop', message: { role: 'assistant', content: [{ type: 'text', text: 'work dir file for tool test' }], timestamp: 5_000 } },
    ]);
    expect(frames.map((f) => f.event)).toEqual(['agent', 'chat', 'agent', 'agent', 'chat', 'chat', 'agent', 'chat']);
  });

  it('starts a new text baseline after a tool, so narration is not glued to the answer', () => {
    const t = make();
    t.translate({ event: 'message.delta', delta: 'Let me check.' });
    t.translate({ event: 'tool.started', tool: 'terminal', preview: 'ls', tool_call_id: 'c1' });
    const out = t.translate({ event: 'message.delta', delta: 'Done' });
    expect(out.frames[0].payload).toMatchObject({ state: 'delta', deltaText: 'Done', replace: true, message: { content: [{ text: 'Done' }] } });
    expect(t.text).toBe('Done');
    expect(t.snapshot()).toMatchObject({ runId: 'k1', text: 'Done', startedAt: 1_000, events: [{ stream: 'tool', data: { phase: 'start', toolCallId: 'c1' } }] });
  });

  it('streams interim commentary only when Hermes did not stream it already', () => {
    const t = make();
    expect(t.translate({ event: 'message.interim', text: 'shown', already_streamed: true }).frames).toEqual([]);
    expect(t.translate({ event: 'message.interim', text: 'new', already_streamed: false }).frames[0].payload).toMatchObject({ deltaText: 'new' });
  });

  it('ends a cancelled run as aborted with the stored reply, a failed one as an error', () => {
    const cancelled = make();
    const { terminal } = cancelled.translate({ event: 'run.cancelled', completed: false, interrupted: true });
    expect(terminal).toEqual({ kind: 'cancelled', status: 'cancelled', error: undefined });
    expect(cancelled.finish(terminal!, 'canned').map((f) => f.payload)).toEqual([
      expect.objectContaining({ stream: 'lifecycle', data: { phase: 'end', endedAt: 5_000, aborted: true } }),
      expect.objectContaining({ state: 'aborted', stopReason: 'aborted', message: expect.objectContaining({ content: [{ type: 'text', text: 'canned' }] }) }),
    ]);
    expect(cancelled.finish(terminal!, null)).toEqual([]);

    const bare = make();
    expect(bare.finish({ kind: 'cancelled', status: 'interrupted' }, null)[1].payload).not.toHaveProperty('message');

    const failed = new RunTranslator({ runId: 'k2', sessionKey: 's', agentId: 'hermes', scrub: (s) => s.replace('KEY', '[redacted]') });
    const out = failed.translate({ event: 'run.failed', error: 'bad KEY' });
    expect(out.terminal).toEqual({ kind: 'failed', status: 'failed', error: 'bad [redacted]' });
    expect(failed.finish(out.terminal!, null).map((f) => f.payload)).toEqual([
      expect.objectContaining({ stream: 'lifecycle', data: expect.objectContaining({ phase: 'error', error: 'bad [redacted]' }) }),
      expect.objectContaining({ state: 'error', errorMessage: 'bad [redacted]' }),
    ]);
  });

  it('ignores events Nerve has no frame for, and anything after the end', () => {
    const t = make();
    for (const event of ['reasoning.available', 'approval.request', 'run.steered', 'replay.truncated', 'subagent.start', 'run.queued']) {
      expect(t.translate({ event })).toEqual({ frames: [], terminal: null });
    }
    t.finish({ kind: 'completed', status: 'completed', output: 'x' }, null);
    expect(t.finished).toBe(true);
    expect(t.translate({ event: 'message.delta', delta: 'late' }).frames).toEqual([]);
  });

  it('makes up a tool call id Hermes left out, and pairs the result to it', () => {
    const t = make();
    const start = t.translate({ event: 'tool.started', tool: 'web_search', preview: 'hermes agent' }).frames[0].payload as { data: { toolCallId: string; args: unknown } };
    const result = t.translate({ event: 'tool.completed', tool: 'web_search', error: true, preview: 'oops' }).frames[0].payload as { data: Record<string, unknown> };
    expect(start.data.toolCallId).toBe('k1:tool-1');
    expect(start.data.args).toEqual({ query: 'hermes agent' });
    expect(result.data).toEqual({ phase: 'result', name: 'web_search', toolCallId: 'k1:tool-1', isError: true, result: 'oops' });
  });

  it('keys tool args the way Nerve describes tools', () => {
    expect(toolArgs('terminal', 'ls')).toEqual({ command: 'ls' });
    expect(toolArgs('read_file', '/a')).toEqual({ path: '/a' });
    expect(toolArgs('web_fetch', 'https://x')).toEqual({ url: 'https://x' });
    expect(toolArgs('delegate', 'plan')).toEqual({ summary: 'plan' });
    expect(toolArgs('terminal', '')).toEqual({});
    expect((toolArgs('terminal', 'x'.repeat(600)).command as string).length).toBe(501);
  });
});
