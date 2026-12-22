import { describe, expect, it } from 'vitest';
import { explainToolUse, fileLabel } from './explainToolUse';

const sh = (command: unknown, rest: Record<string, unknown> = {}) => explainToolUse('exec', { command, ...rest });

describe('explainToolUse', () => {
  it("uses the agent's own label for a command", () => {
    expect(explainToolUse('mcp__openclaw__exec', { command: 'gh run view 12', title: 'Read CI result' })).toBe('Read CI result');
    expect(explainToolUse('Bash', { command: 'ls', description: 'list the build output.' })).toBe('List the build output');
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

  it.each([
    ['cd /srv/app && git -C . fetch origin', 'Getting the latest changes'],
    ['git add -A && git commit -m "x" && echo ok', 'Committing changes'],
    ['set -e\ncd app\nnpm run lint', 'Checking the code style'],
    ['cat package.json && npx vitest run src/a.test.ts', 'Running the tests'],
    ['npm run test:sim', 'Running the tests'],
    ['pnpm install --frozen-lockfile', 'Installing packages'],
    ['npm run deploy', 'Running the deploy script'],
    ['python3 -m unittest discover', 'Running the tests'],
    ["python3 - <<'EOF'\nprint(1)\nEOF", 'Running a short script'],
    ['python3 scripts/night.py start', 'Running night.py'],
    ['FOO=1 sudo timeout 30 systemctl restart nerve.service', 'Restarting nerve'],
    ['systemctl --user is-active model-control.service', 'Checking model-control'],
    ['service nginx stop', 'Stopping nginx'],
    ['service nginx status', 'Checking nginx'],
    ['grep -rn "Bearer example-token" .', 'Searching the files'],
    ["sed -n '1,40p' src/App.tsx", 'Reading App.tsx'],
    ['sed -i s/a/b/ src/App.tsx', 'Editing App.tsx'],
    ['grep -rn "progress card" src', 'Searching the files for \u201cprogress card\u201d'],
    ['rg "^export (function|const)" src', 'Searching the files'],
    ['curl -s http://127.0.0.1:3080/health', 'Checking a service on this machine'],
    ['curl -s https://www.example.com/a', 'Fetching from example.com'],
    ['gh pr create --fill', 'Opening a pull request'],
    ['gh pr view 12', 'Looking at pull requests'],
    ['some-unknown-binary --flag /tmp/x', 'Running a command'],
    ['mkdir -p out && sleep 5 && cat notes.md', 'Reading notes.md'],
    ['sleep 30', 'Waiting'],
    ["cat > src/app.ts <<'EOF'\nnpm test\ngit push\nEOF", 'Writing app.ts'],
    ["python3 - <<'EOF'\nprint('git push')\nnpm run build\nEOF\ngit status", 'Running a short script'],
    ['# don\'t stop here\ngit push', 'Pushing changes'],
    ['cat a.ts > b.ts', 'Writing b.ts'],
    ['cat a.ts 2>/dev/null', 'Reading a.ts'],
    ['echo done >> build.log; python3 build.py', 'Running build.py'],
    ['python3 build.py | tee build.log', 'Running build.py'],
    ['(cd web && npm test)', 'Running the tests'],
    ['for f in *.ts; do grep -n "keep me" "$f"; done', 'Searching the files for \u201ckeep me\u201d'],
    ['grep -rnE "\\bisHeartbeat\\b" src', 'Searching the files'],
    ['cat <<< "git push"', 'Reading some files'],
    ["sed 's/a/b/' <notes.txt", 'Reading some files'],
    ['tail -n 40 /var/log/2026-12-22.log)', 'Reading 2026-12-22.log'],
    ['npm view openclaw version', 'Checking packages'],
    ['pnpm exec vitest run', 'Running the tests'],
    ['cargo fmt', 'Checking the code style'],
    ['python3 -m http.server', 'Running http.server'],
    ['git checkout -- src/a.ts', 'Undoing changes'],
    ['git checkout main', 'Switching branches'],
    ['git worktree list', 'Working with git'],
    ['git stash pop', 'Bringing back changes set aside'],
    ['curl -X POST https://api.example.com/x', 'Sending a request to api.example.com'],
    ["curl -s https://api.example.com/x -d '{}'", 'Sending a request to api.example.com'],
    ['openclaw config set a.b 1 --strict-json', 'Changing OpenClaw settings'],
    ['openclaw update status', 'Checking OpenClaw'],
    ['constructor', 'Running a command'],
    ['git constructor', 'Working with git'],
    ['', 'Running a command'],
  ])('reads %j as a purpose', (command, says) => {
    expect(sh(command)).toBe(says);
  });

  it('reads argument lists and names the project of a command it does not know', () => {
    expect(sh(['bash', '-lc', 'git push'])).toBe('Pushing changes');
    expect(sh('frobnicate', { workdir: '/home/u/projects/nerve' })).toBe('Running a command in nerve');
  });

  it.each([
    ['read', { path: 'src/features/chat/ChatPanel.tsx' }, 'Reading ChatPanel.tsx'],
    ['Read', { file_path: '/home/u/.openclaw/skills/nerve-kanban/SKILL.md' }, 'Reading the nerve-kanban skill'],
    ['edit', { path: 'src/features/chat/index.ts' }, 'Editing index.ts in chat'],
    ['write', {}, 'Writing a file'],
    ['apply_patch', { changes: [{ path: 'a/b.ts' }, { path: 'c.ts' }] }, 'Editing b.ts and 1 more file'],
    ['apply_patch', { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@' }, 'Editing a.ts'],
    ['web_search', { query: 'text shimmer css' }, 'Searching the web for \u201ctext shimmer css\u201d'],
    ['web_search', { queryUnavailable: true }, 'Searching the web'],
    ['web_search', { action: 'openPage', url: 'https://www.w3.org/TR/css' }, 'Reading a page on w3.org'],
    ['web_fetch', { url: 'not a url' }, 'Reading a page on the web'],
    ['mcp__openclaw__sessions_send', { sessionKey: 'agent:x:main' }, 'Messaging another agent'],
    ['sessions_spawn', { label: 'Review PR 12' }, 'Starting a helper: Review PR 12'],
    ['automations', { action: 'add' }, 'Changing an automation'],
    ['process', { action: 'poll' }, 'Waiting for background work'],
    ['mcp__context7__query-docs', {}, 'Using context7: query docs'],
    ['calendar_events_list', {}, 'Using calendar events list'],
    ['constructor', {}, 'Using constructor'],
    ['run_shell_command', { command: 'ls', description: 'List the build output' }, 'List the build output'],
    ['read_file', { absolute_path: '/srv/a.ts' }, 'Reading a.ts'],
    ['Grep', { pattern: 'progress card' }, 'Searching the files for \u201cprogress card\u201d'],
    ['Grep', { pattern: 'Bearer example-token' }, 'Searching the files'],
    ['Grep', { pattern: 'token=abc123' }, 'Searching the files'],
    ['write_stdin', { chars: '' }, 'Waiting for a running command'],
    ['write_stdin', { chars: 'y' }, 'Typing into a running command'],
    ['message', { action: 'read' }, 'Reading messages'],
    ['message', { action: 'send' }, 'Sending a message'],
  ])('says what %s %j does', (name, args, says) => {
    expect(explainToolUse(name, args)).toBe(says);
  });

  it('always says something, whatever the arguments are', () => {
    const odd = ['text', 7, true, [], ['a'], { command: { a: 1 } }, { path: 3 }, { changes: [null, 4] }, { queries: [{}] }, { command: "'" }, { command: '<<' }];
    for (const tool of ['exec', 'read', 'edit', 'apply_patch', 'web_search', 'web_fetch', 'process', 'message', 'grep', 'skill', '__', 'mcp__a__b']) {
      for (const args of odd) expect(explainToolUse(tool, args as never)).toMatch(/^\p{Lu}.{3,}/u);
    }
  });

  it('reads a long script quickly', () => {
    const script = `python3 - <<'EOF'\n${"print('x') | git push && ".repeat(40_000)}\nEOF`;
    const from = performance.now();
    expect(sh(script)).toBe('Running a short script');
    expect(performance.now() - from).toBeLessThan(500);
  });

  it('answers without arguments', () => {
    expect(explainToolUse('exec')).toBe('Running a command');
    expect(explainToolUse('read', null)).toBe('Reading a file');
  });
});

describe('fileLabel', () => {
  it.each([
    ['/home/u/x/README.md', 'README.md in x'],
    ['README.md', 'README.md'],
    ['src/index.css', 'index.css'],
    ['src/*.ts', 'some files'],
    ['.', 'some files'],
  ])('names %s', (path, label) => {
    expect(fileLabel(path)).toBe(label);
  });
});
