import { describe, expect, it } from 'vitest';
import { toolCallOf, toolCallsOf } from './toolCalls';
import type { ChatMsg } from './types';

const raw = (name: string, input: unknown) => `**tool:** \`${name}\`\n\`\`\`json\n${JSON.stringify(input, null, 2)}\n\`\`\``;
const row = (part: Partial<ChatMsg>): ChatMsg => ({ role: 'tool', html: '', rawText: '', timestamp: new Date(0), ...part });

describe('toolCallOf', () => {
  it('reads the tool and its arguments back, also with a fence inside them', () => {
    const input = { path: 'a.md', content: '```json\n{}\n```\n' };
    expect(toolCallOf(raw('write', input))).toEqual({ name: 'write', input, failed: false });
  });

  it('keeps the name when the arguments cannot be read, and passes on a failure', () => {
    expect(toolCallOf('**tool:** `exec`\n```json\n{"command": \n```', true)).toEqual({ name: 'exec', input: {}, failed: true });
    expect(toolCallOf('**tool:** `exec`')).toEqual({ name: 'exec', input: {}, failed: false });
    expect(toolCallOf(raw('exec', ['ls']))?.input).toEqual({});
  });

  it('is null for a result', () => {
    expect(toolCallOf('**tool result:**\n```\nok\n```')).toBeNull();
    expect(toolCallOf('ok')).toBeNull();
  });
});

describe('toolCallsOf', () => {
  it('takes the calls out of rows and groups, in order', () => {
    const calls = toolCallsOf([
      row({ role: 'user', rawText: 'hi' }),
      row({ rawText: raw('read', { path: 'a' }) }),
      row({ rawText: 'x', toolGroup: [
        { html: '', preview: '', rawText: raw('exec', { command: 'ls' }), error: true }, { html: '', preview: '', rawText: raw('exec', { command: 'pwd' }) },
      ] }),
      row({ role: 'assistant', rawText: 'Done.' }),
    ]);
    expect(calls.map(({ name, failed }) => [name, failed])).toEqual([['read', false], ['exec', true], ['exec', false]]);
  });

  it('counts a failed result without its call, and leaves a good one out', () => {
    expect(toolCallsOf([row({ role: 'toolResult', rawText: 'boom', toolError: true }), row({ role: 'toolResult', rawText: 'ok' })])).toEqual([{ name: '', failed: true }]);
  });
});
