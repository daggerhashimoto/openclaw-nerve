import { describe, expect, it } from 'vitest';
import { authorLabelOf, explainExecFinished, explainToolUse } from './explainToolUse';
import { fileLabel } from './toolLabels';

const sh = (command: unknown, rest: Record<string, unknown> = {}) => explainToolUse('exec', { command, ...rest });

describe('explainToolUse', () => {
  it("uses the agent's own label for a command", () => {
    expect(explainToolUse('mcp__openclaw__exec', { command: 'gh run view 12', title: 'Read CI result' })).toBe('Read CI result');
    expect(explainToolUse('Bash', { command: 'ls', description: 'list the build output.' })).toBe('List the build output');
    expect(explainToolUse('run_shell_command', { command: 'ls', description: 'List it' })).toBe('List it');
    expect(explainToolUse('run_command', { command: 'npm test', toolSummary: 'Unit test execution' })).toBe('Unit test execution');
    expect(explainToolUse('execute', { CommandLine: 'grep -rn foo src', toolSummary: 'Search for foo' })).toBe('Search for foo');
    expect(explainToolUse('execute', { CommandLine: 'grep -rn foo src' })).toBe('Searching the files for “foo”');
    expect(explainToolUse('read', { Path: '/home/u/src/StepRow.tsx' })).toBe('Reading StepRow.tsx');
    expect(explainToolUse('tool', { Action: 'kill', TaskId: 'task-35' })).toBe('Stopping background work');
    expect(explainToolUse('tool', { Action: 'status', TaskId: 'task-35' })).toBe('Checking background work');
    expect(authorLabelOf({ toolSummary: 'check codex CLI' })).toBe('Check codex CLI');
    expect(explainExecFinished({ command: 'cd /u && timeout 30 openclaw codex --help', description: 'Check Codex CLI and login state' }))
      .toBe('Checked Codex CLI and login state');
    expect(explainExecFinished({ command: 'npx vitest run', toolSummary: 'Run stepGroups unit tests' }))
      .toBe('Ran stepGroups unit tests');
    expect(explainExecFinished({ command: 'npm test', toolSummary: 'Unit test execution' }))
      .toBe('Unit test execution');
    expect(explainExecFinished({ command: 'timeout 90 grep -ln "prepareSessionPatchRuntime" dist' }))
      .toBe('Searched the files for “prepareSessionPatchRuntime”');
    expect(explainExecFinished({ input: 'await tools.exec_command({cmd:"npm test"})' }))
      .toBe('Ran the tests');
  });

  it('falls back to the command when the label says nothing', () => {
    for (const title of ['', '   ', '...', 42, null]) {
      expect(sh('git status', { title })).toBe('Checking what has changed');
    }
  });

  it('keeps a label to one short line and hides secrets in it', () => {
    expect(sh('x', { title: 'Check `npm`  config\nsecond line' })).toBe('Check npm config');
    expect(sh('x', { title: 'Call with token=abc123' })).toBe('Call with token=[REDACTED]');
    expect(sh('x', { title: 'a'.repeat(400) }).length).toBe(140);
  });

  it('keeps secrets off the line without losing the commands around them', () => {
    const says = (command: string) => explainToolUse('exec', { command });
    expect(says('ls; PASSWORD="$(cat p)"; rm -rf x')).toBe('Deleting x');
    expect(says('curl "https://x.com/?auth=$A" -X DELETE')).toBe('Sending a request to x.com');
    for (const command of ['rg "token=abc123" .', 'rm token=abc123', 'cat ./password=abc123', 'curl -H "Authorization: Bearer abc123" https://me:abc123@x.com/token=abc123']) {
      expect(says(command)).not.toContain('abc123');
    }
  });

  it('reads argument lists', () => {
    expect(sh(['bash', '-lc', 'git push'])).toBe('Pushing changes');
    expect(sh('bash -lc "git status && git push"')).toBe('Pushing changes');
  });

  it.each([
    ['read', { path: 'src/features/chat/ChatPanel.tsx' }, 'Reading ChatPanel.tsx'],
    ['Read', { file_path: '/home/u/.openclaw/skills/nerve-kanban/SKILL.md' }, 'Reading the nerve-kanban skill'],
    ['read_file', { absolute_path: '/srv/a.ts' }, 'Reading a.ts'],
    ['edit', { path: 'src/features/chat/index.ts' }, 'Editing index.ts in chat'],
    ['write', {}, 'Writing a file'],
    ['apply_patch', { changes: [{ path: 'a/b.ts' }, { path: 'c.ts' }] }, 'Editing b.ts and 1 more file'],
    ['apply_patch', { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@' }, 'Editing a.ts'],
    ['apply_patch', {}, 'Editing some files'],
    ['Grep', { pattern: 'progress card' }, 'Searching the files for “progress card”'],
    ['Grep', { pattern: 'Bearer example-token' }, 'Searching the files'],
    ['Grep', { pattern: 'token=abc123' }, 'Searching the files'],
    ['web_search', { query: 'text shimmer css' }, 'Searching the web for “text shimmer css”'],
    ['web_search', { queryUnavailable: true }, 'Searching the web'],
    ['web_search', { action: 'openPage', url: 'https://www.w3.org/TR/css' }, 'Reading a page on w3.org'],
    ['web_fetch', { url: 'not a url' }, 'Reading a page on the web'],
    ['sessions_spawn', { label: 'Review PR 12' }, 'Starting a helper: Review PR 12'],
    ['mcp__openclaw__sessions_send', { sessionKey: 'agent:x:main' }, 'Messaging another agent'],
    ['write_stdin', { chars: '' }, 'Waiting for a running command'],
    ['write_stdin', { chars: 'y' }, 'Typing into a running command'],
  ])('says what %s %j does', (name, args, says) => {
    expect(explainToolUse(name, args)).toBe(says);
  });

  it.each([
    ['message', 'send', 'Sending a message'],
    ['message', 'delete', 'Deleting a message'],
    ['message', 'topic-create', 'Working with messages'],
    ['message', undefined, 'Sending a message'],
    ['subagents', 'list', 'Checking on its helpers'],
    ['subagents', 'cancel', 'Stopping a helper'],
    ['process', 'poll', 'Waiting for background work'],
    ['process', 'kill', 'Stopping background work'],
    ['process', 'constructor', 'Managing background work'],
    ['gateway', 'config.get', 'Checking OpenClaw'],
    ['gateway', 'config.schema.lookup', 'Checking OpenClaw'],
    ['gateway', 'config.patch', 'Changing OpenClaw settings'],
    ['gateway', undefined, 'Working with OpenClaw'],
    ['gateway', 'restart', 'Restarting OpenClaw'],
    ['gateway', 'update.run', 'Updating OpenClaw'],
    ['gateway', 'update.cleanup', 'Working with OpenClaw'],
    ['automations', 'list', 'Checking automations'],
    ['cron', 'remove', 'Changing an automation'],
    ['secrets', 'delete', 'Working with saved credentials'],
    ['secrets', 'other', 'Working with saved credentials'],
  ])('says what %s does by its action %s', (name, action, says) => {
    expect(explainToolUse(name, { action })).toBe(says);
  });

  it.each([
    ['calendar_event_create', 'Creating a calendar event'],
    ['calendar_events_list', 'Listing calendar events'],
    ['gmail_message_send', 'Sending a Gmail message'],
    ['gmail_message_trash', 'Deleting a Gmail message'],
    ['spotify_create_playlist', 'Creating a Spotify playlist'],
    ['spotify_list_my_playlists', 'Listing Spotify playlists'],
    ['spotify_pause', 'Pausing Spotify'],
    ['create_goal', 'Creating a goal'],
    ['file_fetch', 'Fetching a file'],
    ['github_search', 'Searching GitHub'],
    ['canvas', 'Using canvas'],
    ['constructor', 'Using constructor'],
    ['mcp__context7__query-docs', 'Using context7: query docs'],
  ])('reads an unknown tool by its name: %s', (name, says) => {
    expect(explainToolUse(name, {})).toBe(says);
  });

  it('always says something, whatever the arguments are', () => {
    const odd = [
      'text', 7, true, [], ['a'], { command: { a: 1 } }, { path: 3 }, { changes: [null, 4] }, { queries: [{}] },
      { command: "'" }, { command: '<<' }, { command: '$(' }, { action: 7 }, { url: {} },
    ];
    for (const tool of ['exec', 'read', 'edit', 'apply_patch', 'web_search', 'web_fetch', 'process', 'message', 'grep', 'skill', '__', 'mcp__a__b']) {
      for (const args of odd) expect(explainToolUse(tool, args as never)).toMatch(/^\p{Lu}.{3,}/u);
    }
    expect(explainToolUse('exec')).toBe('Running a command');
    expect(explainToolUse('read', null)).toBe('Reading a file');
  });
});

describe('fileLabel', () => {
  it.each([
    ['/home/u/x/README.md', 'README.md in x'],
    ['README.md', 'README.md'],
    ['src/index.css', 'index.css'],
    ['my notes.txt', 'my notes.txt'],
    ['src/*.ts', 'some files'],
    ['$/a.ts', 'a.ts'],
    ['.', 'some files'],
    ['', 'some files'],
  ])('names %s', (path, label) => {
    expect(fileLabel(path)).toBe(label);
  });
});
