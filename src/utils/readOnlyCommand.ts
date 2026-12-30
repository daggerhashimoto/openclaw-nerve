/**
 * Whether a shell command can only have looked at things.
 *
 * `explainCommand` says what a command is for and makes the best of what it cannot read. This answers yes
 * only when every part of the command is known to change nothing: each program is on a list, each option
 * that could write or run something is refused, and shell this file does not follow is a no. A wrong no
 * costs a step its place in a group. A wrong yes would hide a change under "Read 2 files".
 */
import { isReadOnlyPython } from './readOnlyPython';

interface SimpleCommand {
  words: string[];
  /** What a here-document gives it to read. */
  heredoc?: string;
}

/** Stands in a word for what the shell puts there: a variable, or the output of another command. */
const FILLED_IN = '\uE000';
const NOWHERE = /^\/dev\/(?:null|stdout|stderr|tty)$/;

/** Every command in a script, also those inside `$(...)`; null when it holds anything not followed here. */
function commandsIn(script: string): SimpleCommand[] | null {
  const found: SimpleCommand[] = [];
  const awaited: { command: SimpleCommand; tag: string; tabs: boolean; plain: boolean }[] = [];
  let i = 0;

  const hereDocuments = (): boolean => {
    for (const { command, tag, tabs, plain } of awaited.splice(0)) {
      const body: string[] = [];
      for (;;) {
        if (i >= script.length) return false;
        const end = script.indexOf('\n', i);
        const line = script.slice(i, end < 0 ? script.length : end);
        i = end < 0 ? script.length : end + 1;
        if ((tabs ? line.replace(/^\t+/, '') : line) === tag) break;
        body.push(line);
      }
      const text = body.join('\n');
      // Without quotes around its tag the shell fills the text in, and runs what stands in it
      if (!plain && /[`$]/.test(text)) return false;
      command.heredoc = text;
    }
    return true;
  };

  /** Reads up to the end, or to the bracket that closes a `$(`. */
  const read = (inner: boolean): boolean => {
    let command: SimpleCommand = { words: [] };
    let word: string | null = null;
    let quoted = false;
    let next: 'output' | 'input' | 'tag' | 'tabbed tag' | null = null;

    const endWord = (): boolean => {
      if (word === null) return true;
      if (next === null) command.words.push(word);
      else if (next === 'output' && !NOWHERE.test(word) && !/^(?:&\d+|&-)$/.test(word)) return false;
      else if (next === 'tag' || next === 'tabbed tag') awaited.push({ command, tag: word, tabs: next === 'tabbed tag', plain: quoted });
      word = null;
      quoted = false;
      next = null;
      return true;
    };
    const endCommand = (): boolean => {
      if (!endWord() || next !== null) return false;
      if (command.words.length > 0) found.push(command);
      command = { words: [] };
      return true;
    };
    /** After a `$`: what the shell puts in its place. */
    const fillIn = (): boolean => {
      if (script.startsWith('((', i)) return false;
      if (script[i] === '(') {
        i += 1;
        if (!read(true)) return false;
      } else {
        const name = /^(?:\{\w+\}|\w+|[?$@#*!-])/.exec(script.slice(i, i + 80));
        if (!name) {
          word = `${word ?? ''}$`;
          return !/['"{]/.test(script[i] ?? '');
        }
        i += name[0].length;
      }
      word = (word ?? '') + FILLED_IN;
      return true;
    };

    while (i < script.length) {
      const char = script[i];
      i += 1;
      if (char === "'") {
        const end = script.indexOf("'", i);
        if (end < 0) return false;
        word = (word ?? '') + script.slice(i, end);
        quoted = true;
        i = end + 1;
      } else if (char === '"') {
        word ??= '';
        quoted = true;
        while (script[i] !== '"') {
          if (i >= script.length || script[i] === '`') return false;
          const at = script[i];
          i += 1;
          if (at === '\\') {
            word += /["\\$`]/.test(script[i] ?? '') ? script[i] : script[i] === '\n' ? '' : at + (script[i] ?? '');
            i += 1;
          } else if (at === '$' && script[i] !== '"') {
            if (!fillIn()) return false;
          } else word += at;
        }
        i += 1;
      } else if (char === '\\') {
        if (script[i] !== '\n') word = (word ?? '') + (script[i] ?? '');
        quoted = true;
        i += 1;
      } else if (char === '$') {
        if (!fillIn()) return false;
      } else if (char === '#' && word === null) {
        while (i < script.length && script[i] !== '\n') i += 1;
      } else if (char === '\n') {
        if (!endCommand() || !hereDocuments()) return false;
      } else if (/\s/.test(char)) {
        if (!endWord()) return false;
      } else if (char === ';') {
        if (script[i] === ';' || !endCommand()) return false;
      } else if (char === '|') {
        if (script[i] === '|' || script[i] === '&') i += 1;
        if (!endCommand()) return false;
      } else if (char === '&' && script[i] === '&') {
        i += 1;
        if (!endCommand()) return false;
      } else if (char === '&' && script[i] === '>') {
        if (!endWord()) return false;
      } else if (char === ')' && inner) {
        return endCommand();
      } else if (char === '>') {
        if (word !== null && !quoted && /^\d+$/.test(word)) word = null;
        if (!endWord() || next !== null) return false;
        if (script[i] === '>' || script[i] === '|') i += 1;
        else if (script[i] === '&') {
          i += 1;
          // `>&2` goes to another stream, `>&name` to a file
          if (/[\d-]/.test(script[i] ?? '')) word = '&';
        }
        next = 'output';
      } else if (char === '<') {
        if (word !== null && !quoted && /^\d+$/.test(word)) word = null;
        if (!endWord() || next !== null || /[>(]/.test(script[i] ?? '')) return false;
        const sign = /^(?:<<|<-|<|&)?/.exec(script.slice(i))?.[0] ?? '';
        i += sign.length;
        next = sign === '<' ? 'tag' : sign === '<-' ? 'tabbed tag' : 'input';
      } else if (/[`()&]/.test(char)) {
        return false;
      } else word = (word ?? '') + char;
    }
    return !inner && endCommand();
  };

  return read(false) && awaited.length === 0 ? found : null;
}

// ─── Options ───

type Reads = (args: string[], command: SimpleCommand) => boolean;
const NO_MORE: SimpleCommand = { words: [] };

/** A word that is an option nobody saw, or could turn into one: `$ARGS`, `--$NAME`. The value in `--format="$X"` is none. */
const isUnseen = (arg: string) => arg.startsWith(FILLED_IN) || (arg.startsWith('-') && arg.split('=', 1)[0].includes(FILLED_IN));

/**
 * The words that are no options. Null when an option is not among the harmless ones, or when a word the
 * shell fills in could be one. `valued` are the options whose value is the next word.
 */
function operandsWith(args: readonly string[], plain: RegExp, valued?: RegExp): string[] | null {
  const words: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (isUnseen(arg)) return null;
    if (!arg.startsWith('-') || arg === '-') words.push(arg);
    else if (valued?.test(arg)) i += 1;
    else if (!plain.test(arg)) return null;
  }
  return words;
}

/** Fine with any words but these. */
const without = (refused: RegExp): Reads => (args) => !args.some((arg) => isUnseen(arg) || refused.test(arg));

// ─── Files and texts ───

/** What `sed` may be told to do: print, delete, stop, or replace in what it prints. */
const SED_ADDRESS = String.raw`(?:\d+|\$|/(?:[^/\\\n]|\\.)+/)`;
const SED_SCRIPT = new RegExp(String.raw`^\s*(?:${SED_ADDRESS}(?:,(?:\+?${SED_ADDRESS}))?\s*!?)?\s*(?:[pdq=]|s([/|#,])(?:(?!\1)[^\\\n]|\\.)*\1(?:(?!\1)[^\\\n]|\\.)*\1[gpI\d]*)?\s*$`);

const sed: Reads = (args) => {
  const scripts: string[] = [];
  const rest = args.filter((arg, i) => {
    if (/^-[nErsuz]*e$/.test(args[i - 1] ?? '')) scripts.push(arg);
    return !/^-[nErsuz]*e$/.test(arg) && !/^-[nErsuz]*e$/.test(args[i - 1] ?? '');
  });
  const words = operandsWith(rest, /^(?:-[nErsuz]+|--(?:quiet|silent|regexp-extended|null-data|separate))$/);
  if (!words) return false;
  if (scripts.length === 0) scripts.push(words.shift() ?? '\n');
  return scripts.every((script) => script.trim() !== '' && script.split(';').every((part) => SED_SCRIPT.test(part)));
};

const awk: Reads = (args) => {
  const words = operandsWith(args, /^-(?:F|v).+$/, /^-[Fv]$/);
  // It writes with `>`, runs commands with `|` and system(), and takes in other scripts with `@`
  return words !== null && words.length > 0 && !words[0].includes(FILLED_IN) && !/[>|@]|\bsystem\b/.test(words[0].replaceAll('||', ''));
};

const find: Reads = (args) => {
  const at = args.findIndex((arg) => /^-(?:exec|execdir)$/.test(arg));
  if (at < 0) return without(/^-(?:delete|ok|okdir|f(?:print|ls).*)$/)(args, NO_MORE);
  const end = args.findIndex((arg, i) => i > at && (arg === ';' || arg === '+'));
  return end > at && XARGS_READS.has(args[at + 1]) && readsOnly({ words: args.slice(at + 1, end) }) && find([...args.slice(0, at), ...args.slice(end + 1)], NO_MORE);
};

/** What may be given words nobody saw. */
const XARGS_READS = new Set('cat head tail wc ls stat du grep egrep fgrep rg basename dirname realpath sha256sum md5sum echo'.split(' '));

const xargs: Reads = (args) => {
  let at = 0;
  while (/^-/.test(args[at] ?? '')) {
    if (/^-[nIPLd]$/.test(args[at])) at += 1;
    else if (!/^-(?:0|r|0r|r0|[nPL]\d+|I\S+|d\S+)$/.test(args[at])) return false;
    at += 1;
  }
  return args.length === at || (XARGS_READS.has(args[at]) && readsOnly({ words: args.slice(at) }));
};

// ─── Git and GitHub ───

const GIT_READS = new Set((
  'status diff log show blame shortlog grep ls-files ls-tree ls-remote rev-parse rev-list merge-base cat-file describe '
  + 'for-each-ref show-ref check-ignore name-rev diff-tree diff-index count-objects whatchanged cherry range-diff version'
).split(' '));

const GIT_LISTS = /^(?:-[arlvn]+|-n\d+|--(?:all|remotes|list|show-current|no-color|column|ignore-case)|--(?:sort|format|color|column)=.*|--(?:(?:no-)?(?:contains|merged)|points-at)=.*)$/;
const GIT_LISTS_BY = /^--(?:sort|format|(?:no-)?(?:contains|merged)|points-at)$/;

const git: Reads = (all) => {
  let at = 0;
  while (/^-/.test(all[at] ?? '')) {
    if (all[at] === '-C') at += 1;
    else if (!/^(?:--no-pager|-P|--(?:git-dir|work-tree)=.+)$/.test(all[at])) return false;
    at += 1;
  }
  const [verb, ...args] = all.slice(at);
  const [sub] = args;
  switch (verb) {
    case 'branch':
    case 'tag': {
      const words = operandsWith(args, GIT_LISTS, GIT_LISTS_BY);
      // A name makes a new one, unless the command says that it lists
      return words !== null && (words.length === 0 || args.some((arg) => /^(?:-l|--list)$/.test(arg)));
    }
    case 'reflog': return sub === undefined || sub === 'show' || /^(?:-|HEAD)/.test(sub);
    case 'stash': return sub === 'list' || sub === 'show';
    case 'worktree': return sub === 'list';
    case 'remote': return args.length === 0 || (args.length === 1 && sub === '-v') || sub === 'show' || sub === 'get-url';
    case 'config': {
      const words = operandsWith(args, /^(?:-[lz]|--(?:global|local|system|worktree|list|get|get-all|get-regexp|show-origin|show-scope|name-only|null|includes|bool|int|type=.*|file=.*))$/, /^(?:-f|--file)$/);
      if (!words) return false;
      return args.some((arg) => /^(?:-l|--list|--get.*)$/.test(arg)) || words.length === 1;
    }
    default:
      return GIT_READS.has(verb) && without(/^(?:--(?:output(?:=.*)?|ext-diff|open-files-in-pager.*|upload-pack.*|exec.*)|.*::.*)$/)(args, NO_MORE)
        && !(verb === 'grep' && args.some((arg) => arg.startsWith('-O')));
  }
};

const GH_READS = new Set([
  'pr view', 'pr list', 'pr diff', 'pr status', 'pr checks', 'issue view', 'issue list', 'issue status', 'run view', 'run list', 'run watch',
  'workflow list', 'workflow view', 'release view', 'release list', 'repo view', 'repo list', 'label list', 'auth status',
  'search code', 'search commits', 'search issues', 'search prs', 'search repos',
]);

const gh: Reads = (all) => {
  const args = /^(?:-R|--repo)$/.test(all[0] ?? '') ? all.slice(2) : all;
  if (args[0] !== 'api') return GH_READS.has(`${args[0]} ${args[1]}`) && without(/^(?:-w|--web)$/)(args, NO_MORE);
  const method = args.findIndex((arg) => /^(?:-X|--method)$/.test(arg));
  const rest = method >= 0 && args[method + 1] === 'GET' ? args.filter((_, i) => i !== method && i !== method + 1) : args;
  // Without data and another method it only asks. GraphQL sends its question as data
  const words = operandsWith(rest.slice(1), /^(?:-i|--(?:paginate|slurp|include|silent|verbose)|--(?:jq|template|header|hostname|cache)=.*)$/, /^(?:-[qtHp]|--(?:jq|template|header|hostname|cache|preview))$/);
  return words?.length === 1 && words[0] !== 'graphql';
};

// ─── The network, services and OpenClaw ───

/** Asks for a page and prints it, or throws it away. */
const curl: Reads = (args) => {
  const rest: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const special = /^(?:-([sSfLkIiGgNv46#]*)([owX])|--(output|write-out|request))$/.exec(args[i]);
    if (!special) {
      rest.push(args[i]);
      continue;
    }
    i += 1;
    const value = args[i] ?? '';
    const kind = special[2] ?? special[3];
    const harmless = kind === 'o' || kind === 'output' ? value === '-' || value === '/dev/null'
      : kind === 'X' || kind === 'request' ? /^(?:GET|HEAD)$/.test(value)
        : !/%output|^@/.test(value);
    if (!harmless) return false;
  }
  const words = operandsWith(
    rest,
    /^(?:-[sSfLkIiGgNv46#]+|--(?:silent|show-error|fail|fail-with-body|location|head|include|compressed|insecure|verbose|no-buffer|globoff|ipv4|ipv6)|--(?:max-time|connect-timeout|retry|retry-delay|url)=.*)$/,
    /^(?:-[sSfLkIiGgNv46#]*[HmAue]|--(?:header|max-time|connect-timeout|retry|retry-delay|retry-max-time|user-agent|user|resolve|url|referer))$/,
  );
  return words !== null;
};

const systemctl: Reads = (args) => {
  const words = operandsWith(
    args,
    /^(?:-[alq]+|--(?:user|system|no-pager|all|full|value|plain|quiet|no-legend|failed)|--(?:property|type|state|lines|output)=.*)$/,
    /^(?:-[pnto]|--(?:property|type|state|lines|output))$/,
  );
  return words !== null && /^(?:status|show|cat|is-active|is-enabled|is-failed|list-units|list-unit-files|list-timers|list-sockets|list-dependencies)$/.test(words[0] ?? '');
};

const journalctl: Reads = (args) => operandsWith(
  args,
  /^(?:-[unptgokbS]\S+|-[xeafrqkb]+|--(?:user|system|no-pager|boot|dmesg|reverse|catalog|quiet|utc|no-hostname|all|disk-usage|list-boots)|--(?:unit|user-unit|since|until|lines|output|priority|grep|boot|identifier)=.*)$/,
  /^(?:-[xeafrqkb]*[untpgoSU]|--(?:unit|user-unit|since|until|lines|output|priority|grep|identifier))$/,
) !== null;

const OPENCLAW_READS = /^(?:list|status|get|show|info|history|search|logs|check|validate|health|preview|runs|usage)$/;

const openclaw: Reads = (args) => {
  const words = operandsWith(args, /^--(?:json|all|verbose|no-color|deep|follow|plain|params=.*|timeout=.*|limit=.*|url=.*)$/, /^--(?:params|timeout|token|url|limit|agent|session|id)$/);
  if (!words) return false;
  const [noun, verb, name] = words;
  return OPENCLAW_READS.test((noun === 'gateway' && verb === 'call' ? name?.split('.').at(-1) : verb ?? noun) ?? '');
};

// ─── Every program ───

/** They only print, whatever their options. */
const PRINTS = new Set((
  'cat head tail wc nl tac cut tr strings od comm join paste fold fmt expand rev basename dirname realpath readlink stat du df ls pwd id whoami '
  + 'uname nproc uptime free printenv which type whereis true false : test [ [[ seq sleep echo printf read cd pushd popd set exit break continue '
  + 'ps pgrep pidof lsof sha256sum sha1sum md5sum cksum diff cmp jq zcat grep egrep fgrep zgrep dig nslookup host ping'
).split(' '));

const python: Reads = (args, { heredoc }) => {
  const at = args.findIndex((arg) => !/^-[uIBSsE]+$/.test(arg));
  const [first, code] = at < 0 ? [] : args.slice(at);
  if (first === '-m') return code === 'json.tool' && args.slice(at + 2).filter((arg) => !arg.startsWith('--')).length <= 1;
  const given = first === '-c' ? code : first === undefined || first === '-' ? heredoc : undefined;
  return given !== undefined && !given.includes(FILLED_IN) && isReadOnlyPython(given);
};

const shell: Reads = (args, { heredoc }) => {
  const given = args.length === 2 && /^-[a-z]*c$/.test(args[0]) ? args[1] : args.length === 0 ? heredoc : undefined;
  return given !== undefined && !given.includes(FILLED_IN) && isReadOnlyCommand(given);
};

const packages: Reads = ([verb, ...args]) => /^(?:view|info|show|ls|list|why|explain|outdated|search|root|prefix)$/.test(verb ?? '') && without(/^--(?:fix|script-shell)/)(args, NO_MORE);

const CHECKED: Record<string, Reads> = {
  sed, awk, gawk: awk, mawk: awk, find, xargs, git, gh, curl, systemctl, journalctl, openclaw,
  python, python3: python, bash: shell, sh: shell, zsh: shell, npm: packages, pnpm: packages,
  fd: without(/^(?:-[a-zA-Z]*[xX].*|--exec.*)$/),
  rg: without(/^--(?:pre|hostname-bin)/),
  tree: without(/^-[a-zA-Z]*o/),
  file: without(/^(?:-[a-zA-Z]*C|--compile)/),
  ss: without(/^(?:-[a-zA-Z]*K|--kill)/),
  sort: without(/^(?:-[a-zA-Z]*o|--(?:o|comp))/),
  // Given a second file they write it
  uniq: (args) => (operandsWith(args, /^-(?:[a-zA-Z]+|[fsw]\d+)$|^--/, /^-[fsw]$/)?.length ?? 2) < 2,
  date: (args) => operandsWith(args, /^(?:-(?:u|R|I\w*)|--(?:utc|date=.*|iso-8601.*|rfc-.*))$/, /^(?:-[dr]|--date)$/)?.every((word) => word.startsWith('+')) ?? false,
  hostname: (args) => args.every((arg) => /^-[fsiI]$/.test(arg)),
  docker: ([verb]) => /^(?:ps|images|logs|inspect|version|info|top|port|history)$/.test(verb ?? ''),
  crontab: (args) => args.length === 1 && args[0] === '-l',
};

/** Asked for nothing but their help or version, these print it. */
const EXPLAINS_ITSELF = new Set([...Object.keys(CHECKED), 'node', 'yarn', 'bun', 'cargo', 'go', 'ruby', 'php', 'perl', 'tsc', 'make', 'claude', 'codex', 'opencode']);
/** These explain a command of theirs too, instead of running it. An interpreter would hand `--help` to the script. */
const EXPLAINS_COMMANDS = new Set(['openclaw', 'git', 'gh', 'npm', 'systemctl', 'claude', 'codex', 'opencode']);

function onlyExplains(program: string, args: readonly string[]): boolean {
  if (!/^--(?:help|version)$/.test(args.at(-1) ?? '')) return false;
  return args.length === 1 ? EXPLAINS_ITSELF.has(program) : EXPLAINS_COMMANDS.has(program) && args.slice(0, -1).every((arg) => /^\w[\w:.-]*$/.test(arg));
}

/** What runs another command and changes nothing itself: its options, and how many words of its own come first. */
const WRAPPERS: Record<string, { plain?: RegExp; valued?: RegExp; own?: number }> = {
  timeout: { plain: /^(?:-[ks]\S+|--(?:foreground|preserve-status|kill-after=.*|signal=.*))$/, valued: /^-[ks]$/, own: 1 },
  nice: { plain: /^-(?:n?-?\d+)$/, valued: /^-n$/ },
  ionice: { plain: /^-[cn]\d$/, valued: /^-[cn]$/ },
  stdbuf: { plain: /^-[ioe]\S+$/, valued: /^-[ioe]$/ },
  sudo: { plain: /^-[nHE]$/, valued: /^-u$/ },
  command: {}, time: {},
  '!': {}, if: {}, then: {}, elif: {}, else: {}, while: {}, until: {}, do: {},
};

/** Programs take their orders from names in capitals (`PATH`, `GIT_PAGER`), and these say only how to print. */
const HARMLESS_NAME = /^(?:[a-z_][a-z0-9_]*|LC_ALL|LANG|TZ|TERM|COLUMNS|NO_COLOR|FORCE_COLOR|CI)=/;

/** The command itself, past `timeout 30`, `LANG=C` and the like. Null when what stands before it could do more than run it. */
function innermost(words: string[]): string[] | null {
  let rest = words;
  for (;;) {
    while (/^\w+=/.test(rest[0] ?? '')) {
      if (!HARMLESS_NAME.test(rest[0])) return null;
      rest = rest.slice(1);
    }
    // `command -v node` only asks where it is
    if (rest[0] === 'command' && /^-[vV]$/.test(rest[1] ?? '')) return ['which', ...rest.slice(2)];
    if (!Object.hasOwn(WRAPPERS, rest[0] ?? '')) return rest;
    const { plain, valued, own = 0 } = WRAPPERS[rest[0]];
    let at = 1;
    while (/^-/.test(rest[at] ?? '')) {
      if (valued?.test(rest[at])) at += 1;
      else if (!plain?.test(rest[at])) return null;
      at += 1;
    }
    rest = rest.slice(at + own);
  }
}

function readsOnly(command: SimpleCommand): boolean {
  const words = innermost(command.words);
  if (!words) return false;
  const [path, ...args] = words;
  if (path === undefined) return true;
  if (path === 'for') return /^\w+$/.test(args[0] ?? '') && args[1] === 'in';
  if (path === 'done' || path === 'fi') return args.length === 0;
  const program = path.replace(/^\/(?:usr\/(?:local\/)?)?s?bin\//, '');
  if (PRINTS.has(program) || onlyExplains(program, args)) return true;
  return Object.hasOwn(CHECKED, program) && CHECKED[program](args, command);
}

/** Longer scripts are not read to the end, so nothing is known of them. */
const MOST_SCRIPT = 20_000;

export function isReadOnlyCommand(script: string): boolean {
  if (script.length > MOST_SCRIPT) return false;
  const commands = commandsIn(script);
  return commands !== null && commands.length > 0 && commands.every(readsOnly);
}

const SEARCHES = /^(?:grep|egrep|fgrep|zgrep|rg|diff|cmp)$/;

/** Whether exit code 1 of this command only says that nothing was found, or that two files differ. */
export function mayFindNothing(script: string): boolean {
  const programs = commandsIn(script)?.map(({ words }) => {
    const [program = '', ...args] = innermost(words) ?? [];
    return program === 'git' ? args.find((arg) => !arg.startsWith('-')) ?? '' : program;
  }) ?? [];
  return SEARCHES.test(programs.at(-1) ?? '') && programs.every((program) => /^(?:cd|echo)$/.test(program) || SEARCHES.test(program));
}
