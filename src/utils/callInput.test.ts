import { expect, it } from 'vitest';
import { inputOf } from './callInput';

it.each([
  ['a command, whole', 'exec', { command: 'git status --short && rm -rf ./cache\nnpm test', workdir: '/w' }, 'git status --short && rm -rf ./cache\nnpm test'],
  ['a command in a shell', 'Bash', { command: "bash -lc 'npm test'" }, 'npm test'],
  ['a script of Codex', 'exec', { input: 'text(1 + 1)' }, 'text(1 + 1)'],
  ['a command with a secret', 'exec', { command: 'curl -H "Authorization: Bearer abc" https://example.com' }, 'curl -H "Authorization: [REDACTED]" https://example.com'],
  ['what was searched for', 'web_search', { query: 'when the tests ran', count: 5 }, 'when the tests ran'],
  ['several searches', 'web_search', { queries: ['one', 'two'] }, 'one\ntwo'],
  ['an address', 'web_fetch', { url: 'https://example.com/a?b=1' }, 'https://example.com/a?b=1'],
  ['its memory', 'memory_search', { query: 'preview port' }, 'preview port'],
  ['a part of a file', 'read', { path: 'src/a.ts', offset: 10 }, 'src/a.ts\noffset: 10'],
  ['a message', 'message', { action: 'send', target: '@team', message: 'hi' }, 'action: send\ntarget: @team\nmessage: hi'],
  ['a running command', 'process', { action: 'kill', sessionId: 'a1' }, 'action: kill\nsessionId: a1'],
  ['any other tool', 'calendar_event_create', { title: 'Lunch', guests: ['a', 'b'] }, 'title: Lunch\nguests: ["a","b"]'],
  ['a tool with one text', 'Task', { prompt: 'Look around' }, 'Look around'],
  ['a file it wrote, which stands under it', 'write', { path: 'a.ts', content: 'x' }, ''],
  ['nothing', 'gateway', {}, ''],
])('shows %s', (_, name, input, text) => {
  expect(inputOf(name, input)).toBe(text);
});

it('cuts a value that would fill the page', () => {
  expect(inputOf('x', { blob: 'y'.repeat(9000) })).toHaveLength(4000);
});
