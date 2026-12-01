/** Attention's transcript of a Claude CLI thread: its tool calls count as tool use, under their bare names. */
import { describe, expect, it } from 'vitest';
import { buildTranscript } from './attention-summaries.js';

describe('buildTranscript over a Claude CLI thread', () => {
  // Shapes as claude-cli entries are recorded: lowercase toolcall beside its tool_result in one assistant
  // entry, or the result alone in a user entry; the agent's OpenClaw tools are named mcp__openclaw__<tool>
  const cliCall = (id: string, name: string, extra: unknown[] = []) => ({
    role: 'assistant',
    content: [{ type: 'toolcall', id: `toolu_${id}`, name, arguments: { command: 'ls' } }, ...extra],
    __openclaw: { id },
  });

  it('turns a run of tool-only turns into one line naming each tool without the mcp__openclaw__ prefix', () => {
    const transcript = buildTranscript([
      { role: 'user', content: 'Check the repo', __openclaw: { id: 'u1' } },
      { role: 'assistant', content: [{ type: 'thinking', thinking: '' }], __openclaw: { id: 't1' } },
      cliCall('a', 'mcp__openclaw__exec', [{ type: 'tool_result', tool_use_id: 'toolu_a', name: 'mcp__openclaw__exec', content: [{ type: 'text', text: 'ok' }] }]),
      cliCall('b', 'ToolSearch'),
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_b', content: [{ type: 'text', text: 'loaded' }] }], __openclaw: { id: 'r1' } },
      cliCall('c', 'mcp__openclaw__sessions_history'),
      { role: 'assistant', content: [{ type: 'text', text: 'All clean.' }], __openclaw: { id: 'f1' } },
    ]);

    expect(transcript?.text).toBe('User: Check the repo\nAgent used tools: exec, ToolSearch, sessions_history\nAgent: All clean.');
  });

  it('keeps a bare mcp__openclaw__ name as it is, and matches the type however it is cased', () => {
    const transcript = buildTranscript([
      { role: 'user', content: 'Go' },
      { role: 'assistant', content: [{ type: 'ToolCall', name: 'mcp__openclaw__' }, { type: 'TOOL_USE', name: 'read' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    ]);

    expect(transcript?.text).toBe('User: Go\nAgent used tools: mcp__openclaw__, read\nAgent: Done.');
  });

  it('does not take a tool result for a tool call, and a thread of results alone has nothing to summarize', () => {
    expect(buildTranscript([
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: [{ type: 'text', text: 'ok' }] }] },
      { role: 'assistant', content: [{ type: 'tool_result', tool_use_id: 'y', name: 'mcp__openclaw__exec' }] },
    ])).toBeNull();
  });

  it('still reads the pi-ai and Anthropic forms', () => {
    const transcript = buildTranscript([
      { role: 'user', content: 'Go' },
      { role: 'assistant', content: [{ type: 'toolCall', name: 'exec' }, { type: 'tool_use', name: 'read' }, { type: 'toolUse', name: 'write' }, { type: 'functionCall', name: 'grep' }] },
      { role: 'assistant', content: 'Finished.' },
    ]);

    expect(transcript?.text).toBe('User: Go\nAgent used tools: exec, read, write, grep\nAgent: Finished.');
  });
});
