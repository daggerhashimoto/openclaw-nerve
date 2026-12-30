import { describe, expect, it } from 'vitest';
import { readShellCommands } from './shellCommands';

/** Each command as its words joined by `|`; `~` marks one that serves another, `>` the file it writes. */
const read = (script: string) => readShellCommands(script)
  .map(({ words, serving, writes }) => `${serving ? '~' : ''}${words.join('|')}${writes ? ` > ${writes}` : ''}`);

describe('readShellCommands', () => {
  it.each([
    ['git status && rm -rf x; ls || pwd', ['git|status', 'rm|-rf|x', 'ls', 'pwd']],
    ['a\nb\n\n  c', ['a', 'b', 'c']],
    ['sleep 5 & echo done', ['sleep|5', 'echo|done']],
    ['ps aux | grep "a b" |\n  wc -l', ['ps|aux', '~grep|a b', '~wc|-l']],
    ['make |& tee log', ['make', '~tee|log']],
    ["echo 'a; b' \"c && d\" e\\;f", ["echo|a; b|c && d|e;f"]],
    ['echo "say \\"hi\\" \\d"', ['echo|say "hi" \\d']],
    ['npm run \\\n  build', ['npm|run|build']],
    ["# don't\ngit push # it's fine", ['git|push']],
    ['echo a#b', ['echo|a#b']],
    ["X='a b' cmd", ['X=a b|cmd']],
    ['', []],
  ])('splits %j', (script, commands) => {
    expect(read(script)).toEqual(commands);
  });

  it.each([
    ['cat a > b', ['cat|a > b']],
    ['cat a >>b 2>&1', ['cat|a > b']],
    ['cat a 2>/dev/null', ['cat|a']],
    ['cat a 2> err.log >out.log', ['cat|a > out.log']],
    ['cmd &> all.log', ['cmd > all.log']],
    ['cmd >/dev/null 2>&1 && next', ['cmd', 'next']],
    ['sort < in.txt', ['sort']],
    ['cat <<< "git push"', ['cat']],
    ['diff <(ls a) <(ls b)', ['~ls|a', '~ls|b', 'diff|$|$']],
  ])('keeps redirects out of the words in %j', (script, commands) => {
    expect(read(script)).toEqual(commands);
  });

  it.each([
    ['X=$(git log -1)', ['~git|log|-1', 'X=$']],
    ['kill $(pgrep -f "a b")', ['~pgrep|-f|a b', 'kill|$']],
    ['echo "at $(date) in `pwd`"', ['~date', '~pwd', 'echo|at $ in $']],
    ['X="$(git log --format="%h %s")"; rm x', ['~git|log|--format=%h %s', 'X=$', 'rm|x']],
    ['echo $((1 + (2 * 3))) && ls', ['echo|$', 'ls']],
    ['(cd web && npm test) | tail', ['cd|web', 'npm|test', '~tail']],
  ])('follows what runs inside %j', (script, commands) => {
    expect(read(script)).toEqual(commands);
  });

  it.each([
    ["cat > a.ts <<'EOF'\nit's git push; rm x\nEOF\nls", ['cat > a.ts', 'ls']],
    ['cat <<-END | sh\n\trm x\n\tEND\nls', ['cat', '~sh', 'ls']],
    ['cat <<A <<B\n1\nA\n2\nB\nls', ['cat', 'ls']],
    ["git commit -m \"$(cat <<'EOF'\nFix: don't (ever)\nEOF\n)\" && git push", ['~cat', 'git|commit|-m|$', 'git|push']],
    ['cat <<EOF\nnever closed', ['cat']],
  ])('skips the text of a here-document in %j', (script, commands) => {
    expect(read(script)).toEqual(commands);
  });

  it.each([
    ['for f in *.ts; do rm "$f"; done', ['for|f|in|*.ts', 'do|rm|$f', 'done']],
    ['kb() { node kb.mjs "$@"; }; kb GET x', ['{|node|kb.mjs|$@', '}']],
    ['files=(a b); ls', ['files=', 'ls']],
    ['case $1 in start) npm start;; *) ls;; esac', ['npm|start', 'ls', 'esac']],
    ['if [[ $a =~ ^(x|y)$ && $b > 1 ]]; then ls; fi', ['if|[[|$a|=~|^(x|y)$|&&|$b|>|1|]]', 'then|ls', 'fi']],
    ['((i++)); ls', ['ls']],
  ])('reads the shell around the commands in %j', (script, commands) => {
    expect(read(script)).toEqual(commands);
  });

  it('makes the best of what is not closed', () => {
    for (const script of ["echo 'a", 'echo "a $(b', '((', ')', '`', '<<', '\\', '$(', '|||', '&&&', '>', '[[ a']) {
      expect(() => readShellCommands(script)).not.toThrow();
    }
  });

  it('attaches here-document bodies to their declaring commands', () => {
    const [py, next] = readShellCommands("python3 - <<'PY'\n# Check auth\nprint(1)\nPY\necho done");
    expect(py.words).toEqual(['python3', '-']);
    expect(py.heredoc).toBe('# Check auth\nprint(1)');
    expect(next.words).toEqual(['echo', 'done']);
    expect(next.heredoc).toBeUndefined();

    const [first, second] = readShellCommands("python3 - <<'A' && node - <<'B'\nprint(1)\nA\nconsole.log(2)\nB");
    expect(first.heredoc).toBe('print(1)');
    expect(second.heredoc).toBe('console.log(2)');
  });
});
