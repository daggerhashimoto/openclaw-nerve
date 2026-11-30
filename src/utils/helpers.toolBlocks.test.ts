/**
 * Tool blocks as OpenClaw's own transcript normalizer reads them: types compared
 * case-insensitively, one id from whichever key holds it, the error flag in both
 * spellings, and an MCP-served OpenClaw tool named as the tool.
 */
import { describe, it, expect } from 'vitest';
import type { ContentBlock } from '@/types';
import {
  describeToolUse,
  extractText,
  isToolCallBlock,
  isToolErrorBlock,
  isToolResultBlock,
  toolBlockId,
  toolDisplayName,
  toolResultName,
  toolResultText,
} from './helpers';

const block = (value: Record<string, unknown>) => value as unknown as ContentBlock;

describe('isToolCallBlock and isToolResultBlock', () => {
  it('read the type without regard to case, and every spelling OpenClaw accepts', () => {
    for (const type of ['toolcall', 'toolCall', 'TOOLCALL', 'tool_call', 'tooluse', 'toolUse', 'tool_use']) {
      expect(isToolCallBlock(block({ type }))).toBe(true);
      expect(isToolResultBlock(block({ type }))).toBe(false);
    }
    for (const type of ['toolresult', 'toolResult', 'tool_result', 'TOOL_RESULT']) {
      expect(isToolResultBlock(block({ type }))).toBe(true);
      expect(isToolCallBlock(block({ type }))).toBe(false);
    }
  });

  it('leave other blocks alone', () => {
    for (const type of ['text', 'image', 'thinking', 'tool_reference', 'subagent_completion', 'tool', undefined]) {
      expect(isToolCallBlock(block({ type }))).toBe(false);
      expect(isToolResultBlock(block({ type }))).toBe(false);
    }
  });
});

describe('toolBlockId', () => {
  it('finds the id under each key a transcript writer uses', () => {
    expect(toolBlockId(block({ type: 'toolcall', id: 'a' }))).toBe('a');
    expect(toolBlockId(block({ type: 'tool_result', tool_use_id: 'b' }))).toBe('b');
    expect(toolBlockId(block({ type: 'tool_result', toolUseId: 'c' }))).toBe('c');
    expect(toolBlockId(block({ type: 'tool_result', tool_call_id: 'd' }))).toBe('d');
    expect(toolBlockId(block({ type: 'toolResult', toolCallId: 'e' }))).toBe('e');
  });

  it('prefers the key that names a call over a plain id', () => {
    expect(toolBlockId(block({ type: 'tool_result', id: 'own', tool_use_id: 'call' }))).toBe('call');
  });

  it('is undefined when the block names no id', () => {
    expect(toolBlockId(block({ type: 'tool_result', content: 'x' }))).toBeUndefined();
    expect(toolBlockId(block({ type: 'tool_result', tool_use_id: '' }))).toBeUndefined();
  });
});

describe('isToolErrorBlock', () => {
  it('reads isError and is_error', () => {
    expect(isToolErrorBlock(block({ type: 'tool_result', is_error: true }))).toBe(true);
    expect(isToolErrorBlock(block({ type: 'toolResult', isError: true }))).toBe(true);
    expect(isToolErrorBlock(block({ type: 'tool_result', isError: false, is_error: true }))).toBe(false);
    expect(isToolErrorBlock(block({ type: 'tool_result' }))).toBe(false);
  });
});

describe('tool names', () => {
  it('shows mcp__openclaw__<tool> as <tool> and nothing else', () => {
    expect(toolDisplayName('mcp__openclaw__exec')).toBe('exec');
    expect(toolDisplayName('mcp__openclaw__')).toBe('mcp__openclaw__');
    expect(toolDisplayName('mcp__github__create_issue')).toBe('mcp__github__create_issue');
    expect(toolDisplayName('ToolSearch')).toBe('ToolSearch');
  });

  it('names the tool of a result from toolName or, as Claude CLI writes it, name', () => {
    expect(toolResultName(block({ type: 'toolResult', toolName: 'read' }))).toBe('read');
    expect(toolResultName(block({ type: 'tool_result', name: 'mcp__openclaw__exec' }))).toBe('exec');
    expect(toolResultName(block({ type: 'tool_result' }))).toBeUndefined();
  });

  it('describes an OpenClaw MCP tool as the tool does, with the one it would have natively', () => {
    expect(describeToolUse('mcp__openclaw__exec', { command: 'ls -la' })).toBe(describeToolUse('exec', { command: 'ls -la' }));
    expect(describeToolUse('mcp__openclaw__sessions_search', { query: 'port' })).toBe('searching sessions: port');
    expect(describeToolUse('mcp__openclaw__subagents', {})).toBe('using subagents');
  });
});

describe('toolResultText', () => {
  it('reads the names of the tools a ToolSearch result loaded', () => {
    expect(toolResultText(block({
      type: 'tool_result',
      content: [
        { type: 'tool_reference', tool_name: 'mcp__openclaw__gateway' },
        { type: 'tool_reference', tool_name: 'WebFetch' },
      ],
    }))).toBe('Loaded tools: gateway, WebFetch');
  });

  it('puts the loaded tools after any text the result holds', () => {
    expect(toolResultText(block({
      type: 'tool_result',
      content: [
        { type: 'text', text: 'Two tools matched.' },
        { type: 'tool_reference', tool_name: 'mcp__openclaw__cron' },
      ],
    }))).toBe('Two tools matched.\nLoaded tools: cron');
  });

  it('still reads text parts, a string and an empty list as before', () => {
    expect(toolResultText(block({ type: 'tool_result', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }))).toBe('a\nb');
    expect(toolResultText(block({ type: 'tool_result', content: 'plain' }))).toBe('plain');
    expect(toolResultText(block({ type: 'tool_result', content: [] }))).toBe('');
  });
});

describe('extractText', () => {
  it('shows a lowercase toolcall as the tool call it is', () => {
    const text = extractText({
      role: 'assistant',
      content: [block({ type: 'toolcall', id: 'a', name: 'ToolSearch', arguments: { query: 'select:x' } })],
    });
    expect(text).toContain('**tool:** `ToolSearch`');
  });
});
