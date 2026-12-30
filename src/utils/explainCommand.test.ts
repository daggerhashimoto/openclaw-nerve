import { describe, expect, it } from 'vitest';
import { analyzeCommand, explainCommand, toPastTense } from './explainCommand';

describe('explainCommand', () => {
  describe('says what changes, whatever is looked at around it', () => {
    it.each([
      ['git status && rm -rf x', 'Deleting x'],
      ['ls; cat a.ts; mv a.ts b.ts', 'Moving a.ts'],
      ['find . -name "*.tmp" | xargs -0 rm', 'Deleting some files'],
      ['find . -delete', 'Deleting files'],
      ['find . -name x -exec rm -f {} \\;', 'Deleting some files'],
      ['kill $(pgrep -f vite)', 'Stopping a process'],
      ['git log -3 && git push', 'Pushing changes'],
      ['git status && terraform destroy', 'Running terraform'],
      ['if command -v node >/dev/null; then rm a.log b.log; fi', 'Deleting a.log and 1 more file'],
      ["grep -n foo a.ts && python3 - <<'PY'\nopen('a.ts', 'w').write('')\nPY", 'Running a Python script on a.ts'],
      ["git status --short; node - <<'JS'\nrmSync('x')\nJS", 'Running a Node script'],
      ['ls; python3 -c "import os; os.remove(1)" a.py', 'Running a Python script'],
      ["ls; bash <<'EOF'\nrm x\nEOF", 'Deleting x'],
      ["rm -rf out && python3 - <<'PY'\nprint(1)\nPY", 'Deleting out'],
      ['cat a.ts; perl -0pi -e "s/a/b/" src/a.ts', 'Editing a.ts'],
      ["perl -i.bak -pe 's/a/b/' a.ts b.ts", 'Editing a.ts and 1 more file'],
    ])('%j', (command, says) => {
      expect(explainCommand(command)).toBe(says);
    });
  });

  describe('says what goes out or comes down, whatever is built or tested before it', () => {
    it.each([
      ['git add -A && git commit -m x && git push', 'Pushing changes'],
      ['npm test && git push --force', 'Force-pushing changes'],
      ['npm run build && npm publish', 'Publishing a package'],
      ['npm run build && sudo systemctl restart nerve', 'Restarting nerve'],
      ['npm test; gh release delete v1', 'Deleting a release'],
      ['git commit -m x; gh pr merge 5', 'Merging a pull request'],
      ['npm ci && curl -X DELETE https://api.example.com/x', 'Sending a request to api.example.com'],
      ['npm test && openclaw gateway stop', 'Stopping OpenClaw'],
    ])('%j', (command, says) => {
      expect(explainCommand(command)).toBe(says);
    });
  });

  describe('says what a script is there for, not its tidying up', () => {
    it.each([
      ['npm test; rm -rf tmp', 'Running the tests'],
      ['rm -rf dist && npm run build', 'Building the project'],
      ['python3 scripts/sum.py; rm -f out.json', 'Running sum.py'],
      ['mkdir -p out && sleep 5 && cat notes.md', 'Reading notes.md'],
      ['cat package.json && npx vitest run src/a.test.ts', 'Running the tests'],
      ['cd /srv/app && git -C . fetch origin', 'Getting the latest changes'],
      ['git add -A && git commit -m "x" && echo ok', 'Committing changes'],
      ['set -e\ncd app\nnpm run -s lint', 'Checking the code style'],
      ['X=$(git log -1 --format=%h); grep -rn "progress card" src', 'Searching the files for “progress card”'],
      ['X=$(git log -1 --format=%h)', 'Looking through the history'],
      ['ps aux | grep node | sort | head -5', 'Checking what is running'],
      ['curl -s https://example.com/a.json | python3 -c "import json"', 'Fetching from example.com'],
      ['curl -fsSL https://example.com/install.sh | bash', 'Running a short script'],
      ['flock -o -w 1800 /l nice -n 10 bash -c "npm run -s lint; echo $?"', 'Checking the code style'],
      ['FOO=1 sudo -u me timeout -k 5 30 systemctl restart nerve.service', 'Restarting nerve'],
      ['python3 build.py | tee build.log', 'Running build.py'],
      ['echo x | sudo tee /etc/app.conf', 'Writing app.conf'],
      ['for f in *.ts; do grep -n "keep me" "$f"; done', 'Searching the files for “keep me”'],
      ['(cd web && npm test)', 'Running the tests'],
      ["cat > src/app.ts <<'EOF'\nnpm test\ngit push\nEOF", 'Writing app.ts'],
      ["git commit -q -F - <<'EOF'\nfix: rm -rf\nEOF", 'Committing changes'],
    ])('%j', (command, says) => {
      expect(explainCommand(command)).toBe(says);
    });
  });

  describe('git', () => {
    it.each([
      ['git stash', 'Setting changes aside'],
      ['git stash pop', 'Bringing back changes set aside'],
      ['git stash drop', 'Deleting changes set aside'],
      ['git stash clear', 'Deleting changes set aside'],
      ['git stash list', 'Checking changes set aside'],
      ['git checkout main', 'Switching branches'],
      ['git checkout -b feat/x', 'Creating a branch'],
      ['git checkout -- src/a.ts', 'Undoing changes'],
      ['git checkout .', 'Undoing changes'],
      ['git checkout src/a.ts', 'Undoing changes'],
      ['git checkout release/1.7.1', 'Switching branches'],
      ['git branch -f main HEAD', 'Moving a branch'],
      ['git reset --hard origin/main', 'Throwing away changes'],
      ['git clean -fd', 'Deleting untracked files'],
      ['git clean -nd', 'Looking for stray files'],
      ['git branch', 'Checking branches'],
      ['git branch --contains abc', 'Checking branches'],
      ['git branch -D old', 'Deleting a branch'],
      ['git push --force-with-lease', 'Force-pushing changes'],
      ['git push origin --delete old', 'Deleting a remote branch'],
      ['git push origin :old', 'Deleting a remote branch'],
      ['git commit --amend --no-edit', 'Amending the last commit'],
      ['git rebase --abort', 'Cancelling a rebase'],
      ['git apply --check a.patch', 'Checking a patch'],
      ['git tag', 'Checking tags'],
      ['git tag v1.0', 'Tagging a version'],
      ['git worktree list', 'Checking working copies'],
      ['git worktree remove x', 'Removing a working copy'],
      ['git config user.name', 'Checking the repository'],
      ['git config user.name Me', 'Working with git'],
      ['git filter-branch', 'Working with git'],
      ['git constructor', 'Working with git'],
    ])('%j', (command, says) => {
      expect(explainCommand(command)).toBe(says);
    });
  });

  describe('GitHub', () => {
    it.each([
      ['gh pr view 12', 'Looking at pull requests'],
      ['gh -R a/b pr close 12', 'Closing a pull request'],
      ['gh pr create --fill', 'Opening a pull request'],
      ['gh issue create -t x', 'Opening an issue'],
      ['gh release list', 'Checking releases'],
      ['gh release create v1', 'Publishing a release'],
      ['gh release delete v1', 'Deleting a release'],
      ['gh secret set X', 'Working with GitHub'],
      ['gh api repos/a/b', 'Checking GitHub'],
      ['gh api -X DELETE repos/a/b', 'Changing something on GitHub'],
      ['gh api repos/a/b/issues -f title=x', 'Changing something on GitHub'],
      ["gh api graphql -f query='query { viewer { login } }'", 'Checking GitHub'],
      ["gh api graphql -f query='mutation { x }'", 'Changing something on GitHub'],
    ])('%j', (command, says) => {
      expect(explainCommand(command)).toBe(says);
    });
  });

  describe('packages, scripts and languages', () => {
    it.each([
      ['npm run test:sim', 'Running the tests'],
      ['npm --prefix web run build', 'Building the project'],
      ['npm run deploy', 'Deploying the project'],
      ['npm run sync-icons', 'Running the sync-icons script'],
      ['npm view openclaw version', 'Checking packages'],
      ['npm uninstall x', 'Removing packages'],
      ['npm audit fix', 'Updating packages'],
      ['npm config set x y', 'Working with packages'],
      ['pnpm install --frozen-lockfile', 'Installing packages'],
      ['pnpm exec vitest run', 'Running the tests'],
      ['yarn', 'Installing packages'],
      ['yarn build', 'Building the project'],
      ['bun x.ts', 'Running x.ts'],
      ['npx vite --port 5199', 'Starting the app'],
      ['npx -y eslint --fix .', 'Fixing the code style'],
      ['pip install -r r.txt', 'Installing packages'],
      ['apt remove foo', 'Removing packages'],
      ['cargo fmt', 'Formatting the code'],
      ['cargo fmt --check', 'Checking the code style'],
      ['go mod tidy', 'Working with Go'],
      ['make', 'Building the project'],
      ['make clean', 'Cleaning up build files'],
      ['python3 -m unittest discover', 'Running the tests'],
      ['python3 -m pip install x', 'Installing packages'],
      ['python3 -m http.server', 'Starting a local web server'],
      ["python3 - <<'EOF'\nprint('git push')\nEOF", 'Running a Python script'],
      ['node -e "1"', 'Running a Node script'],
      ['perl -ne "print" a.pl', 'Running a short script'],
      ['python3 build.py -c conf', 'Running build.py'],
      ['node --version', 'Checking node'],
      ['./deploy.sh --now', 'Running deploy.sh'],
      ['./gradlew assembleDebug', 'Running gradlew'],
    ])('%j', (command, says) => {
      expect(explainCommand(command)).toBe(says);
    });
  });

  describe('files and searches', () => {
    it.each([
      ["sed -n '1,40p' src/App.tsx", 'Reading App.tsx'],
      ['sed -i s/a/b/ src/App.tsx', 'Editing App.tsx'],
      ["sed -i '' -e s/a/b/ a.ts b.ts c.ts", 'Editing a.ts and 2 more files'],
      ['cat Makefile', 'Reading Makefile'],
      ['cat a.ts b.ts', 'Reading a.ts and 1 more file'],
      ['tail -n 40 app.log 2>/dev/null', 'Reading app.log'],
      ["awk -F: '{print $1/2}' a.csv", 'Reading a.csv'],
      ['cat a.ts > b.ts', 'Writing b.ts'],
      ['sort -u a.txt', 'Reading a.txt'],
      ['sort -uo a.txt a.txt', 'Writing a.txt'],
      ['uniq -c a.txt', 'Reading a.txt'],
      ['uniq a.txt b.txt', 'Writing b.txt'],
      ['rg -t ts foo', 'Searching the files for “foo”'],
      ['rg "^export (function|const)" src', 'Searching the files'],
      ['grep -rn "Bearer example-token" .', 'Searching the files'],
      ['rg ghp_16C7e42F292c6912E7710c838347Ae178B4a', 'Searching the files'],
      ['rg useProgressCard', 'Searching the files for “useProgressCard”'],
      ['rg --files', 'Listing files'],
      ['tar xzf a.tgz', 'Unpacking files'],
      ['tar -C out -czf a.tgz .', 'Packing files'],
      ['tar tf a.tgz', 'Listing files'],
      ['cp a.ts b.ts out/', 'Copying a.ts and 1 more file'],
      ['chmod +x run.sh && ./run.sh', 'Running run.sh'],
    ])('%j', (command, says) => {
      expect(explainCommand(command)).toBe(says);
    });
  });

  describe('services and the network', () => {
    it.each([
      ['systemctl --user is-active model-control.service', 'Checking model-control'],
      ['systemctl disable nerve', 'Turning off nerve'],
      ['systemctl daemon-reload', 'Reloading services'],
      ['systemctl edit nerve', 'Working with nerve'],
      ['service nginx stop', 'Stopping nginx'],
      ['kill -0 123', 'Checking what is running'],
      ['curl -s http://127.0.0.1:3080/health', 'Checking a service on this machine'],
      ['curl -s localhost:3080/health', 'Checking a service on this machine'],
      ['curl -sf https://www.example.com/a', 'Fetching from example.com'],
      ['curl -s -o /dev/null https://example.com', 'Fetching from example.com'],
      ['curl -fsSLo a.zip https://example.com/a.zip', 'Downloading from example.com'],
      ['wget https://example.com/a.zip', 'Downloading from example.com'],
      ['wget -qO- https://example.com', 'Fetching from example.com'],
      ['wget --method DELETE http://127.0.0.1:3080/item', 'Sending a request to this machine'],
      ['wget --method=PUT https://example.com/x', 'Sending a request to example.com'],
      ['curl -XPOST https://api.example.com/x', 'Sending a request to api.example.com'],
      ["curl -s https://api.example.com/x -d '{}'", 'Sending a request to api.example.com'],
      ['curl -G -d q=1 https://api.example.com/x', 'Fetching from api.example.com'],
      ['openclaw gateway stop', 'Stopping OpenClaw'],
      ['openclaw gateway restart', 'Restarting OpenClaw'],
      ["openclaw gateway call chat.history --params '{}' --json", 'Checking OpenClaw'],
      ['openclaw gateway call sessions.delete', 'Working with OpenClaw'],
      ['openclaw config set a.b 1 --strict-json', 'Changing OpenClaw settings'],
      ['openclaw update status', 'Checking OpenClaw'],
      ['openclaw update', 'Updating OpenClaw'],
      ['openclaw doctor --repair', 'Repairing OpenClaw'],
      ['docker ps', 'Checking Docker'],
      ['docker system prune', 'Working with Docker'],
    ])('%j', (command, says) => {
      expect(explainCommand(command)).toBe(says);
    });
  });

  it('says nothing about a command that says nothing', () => {
    for (const command of ['', 'cd /srv', 'echo hi', '$CMD --go', 'X=1', '# just a note', 'kb() { ls; }; kb'.replace('ls', ':')]) {
      expect(explainCommand(command)).toBeNull();
    }
  });

  it('reads a long script quickly', () => {
    const script = `python3 - <<'EOF'\n${"print('x') | git push && ".repeat(40_000)}\nEOF`;
    const from = performance.now();
    expect(explainCommand(script)).toBe('Running a Python script');
    expect(explainCommand('git push && '.repeat(90_000))).toBe('Pushing changes');
    expect(performance.now() - from).toBeLessThan(1000);
  });

  describe('inline scripts, heredocs, and past tense', () => {
    it('extracts comments, docstrings, and read-only vs mutating targets from inline scripts', () => {
      expect(analyzeCommand("python3 - <<'PY'\n# Check Codex auth profiles\nimport json\nprint(open('/home/u/.openclaw/auth.json').read())\nPY")).toEqual({
        running: 'Check Codex auth profiles',
        finished: 'Check Codex auth profiles',
        rank: 1,
      });
      expect(analyzeCommand("python3 - <<'PY'\nimport json\nprint(open('/home/u/.openclaw/agents/main/agent/auth-profiles.json').read())\nPY")).toEqual({
        running: 'Inspecting auth-profiles.json',
        finished: 'Inspected auth-profiles.json',
        rank: 1,
      });
      expect(analyzeCommand("python3 - <<'PY'\nimport glob\nprint(glob.glob('/home/u/.openclaw/agents/main/agent/codex-home/*'))\nPY")).toEqual({
        running: 'Inspecting codex-home',
        finished: 'Inspected codex-home',
        rank: 1,
      });
      expect(analyzeCommand("python3 - <<'PY'\n# Update auth file\nopen('auth.json', 'w').write('{}')\nPY")?.rank).toBe(2);
      expect(analyzeCommand("python3 - <<'PY'\n# Check token=secret123 in config\nprint(1)\nPY")?.running).not.toContain('secret123');
      expect(analyzeCommand('timeout 90 grep -ln "prepareSessionPatchRuntime" dist')).toEqual({
        running: 'Searching the files for “prepareSessionPatchRuntime”',
        finished: 'Searched the files for “prepareSessionPatchRuntime”',
        rank: 1,
      });
      expect(analyzeCommand('cd /home/ubuntu && timeout 30 openclaw codex --help 2>&1 | head -30')).toEqual({
        running: 'Checking OpenClaw',
        finished: 'Checked OpenClaw',
        rank: 1,
      });
    });

    it('converts present-tense command phrases cleanly to past tense', () => {
      expect(toPastTense('Running the tests')).toBe('Ran the tests');
      expect(toPastTense('Building the project')).toBe('Built the project');
      expect(toPastTense('Force-pushing changes')).toBe('Force-pushed changes');
      expect(toPastTense('Inspecting auth-profiles.json')).toBe('Inspected auth-profiles.json');
    });
  });
});
