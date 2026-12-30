/**
 * A shell script as the commands it runs, to say what it is for.
 *
 * This is no shell. It follows quotes, pipes, redirects, `$(...)` and here-documents far enough to
 * tell the commands of a script from the text around them, and makes the best of what it cannot read.
 */

export interface ShellCommand {
  /** The program and its arguments, unquoted and without redirects. */
  words: string[];
  /** It serves another command: it comes after a pipe, or runs inside `$(...)`. */
  serving: boolean;
  /** The file its output goes to. */
  writes?: string;
  /** Start of the first here-document body fed to this command, if any. */
  heredoc?: string;
}

/** Enough of a here-document to inspect its purpose without copying megabytes. */
const HEREDOC_LIMIT = 4096;

/** The command being read, and what to go back to when the `$(...)` around it closes. */
interface Scope {
  words: string[];
  word: string | null;
  quote: '' | '"' | "'";
  /** What the next word is, when it is not an argument. */
  next: 'output' | 'here-document' | 'skipped' | null;
  writes?: string;
  heredocTags: string[];
  piped: boolean;
  /** Everything in here serves the command around it. */
  inner: boolean;
  closes: ')' | '`' | '';
}

function newScope(closes: Scope['closes'], inner: boolean, piped = false): Scope {
  return { words: [], word: null, quote: '', next: null, heredocTags: [], piped, inner, closes };
}

/** `2>&1`, `>&-` and `>/dev/null` send output nowhere worth naming. */
const NO_FILE = /^(?:\d|-|\/dev\/.+)$/;
const REDIRECT = /^(?:<<<|<<-?|<[&>]?|>>|>[&|]?)/;

/** Where the body and closing line of a here-document end, from the newline before its first line. */
function readHereDocument(script: string, lineEnd: number, tag: string): { bodyEnd: number; end: number } {
  let start = lineEnd + 1;
  while (start < script.length) {
    const found = script.indexOf('\n', start);
    const end = found < 0 ? script.length : found;
    if (script.slice(start, end).trim() === tag) return { bodyEnd: Math.max(lineEnd + 1, start - 1), end };
    start = end + 1;
  }
  return { bodyEnd: script.length, end: script.length };
}

/** The bracket that closes the first one from here on, or the end of the script. */
function closingBracket(script: string, from: number): number {
  let depth = 0;
  for (let i = from; i < script.length; i++) {
    if (script[i] === '(') depth += 1;
    else if (script[i] === ')' && --depth === 0) return i;
  }
  return script.length;
}

export function readShellCommands(script: string): ShellCommand[] {
  const found: ShellCommand[] = [];
  const around: Scope[] = [];
  const pendingHeredocs: { cmd: ShellCommand | null; tag: string }[] = [];
  const functions = new Set<string>();
  let scope = newScope('', false);

  const add = (text: string) => {
    scope.word = (scope.word ?? '') + text;
  };
  const endWord = () => {
    const { word, next } = scope;
    if (word === null) return;
    scope.word = null;
    scope.next = null;
    if (next === null) scope.words.push(word);
    else if (next === 'here-document') scope.heredocTags.push(word);
    else if (next === 'output' && !NO_FILE.test(word)) scope.writes = word;
  };
  const endCommand = (pipesOn = false) => {
    endWord();
    const { words, writes, heredocTags, inner, piped } = scope;
    let cmd: ShellCommand | null = null;
    if (words.length > 0) {
      cmd = { words, serving: inner || piped, ...(writes && { writes }) };
      found.push(cmd);
    }
    for (const tag of heredocTags) pendingHeredocs.push({ cmd, tag });
    scope = newScope(scope.closes, inner, pipesOn);
  };
  const open = (closes: Scope['closes'], inner: boolean) => {
    around.push(scope);
    scope = newScope(closes, inner);
  };
  /** Its output stands in the word around it, as `$`. */
  const openSubstitution = (closes: Scope['closes']) => {
    add('$');
    open(closes, true);
  };
  const close = () => {
    endCommand();
    scope = around.pop() ?? newScope('', false);
  };

  for (let i = 0; i < script.length; i++) {
    const ch = script[i];
    const after = script[i + 1];

    if (scope.quote === "'") {
      if (ch === "'") scope.quote = '';
      else add(ch);
      continue;
    }
    if (ch === '\\') {
      i += 1;
      if (after === undefined || after === '\n') continue;
      add(scope.quote && !/["\\$`]/.test(after) ? ch + after : after);
      continue;
    }
    if (ch === '`') {
      if (scope.closes === '`') close();
      else openSubstitution('`');
      continue;
    }
    if (ch === '$' && after === '(') {
      if (script[i + 2] === '(') {
        add('$');
        i = closingBracket(script, i);
      } else {
        openSubstitution(')');
        i += 1;
      }
      continue;
    }
    if (scope.quote === '"') {
      if (ch === '"') scope.quote = '';
      else add(ch);
      continue;
    }
    if (ch === "'" || ch === '"') {
      scope.quote = ch;
      add('');
      continue;
    }
    if (ch === '#' && scope.word === null) {
      const lineEnd = script.indexOf('\n', i);
      i = lineEnd < 0 ? script.length : lineEnd - 1;
      continue;
    }
    if (ch === '\n') {
      // A line that ends in a pipe goes on in the next one
      if (scope.word !== null || scope.words.length > 0 || scope.heredocTags.length > 0) endCommand();
      for (const { cmd, tag } of pendingHeredocs.splice(0)) {
        const start = i + 1;
        const { bodyEnd, end } = readHereDocument(script, i, tag);
        if (cmd && cmd.heredoc === undefined) {
          const body = script.slice(start, Math.min(bodyEnd, start + HEREDOC_LIMIT));
          if (body.trim()) cmd.heredoc = body;
        }
        i = end;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      endWord();
      continue;
    }
    // Inside `[[ ... ]]` these compare
    if (/[<>|&()]/.test(ch) && scope.words.includes('[[') && scope.words.at(-1) !== ']]') {
      add(ch);
      continue;
    }
    if (ch === '<' || ch === '>') {
      const from = scope.word !== null && /^\d$/.test(scope.word) ? scope.word : null;
      if (from !== null) scope.word = null;
      else endWord();
      if (after === '(') {
        openSubstitution(')');
        i += 1;
        continue;
      }
      const sign = REDIRECT.exec(script.slice(i, i + 3))?.[0] ?? ch;
      i += sign.length - 1;
      if (sign.startsWith('<<') && sign !== '<<<') scope.next = 'here-document';
      else scope.next = ch === '>' && (from === null || from === '1') ? 'output' : 'skipped';
      continue;
    }
    if (ch === ';') {
      endCommand();
      continue;
    }
    if (ch === '&') {
      if (after === '>') {
        endWord();
        continue;
      }
      if (after === '&') i += 1;
      endCommand();
      continue;
    }
    if (ch === '|') {
      const either = after === '|';
      if (either || after === '&') i += 1;
      endCommand(!either);
      continue;
    }
    if (ch === '(') {
      if (after === ')') {
        // `name() {` defines a function: calls to it say nothing, the commands in it do
        const name = scope.word ?? scope.words.at(-1);
        if (name) functions.add(name);
        scope = newScope(scope.closes, scope.inner);
        i += 1;
      } else if (scope.word !== null || after === '(') {
        // `files=(a b)` and `((i++))` run nothing
        i = closingBracket(script, i);
      } else {
        open(')', scope.inner);
      }
      continue;
    }
    if (ch === ')') {
      if (scope.closes === ')') close();
      // The pattern of a `case`: its commands come after it
      else scope = newScope(scope.closes, scope.inner);
      continue;
    }
    add(ch);
  }
  while (around.length > 0) close();
  endCommand();

  return found.filter((command) => !functions.has(command.words[0]));
}
