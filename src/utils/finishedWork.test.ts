import { describe, expect, it } from 'vitest';
import { describeFinishedCall, describeFinishedWork, type ToolCall, type WorkPart } from './finishedWork';

const call = (name: string, input: Record<string, unknown> = {}, failed = false): ToolCall => ({ name, input, failed });
const names = { agentName: (id: string) => ({ bo: 'Bo' })[id] };
const said = (...calls: ToolCall[]) => describeFinishedWork(calls, names)?.text;
/** The parts with mono in backticks and links in brackets. */
const marked = (parts: WorkPart[]) => parts.map((part) => (part.kind === 'text' ? part.text : part.kind === 'mono' ? `\`${part.text}\`` : `[${part.text}](${part.path})`)).join('');
const run = (command: unknown) => marked(describeFinishedWork([call('exec', { command })])!.parts);

describe('describeFinishedWork', () => {
  it.each([
    ['read', [call('read', { path: '/w/src/parser.ts' })], 'Read parser.ts'],
    ['read, often', Array.from({ length: 14 }, (_, i) => call('read', { path: `src/${i}.ts` })), 'Read 14 files'],
    ['edit', [call('edit', { path: 'src/parser.ts' })], 'Changed parser.ts'],
    ['edit, write and apply_patch', [
      call('edit', { path: 'a.ts' }), call('write', { path: 'b.ts' }), call('apply_patch', { input: '*** Begin Patch\n*** Update File: src/c.ts\n@@\n*** End Patch' }),
    ], 'Changed 3 files'],
    ['exec', [call('exec', { command: 'npm test' })], 'Ran npm test'],
    ['exec and bash', [...'abcd'].map((x) => call('exec', { command: x })).concat(call('bash', { command: 'e' })), 'Ran 5 commands'],
    ['web search', [call('web_search', { query: 'x' })], 'Searched the web'],
    ['web search, often', Array.from({ length: 3 }, () => call('web_search')), 'Searched the web 3 times'],
    ['web page', [call('web_fetch', { url: 'https://www.example.com/a/b?c' })], 'Opened example.com'],
    ['web page, often', ['a', 'b', 'c', 'd'].map((x) => call('web_fetch', { url: `https://example.com/${x}` })), 'Opened 4 pages'],
    ['memory', [call('memory_search', { query: 'x' })], 'Looked in its memory'],
    ['memory, often', [call('memory_search'), call('memory_get')], 'Looked in its memory twice'],
    ['sessions_spawn', [call('sessions_spawn', { agentId: 'bo', task: 'x' })], 'Handed one task to Bo'],
    ['sessions_spawn, often', Array.from({ length: 3 }, () => call('sessions_spawn', { agentId: 'bo' })), 'Handed over 3 tasks'],
    ['ask_user', [call('ask_user', { question: 'Which?' })], 'Asked you a question'],
    ['ask_user, often', [call('ask_user'), call('AskUserQuestion')], 'Asked you 2 questions'],
    ['cron', [call('cron', { action: 'add' })], 'Changed a cron'],
    ['cron, often', [call('cron', { action: 'update' }), call('automations', { action: 'remove' })], 'Changed 2 crons'],
    ['message', [call('message', { action: 'send' })], 'Sent a message'],
    ['message, often', [call('message', { action: 'send' }), call('message', { action: 'reply' })], 'Sent 2 messages'],
    ['any other', [call('calendar_events_list')], 'Used calendar'],
    ['any other, often', [call('calendar_events_list'), call('calendar_event_create')], 'Used calendar twice'],
  ])('says %s', (_, calls, expected) => {
    expect(said(...calls)).toBe(expected);
  });

  it('groups calls in the order in which each kind came up first', () => {
    expect(said(call('read', { path: 'a.ts' }), call('exec', { command: 'npm test' }), call('read', { path: 'b.ts' }))).toBe('Read 2 files, ran npm test');
  });

  it('names three kinds and counts the rest', () => {
    const calls = [call('read', { path: 'a.ts' }), call('edit', { path: 'a.ts' }), call('exec', { command: 'npm test' }), call('web_search')];
    expect(said(...calls)).toBe('Read a.ts, changed a.ts, ran npm test and one more');
    expect(said(...calls, call('memory_get'), call('memory_get'))).toBe('Read a.ts, changed a.ts, ran npm test and 2 more');
  });

  it('ends with what failed', () => {
    expect(said(call('exec', { command: 'npm test' }, true))).toBe('Ran npm test, 1 failed');
    expect(said(...[1, 2, 3, 4, 5].map((i) => call('exec', { command: `x${i}` }, i > 3)))).toBe('Ran 5 commands, 2 failed');
    expect(said(call('read'), call('edit'), call('exec'), call('tts'), call('web_search', {}, true))).toBe('Read a file, changed a file, ran a command and 2 more, 1 failed');
  });

  it('does not claim what did not work', () => {
    expect(said(call('edit', { path: 'a.ts' }, true))).toBe('Tried to change a.ts, 1 failed');
    expect(said(call('edit', { path: 'a.ts' }, true), call('edit', { path: 'a.ts' }))).toBe('Changed a.ts, 1 failed');
    expect(said(call('read', { path: 'a.ts' }), call('read', { path: 'b.ts' }, true))).toBe('Read a.ts, 1 failed');
    expect(said(call('read', { path: 'a.ts' }), call('message', { action: 'send' }, true))).toBe('Read a.ts, tried to send a message, 1 failed');
  });

  it('marks file names, hosts and commands, and links a file to its path', () => {
    const work = describeFinishedWork([
      call('Read', { file_path: '/home/u/w/src/parser.ts' }), call('WebFetch', { url: 'https://example.com' }), call('Bash', { command: 'npm test' }),
    ]);
    expect(work).toEqual({
      failed: 0, text: 'Read parser.ts, opened example.com, ran npm test',
      parts: [
        { kind: 'text', text: 'Read ' }, { kind: 'file', text: 'parser.ts', path: '/home/u/w/src/parser.ts' },
        { kind: 'text', text: ', opened ' }, { kind: 'mono', text: 'example.com' },
        { kind: 'text', text: ', ran ' }, { kind: 'mono', text: 'npm test' },
      ],
    });
  });

  it('counts a file or a page once, however often it was opened', () => {
    expect(said(call('read', { path: 'a.ts' }), call('read', { path: 'a.ts', offset: 200 }))).toBe('Read a.ts');
    expect(said(call('web_fetch', { url: 'https://example.com/a' }), call('web_fetch', { url: 'https://example.com/a' }))).toBe('Opened example.com');
    expect(said(call('read'), call('read'))).toBe('Read 2 files');
  });

  it('says nothing without calls, and still counts a failure that lost its call', () => {
    expect(describeFinishedWork([])).toBeNull();
    expect(said(call('', {}, true))).toBe('1 failed');
    expect(said(call('read', { path: 'a.ts' }), call('', {}, true))).toBe('Read a.ts, 1 failed');
  });
});

describe('the command it names', () => {
  it.each([
    ['cd /home/u/app && npm test', '`npm test`'],
    ['npm test 2>&1 | tail -20', '`npm test`'],
    ['npm run build > /dev/null 2>&1; echo done', '`npm run build`'],
    [['bash', '-lc', 'npm test -- parser'], '`npm test -- parser`'],
    [`/bin/bash -lc "git status --short"`, '`git status --short`'],
    ['CI=1 TOKEN=abc npm test', '`npm test`'],
    ['npm test; echo "exit $?"', '`npm test`'],
    ['git commit -m "one; two && three"', '`git commit -m "one; two && three"`'],
    ["python3 - <<'PY'\nprint(1)\nPY", 'a Python script'],
    ['curl -H "Authorization: Bearer abc" https://example.com', '`curl -H "Authorization: [REDACTED]"…`'],
    ['cd /home/u/app', '`cd ~/app`'],
    ['', 'a command'],
  ])('from %j', (command, label) => {
    const text = run(command);
    if (label.endsWith('…`')) expect(text).toMatch(/^Ran `curl -H "Authorization: \[REDACTED\]".*`$/);
    else expect(text).toBe(`Ran ${label}`);
  });

  it.each([
    ['# look first\ncat /home/u/app/a.ts\nls', 'cat ~/app/a.ts …'],
    ['git status --short && rm -rf ./cache', 'git status --short …'],
    ['cd /work/app\nset -e\nnpm ci # once\nnpm test', 'npm ci …'],
    ["cat <<'EOF' > a.txt\nrm -rf /\nEOF\nnpm test", 'cat …'],
  ])('and says that there was more in %j', (command, label) => {
    expect(run(command)).toBe(`Ran \`${label}\``);
  });

  it('cuts a long one', () => {
    const { parts } = describeFinishedWork([call('exec', { command: `node scripts/${'x'.repeat(80)}.mjs` })])!;
    expect(parts[1].text).toHaveLength(48);
    expect(parts[1].text.endsWith('…')).toBe(true);
  });
});

describe('the same work under other names', () => {
  it.each([
    ['Claude Code', [call('Read', { file_path: 'a.ts' }), call('MultiEdit', { file_path: 'a.ts' }), call('Bash', { command: 'npm test' })], 'Read a.ts, changed a.ts, ran npm test'],
    ['Claude Code, the rest', [call('NotebookEdit', { notebook_path: 'n.ipynb' }), call('WebSearch', { query: 'x' }), call('Task', { description: 'x', subagent_type: 'Explore' })], 'Changed n.ipynb, searched the web, handed over one task'],
    ['OpenClaw tools in Claude Code', [call('mcp__openclaw__memory_search'), call('mcp__openclaw__sessions_send'), call('mcp__openclaw__automations', { action: 'add' })], 'Looked in its memory, sent a message, changed a cron'],
    ['Codex', [
      call('apply_patch', { changes: [{ path: 'src/a.ts', kind: { type: 'update' } }, { path: 'src/b.ts', kind: { type: 'add' } }] }),
      call('web_search', { action: 'openPage', url: 'https://example.com/x' }), call('exec_command', { cmd: 'npm test' }),
    ], 'Changed 2 files, opened example.com, ran npm test'],
    ['Codex code mode', [call('exec', { input: 'const r = await Promise.all([tools.exec_command({cmd:"npm test"}), tools.exec_command({cmd:"npm run lint"})]);' })], 'Ran 2 commands'],
    ['a Codex search in code mode', [call('exec', { input: 'await tools.web__run({search_query:[{q:"a"},{"q":"b"}]})' })], 'Searched the web'],
    ['a Codex script', [call('exec', { input: 'text(1 + 1)' })], 'Ran a command'],
    ['Gemini', [call('read_file', { absolute_path: '/w/a.ts' }), call('run_shell_command', { command: 'ls' })], 'Read a.ts, ran ls'],
  ])('reads %s', (_, calls, expected) => {
    expect(said(...calls)).toBe(expected);
  });

  it('counts waiting for a command as part of running it', () => {
    expect(said(call('exec', { command: 'npm test' }), call('process', { action: 'poll' }), call('process', { action: 'log' }))).toBe('Ran npm test');
    expect(said(call('process', { action: 'poll' }), call('write_stdin', { chars: '' }))).toBe('Checked on a running command twice');
  });

  it('says what was really done with a running command', () => {
    expect(said(call('process', { action: 'kill', sessionId: 'a' }))).toBe('Stopped a running command');
    expect(said(call('exec', { command: 'npm start' }), call('process', { action: 'log' }), call('process', { action: 'kill' }))).toBe('Ran npm start, stopped a running command');
    expect(said(call('process', { action: 'submit' }), call('write_stdin', { chars: 'y\n' }))).toBe('Typed into a running command twice');
    expect(said(call('process', { action: 'remove' }))).toBe('Cleared away an old command');
  });

  it('claims nothing of a call that never came back, was refused, or only asked', () => {
    const ended = (end: ToolCall['end'], name: string, input: Record<string, unknown> = {}): ToolCall => ({ ...call(name, input, end === 'refused'), end });
    expect(said(ended('open', 'write', { path: 'src/billing.ts' }))).toBe('Started to change billing.ts');
    expect(said(ended('open', 'message', { action: 'send' }))).toBe('Started to send a message');
    expect(said(call('exec', { command: 'npm test' }), ended('open', 'exec', { command: 'npm run build' }))).toBe('Ran npm test, started to run npm run build');
    expect(said(ended('refused', 'exec', { command: 'git push --force' }))).toBe('Did not run git push --force');
    expect(said(ended('refused', 'exec', { command: 'a' }), ended('refused', 'exec', { command: 'b' }), call('exec', { command: 'c' }, true))).toBe('Did not run 2 commands, ran c, 1 failed');
    expect(said(ended('asked', 'exec', { command: 'npm run deploy' }))).toBe('Asked to run npm run deploy');
  });

  it('does not say that a cron changed when the agent only looked', () => {
    expect(said(call('cron', { action: 'list' }), call('cron', { action: 'runs' }))).toBe('Looked at the crons twice');
    expect(said(call('cron', { action: 'run' }))).toBe('Started a cron');
    expect(said(call('message', { action: 'read' }))).toBe('Used messages');
  });

  it.each([
    ['gmail_message_send', 'Used Gmail'], ['github_search', 'Used GitHub'], ['mcp__context7__query-docs', 'Used context7'], ['Grep', 'Used grep'],
    ['progress_card', 'Updated its plan'], ['TodoWrite', 'Updated its plan'], ['browser', 'Used browser'], ['constructor', 'Used constructor'], ['__', 'Used a tool'],
  ])('names %s', (name, expected) => {
    expect(said(call(name))).toBe(expected);
  });

  it('names an agent by its id when it has no other name, and nobody when none was named', () => {
    expect(said(call('sessions_spawn', { agentId: 'cem' }))).toBe('Handed one task to cem');
    expect(said(call('sessions_spawn'))).toBe('Handed over one task');
  });

  it('makes a sentence of any arguments', () => {
    const odd = ['text', 7, true, null, [], { command: { a: 1 } }, { path: 3 }, { changes: [null, 4] }, { urls: [1] }, { url: {} }, { action: 7 }, { input: 5 }, { agentId: {} }];
    for (const name of ['exec', 'read', 'edit', 'apply_patch', 'web_search', 'web_fetch', 'process', 'message', 'cron', 'sessions_spawn', 'x']) {
      for (const input of odd) for (const failed of [true, false]) expect(said({ name, input: input as never, failed })).toMatch(/^\p{Lu}\S* .+/u);
    }
  });
});

describe('describeFinishedCall', () => {
  it('says one step, without counting its failure', () => {
    expect(marked(describeFinishedCall(call('read', { path: 'src/a.ts' })))).toBe('Read [a.ts](src/a.ts)');
    expect(marked(describeFinishedCall(call('edit', { path: 'src/a.ts' }, true)))).toBe('Tried to change [a.ts](src/a.ts)');
    expect(describeFinishedCall(call(''))).toEqual([]);
  });

  it('keeps author titles and humanizes inline scripts and wrapped shell commands', () => {
    expect(marked(describeFinishedCall(call('Bash', { command: 'cd /u && timeout 30 openclaw codex --help', description: 'Check Codex CLI and login state' }))))
      .toBe('Checked Codex CLI and login state');
    expect(marked(describeFinishedCall(call('exec', { command: "python3 - <<'PY'\nprint(open('/home/u/auth-profiles.json').read())\nPY" }))))
      .toBe('Inspected auth-profiles.json');
    expect(marked(describeFinishedCall(call('exec', { command: 'timeout 90 grep -ln "prepareSessionPatchRuntime" dist' }))))
      .toBe('Searched the files for “prepareSessionPatchRuntime”');
    expect(marked(describeFinishedCall(call('Grep', { pattern: 'useChat' }))))
      .toBe('Searched the files for “useChat”');
  });
});

describe('the words for a call that did not end well', () => {
  const push = { command: 'git push' };
  const told = (call: ToolCall) => marked(describeFinishedCall(call));

  it('claims nothing of a command that failed but that it ran', () => {
    expect(told(call('exec', push))).toBe('Pushed changes');
    expect(told(call('exec', push, true))).toBe('Tried to push changes');
    expect(told({ ...call('exec', push), exitCode: 1 })).toBe('Tried to push changes');
    expect(told(call('exec', { command: 'npm test' }, true))).toBe('Ran the tests');
    expect(told(call('exec', { command: 'git commit -m x && git push --force' }, true))).toBe('Tried to force-push changes');
    expect(told(call('exec', { command: 'cat a.ts > b.ts' }, true))).toBe('Tried to write b.ts');
    expect(told(call('Grep', { pattern: 'foo' }, true))).toBe('Tried to search the files for “foo”');
    expect(told(call('Glob', { pattern: '*.ts' }, true))).toBe('Tried to look for files');
    expect(told(call('exec', { input: 'await tools.exec_command({cmd:"git push"})' }, true))).toBe('Tried to push changes');
  });

  it('nor of one whose author gave it a title', () => {
    const titled = (title: string, failed = true) => told(call('exec', { ...push, title }, failed));
    expect(titled('Push the branch', false)).toBe('Pushed the branch');
    expect(titled('Push the branch')).toBe('Tried to push the branch');
    expect(titled('Pushing the branch')).toBe('Tried to push the branch');
    expect(titled('Pushed the branch')).toBe('Tried to push the branch');
    expect(titled('Back up the notes')).toBe('Tried to back up the notes');
    expect(titled('Run the release')).toBe('Ran the release');
    expect(titled('Release execution')).toBe('Release execution');
  });

  it('says of one that still runs only that it began', () => {
    expect(told({ ...call('exec', { command: 'npm run build' }), stillRuns: true })).toBe('Started to build the project');
    expect(told({ ...call('exec', { command: 'npx vite' }), stillRuns: true })).toBe('Started the app');
  });

  it('keeps the same care in the sentence for all of them', () => {
    const inspect = { command: "python3 - <<'PY'\nprint(open('/w/a.json').read())\nPY" };
    expect(said(call('exec', inspect))).toBe('Inspected a.json');
    expect(said(call('exec', inspect, true))).toBe('Tried to inspect a.json, 1 failed');
    expect(said({ ...call('exec', inspect), exitCode: 1 })).toBe('Tried to inspect a.json');
  });
});

describe('the words for a command that did more than look', () => {
  it.each([
    ['git status && touch flag', 'Checked what has changed, created a file'],
    ['rg foo src > report.txt', 'Searched the files for “foo”, wrote report.txt'],
    ['ls | tee listing.txt', 'Listed files, wrote listing.txt'],
    ['mkdir -p out && cat notes.md > /dev/null && touch out/a out/b', 'Read notes.md, created a folder and more'],
    ['pwd && mkdir sample', 'Created a folder'],
    ['cat a.ts; sed -n 1,5p b.ts; cat a.ts', 'Read a.ts and 1 more file'],
    ['cat x/a.ts y/a.ts', 'Read a.ts and 1 more file'],
    ['cat a.ts src/*.ts', 'Read a.ts and other files'],
  ])('%j', (command, words) => {
    expect(marked(describeFinishedCall(call('exec', { command })))).toBe(words);
  });

  it('counts a file once under all the ways to write its path', () => {
    expect(said(call('read', { path: 'src/a.ts' }), call('read', { path: './src/a.ts' }))).toBe('Read a.ts');
    expect(said(call('read', { path: 'src/a/index.ts' }), call('read', { path: 'src/b/index.ts' }))).toBe('Read 2 files');
  });
});
