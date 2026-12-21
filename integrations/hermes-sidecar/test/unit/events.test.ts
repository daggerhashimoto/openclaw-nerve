import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SseParser } from '../../src/hermes/sse.js';
import { asRunEvent, type HermesRunEvent } from '../../src/hermes/types.js';
import { MAX_SEGMENT_CHARS, RunTranslator, toolArgs } from '../../src/mapping/events.js';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');

/** The events of a capture of `GET /v1/runs/{id}/events` from Hermes v1.0.0. */
function capturedEvents(name = 'runs-events-tool-single'): HermesRunEvent[] {
  return new SseParser().push(readFileSync(path.join(fixtures, `${name}.sse`), 'utf8')).map((m) => asRunEvent(m.data)!);
}

function play(name: string) {
  const t = new RunTranslator({ runId: 'k1', sessionKey: 'agent:hermes:main', agentId: 'hermes', startedAt: 1_000, now: () => 5_000 });
  const frames = [...t.start()];
  let terminal = null;
  for (const event of capturedEvents(name)) {
    const out = t.translate(event);
    frames.push(...out.frames);
    terminal = out.terminal ?? terminal;
  }
  return { t, frames, terminal };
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
    expect(terminal).toEqual({ kind: 'completed', status: 'completed', output: 'Linux 7.0.0-44-generic' });
    frames.push(...t.finish(terminal!, null));
    expect(frames.map((f) => f.payload)).toEqual([
      { runId: 'k1', sessionKey: 'agent:hermes:main', agentId: 'hermes', seq: 1, stream: 'lifecycle', ts: 5_000, data: { phase: 'start', startedAt: 1_000 } },
      { runId: 'k1', sessionKey: 'agent:hermes:main', agentId: 'hermes', seq: 2, state: 'status', phase: 'waiting_for_model' },
      { runId: 'k1', sessionKey: 'agent:hermes:main', agentId: 'hermes', seq: 3, stream: 'tool', ts: 5_000, data: { phase: 'start', name: 'terminal', toolCallId: 'call_c26e5dba2c5b416b95dca8f4', args: { command: 'uname -sr' } } },
      { runId: 'k1', sessionKey: 'agent:hermes:main', agentId: 'hermes', seq: 4, stream: 'tool', ts: 5_000, data: { phase: 'result', name: 'terminal', toolCallId: 'call_c26e5dba2c5b416b95dca8f4', isError: false } },
      { runId: 'k1', sessionKey: 'agent:hermes:main', agentId: 'hermes', seq: 5, state: 'delta', deltaText: '\n\nLinux 7.0.', message: { role: 'assistant', content: [{ type: 'text', text: '\n\nLinux 7.0.' }], timestamp: 5_000 } },
      { runId: 'k1', sessionKey: 'agent:hermes:main', agentId: 'hermes', seq: 6, state: 'delta', deltaText: '0-44-generic' },
      { runId: 'k1', sessionKey: 'agent:hermes:main', agentId: 'hermes', seq: 7, stream: 'lifecycle', ts: 5_000, data: { phase: 'end', endedAt: 5_000 } },
      { runId: 'k1', sessionKey: 'agent:hermes:main', agentId: 'hermes', seq: 8, state: 'final', stopReason: 'stop', message: { role: 'assistant', content: [{ type: 'text', text: 'Linux 7.0.0-44-generic' }], timestamp: 5_000 } },
    ]);
    expect(frames.map((f) => f.event)).toEqual(['agent', 'chat', 'agent', 'agent', 'chat', 'chat', 'agent', 'chat']);
  });

  it('ends the captured abort mid-tool with a failed tool result, then aborted', () => {
    const { t, frames, terminal } = play('runs-events-abort-mid-tool');
    expect(terminal).toEqual({ kind: 'cancelled', status: 'cancelled', error: undefined });
    frames.push(...t.finish(terminal!, null));
    expect(frames.map((f) => f.payload.stream ? `agent:${f.payload.stream}:${(f.payload.data as { phase: string }).phase}` : `chat:${f.payload.state}`)).toEqual([
      'agent:lifecycle:start', 'chat:status', 'agent:tool:start', 'agent:tool:result', 'agent:lifecycle:end', 'chat:aborted',
    ]);
    expect(frames[3].payload.data).toEqual({ phase: 'result', name: 'terminal', toolCallId: 'call_9dec2b97b30540a3999612c0', isError: true });
  });

  it('ends the captured abort during the model call (a lone run.cancelled) with Hermes\' stored reply', () => {
    const { t, terminal } = play('runs-events-abort-before-tool');
    expect(terminal).toMatchObject({ kind: 'cancelled' });
    expect(t.finish(terminal!, 'Your request was not processed. Send it again if you still want me to carry it out.')[1].payload)
      .toMatchObject({ state: 'aborted', message: { content: [{ type: 'text', text: expect.stringMatching(/^Your request was not processed/) }] } });
  });

  it('ends the captured failed run with its error', () => {
    const { t, terminal } = play('runs-events-failed');
    expect(terminal).toEqual({ kind: 'failed', status: 'failed', error: expect.stringMatching(/^Unknown provider 'hsr0-no-such-provider'/) });
    expect(t.finish(terminal!, null)[1].payload).toMatchObject({ state: 'error', errorMessage: expect.stringMatching(/^Unknown provider/) });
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

  it('starts text over after replay.truncated instead of gluing it to text it does not follow', () => {
    const t = make();
    t.translate({ event: 'message.delta', delta: 'Hello ' });
    expect(t.translate({ event: 'replay.truncated', oldest_retained_seq: 9, requested_seq: 3 }).frames).toEqual([]);
    const out = t.translate({ event: 'message.delta', delta: 'end.' });
    expect(out.frames[0].payload).toMatchObject({ state: 'delta', deltaText: 'end.', replace: true, message: { content: [{ text: 'end.' }] } });
    expect(t.text).toBe('end.');
  });

  it('never numbers a frame at or below a floor it was given', () => {
    const t = make();
    t.start();
    t.advanceSeqTo(40);
    expect(t.frameSeq).toBe(40);
    expect(t.translate({ event: 'message.delta', delta: 'x' }).frames[0].payload.seq).toBe(41);
    t.advanceSeqTo(5);
    expect(t.frameSeq).toBe(41);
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

  it('caps accumulated segment length', () => {
    const t = make();
    const chunk = 'a'.repeat(100_000);
    for (let i = 0; i < 8; i++) {
      t.translate({ event: 'message.delta', delta: chunk });
    }
    expect(t.snapshot().text.length).toBe(MAX_SEGMENT_CHARS);
  });

  it('reports a long reply whole, so the deltas that follow join onto its end', () => {
    const t = make();
    const streamed = 'word '.repeat(2_500);
    t.translate({ event: 'message.delta', delta: streamed });
    expect(t.snapshot().text).toBe(streamed);
  });
});
