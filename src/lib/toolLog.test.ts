import { describe, expect, it } from 'vitest';
import type { ContentBlock } from '@/types';
import { describeToolUse } from '@/utils/helpers';
import { describeLoggedToolCalls } from './toolLog';

const blocks = (list: unknown[]) => list as ContentBlock[];
const always = () => true;

describe('describeLoggedToolCalls', () => {
  it('reads a Claude CLI call: lowercase toolcall, an mcp__openclaw__ name, arguments as an object', () => {
    const lines = describeLoggedToolCalls(blocks([
      { type: 'toolcall', id: 'toolu_01', name: 'mcp__openclaw__exec', caller: { type: 'direct' }, arguments: { command: 'git status', title: 'Check the tree' } },
    ]), always);

    expect(lines).toEqual([describeToolUse('exec', { command: 'git status', title: 'Check the tree' })]);
    expect(lines[0]).not.toContain('mcp__');
  });

  it('skips the results a Claude CLI entry carries beside its calls', () => {
    const lines = describeLoggedToolCalls(blocks([
      { type: 'toolcall', id: 'toolu_02', name: 'mcp__openclaw__read', arguments: { path: 'src/app.ts' } },
      { type: 'tool_result', tool_use_id: 'toolu_02', name: 'mcp__openclaw__read', content: [{ type: 'text', text: 'file body' }] },
      { type: 'text', text: 'Reading it.' },
    ]), always);

    expect(lines).toEqual([describeToolUse('read', { path: 'src/app.ts' })]);
  });

  it('still reads pi-ai and Anthropic calls: toolCall with arguments, tool_use with input', () => {
    const lines = describeLoggedToolCalls(blocks([
      { type: 'toolCall', id: 'c1', name: 'exec', arguments: { command: 'ls' } },
      { type: 'tool_use', id: 'c2', name: 'read', input: { path: 'notes.md' } },
      { type: 'toolCall', id: 'c3', name: 'exec', arguments: '{"command":"pwd"}' },
    ]), always);

    expect(lines).toEqual([
      describeToolUse('exec', { command: 'ls' }),
      describeToolUse('read', { path: 'notes.md' }),
      describeToolUse('exec', { command: 'pwd' }),
    ]);
  });

  it('asks once per call, with the call\'s id (its name when it has none), and leaves out calls already logged', () => {
    const asked: string[] = [];
    const seen = new Set(['toolu_03']);
    const lines = describeLoggedToolCalls(blocks([
      { type: 'toolcall', id: 'toolu_03', name: 'mcp__openclaw__exec', arguments: { command: 'a' } },
      { type: 'toolcall', id: 'toolu_04', name: 'mcp__openclaw__exec', arguments: { command: 'b' } },
      { type: 'toolCall', name: 'read', arguments: { path: 'c.md' } },
    ]), (id) => { asked.push(id); return !seen.has(id); });

    expect(asked).toEqual(['toolu_03', 'toolu_04', 'read']);
    expect(lines).toEqual([describeToolUse('exec', { command: 'b' }), describeToolUse('read', { path: 'c.md' })]);
  });

  it('skips a call with no name and malformed arguments', () => {
    expect(describeLoggedToolCalls(blocks([{ type: 'toolcall', id: 'x', arguments: {} }]), always)).toEqual([]);
    expect(describeLoggedToolCalls(blocks([{ type: 'toolCall', id: 'y', name: 'exec', arguments: '{not json' }]), always)).toEqual([describeToolUse('exec', {})]);
  });
});
