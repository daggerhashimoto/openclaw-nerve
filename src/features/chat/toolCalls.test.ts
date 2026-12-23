import { describe, expect, it } from 'vitest';
import { toolCallOf } from './toolCalls';

const raw = (name: string, input: unknown) => `**tool:** \`${name}\`\n\`\`\`json\n${JSON.stringify(input, null, 2)}\n\`\`\``;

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
