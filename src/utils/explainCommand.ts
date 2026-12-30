/**
 * What a shell command is for, in plain words.
 *
 * Specific words are for what is certain. A subcommand this file does not know reads "Working with
 * git" and a program it does not know "Running terraform", never "Checking": that would promise that
 * nothing changes.
 */
import { firstOperand, redactSecrets, SEARCH_VALUE_FLAGS } from './helpers';
import { readShellCommands, type ShellCommand } from './shellCommands';
import { fileKey, fileLabel, filesLabel, hostLabel, readableTerm, SOME_FILES } from './toolLabels';

/**
 * What one command of a script does. The highest rank speaks for the script, so looking around first
 * does not hide a deletion, and tidying up after the tests does not hide the tests.
 */
interface Step {
  says: string;
  rank: number;
  /** Author-written comment/title: keep verbatim rather than trying to conjugate it to past tense. */
  verbatim?: boolean;
  /** The files it looked at. */
  files?: LookedAt[];
  /** It leaves a file or a folder behind, although it only sets the scene. */
  leaves?: boolean;
  /** What else the script left behind, when the words above tell only of looking. */
  left?: string[];
}

/** A file a command looked at, by its path and by the name it goes by. */
export interface LookedAt {
  path: string;
  label: string;
}

export interface CommandExplanation {
  /** Present-tense phrase while running, e.g. "Searching the files for “foo”". */
  running: string;
  /** Past-tense phrase once finished, e.g. "Searched the files for “foo”". */
  finished: string;
  /** 0 = aside, 1 = look (read-only), 2 = change, 3 = run, 4 = main, 5 = reach. */
  rank: number;
}

type Explain = Step | ((args: string[], command: ShellCommand) => Step | null);

const ranked = (rank: number) => (says: string): Step => ({ says, rank });
/** Sets the scene: a folder made, a pause. */
const aside = ranked(0);
/** Leaves something behind on the way: a folder made, an output kept. */
const leaves = (says: string): Step => ({ ...aside(says), leaves: true });
/** Reads, and changes nothing. */
const look = ranked(1);
const reading = (paths: string[]): Step => ({ ...look(`Reading ${filesLabel(paths)}`), files: paths.map((path) => ({ path, label: fileLabel(path) })) });
/** Changes files, branches or processes, or may. */
const change = ranked(2);
/** Runs a script of the project or the agent's own. */
const run = ranked(3);
/** What the others are there for: tests, builds, commits, installs. */
const main = ranked(4);
/** Goes out into the world or takes something down: a push, a release, a message, a restart. */
const reach = ranked(5);

const TESTS = main('Running the tests');
const BUILD = main('Building the project');
const LINT = main('Checking the code style');
const FIX_STYLE = main('Fixing the code style');
const FORMAT = main('Formatting the code');
const TYPES = main('Checking the types');
const APP = main('Starting the app');
const INSTALL = main('Installing packages');
const REMOVE = main('Removing packages');
const UPDATE = main('Updating packages');
const PACKAGES = look('Checking packages');
const PACKAGE_WORK = change('Working with packages');
const SHORT_SCRIPT = 'Running a short script';

/** A table entry by name; `constructor` is not one. */
function own<T>(table: Record<string, T>, name: string | undefined): T | undefined {
  return name !== undefined && Object.hasOwn(table, name) ? table[name] : undefined;
}

/** The arguments that are not options, without the values of the options named in `valued`. */
function operands(args: string[], valued = ''): string[] {
  const takesValue = new Set(valued.split(' '));
  const found: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') return [...found, ...args.slice(i + 1)];
    if (!args[i].startsWith('-') || args[i] === '-') found.push(args[i]);
    else if (takesValue.has(args[i])) i += 1;
  }
  return found.filter(Boolean);
}

const has = (args: string[], ...flags: string[]) => args.some((arg) => flags.includes(arg));

// ─── Commands that run another command ───

/** The options of theirs that take a value, and how many words of their own come before the command. */
const WRAPPERS: Record<string, { valued?: string; own?: number }> = {
  sudo: { valued: '-u -g -h -p -C -D' },
  env: { valued: '-u -C -S' },
  nice: { valued: '-n' },
  ionice: { valued: '-c -n' },
  stdbuf: { valued: '-i -o -e' },
  timeout: { valued: '-k -s', own: 1 },
  flock: { valued: '-w -E', own: 1 },
  watch: { valued: '-n' },
  xargs: { valued: '-n -I -P -L -d -s -a -E' },
  'systemd-run': { valued: '-p -u -E --unit --slice' },
  time: {}, nohup: {}, setsid: {}, command: {}, exec: {}, builtin: {},
  '!': {}, '{': {}, if: {}, then: {}, else: {}, elif: {}, do: {}, while: {}, until: {},
};

/** The command itself, past `sudo`, `timeout 30`, `FOO=bar` and the like. */
function unwrap(words: string[]): string[] {
  let rest = words;
  for (;;) {
    // `command -v node` only asks where it is
    if (rest[0] === 'command' && /^-[vV]$/.test(rest[1] ?? '')) return ['which', ...rest.slice(2)];
    const wrapper = own(WRAPPERS, rest[0]);
    let at = 1;
    if (wrapper) {
      while (rest[at]?.startsWith('-')) at += wrapper.valued?.split(' ').includes(rest[at]) ? 2 : 1;
      at += wrapper.own ?? 0;
    } else if (!/^\w+\+?=/.test(rest[0] ?? '')) return rest;
    rest = rest.slice(at);
  }
}

// ─── Project scripts and packages ───

/** Scripts most projects have, by the first part of their name (`test:unit`, `build-server`). */
const SCRIPTS: Record<string, Step> = {
  test: TESTS, tests: TESTS, build: BUILD, lint: LINT, typecheck: TYPES, format: FORMAT, fmt: FORMAT,
  dev: APP, start: APP, serve: APP, preview: APP,
  clean: change('Cleaning up build files'),
  deploy: reach('Deploying the project'),
};

const SCRIPT_FILE = /^[^\s'"]+\.(?:py|[cm]?[jt]sx?|rb|php|pl|sh|bash)$/;

function explainScript(name: string | undefined): Step {
  if (!name) return look('Checking the project');
  if (SCRIPT_FILE.test(name)) return run(`Running ${fileLabel(name)}`);
  return own(SCRIPTS, name.split(/[:-]/)[0])
    ?? run(/^[\w:.-]+$/.test(name) ? `Running the ${name} script` : 'Running a project script');
}

const PACKAGE_VERBS: Record<string, Step> = {
  install: INSTALL, i: INSTALL, ci: INSTALL, add: INSTALL, sync: INSTALL,
  uninstall: REMOVE, remove: REMOVE, rm: REMOVE, un: REMOVE, purge: REMOVE, autoremove: REMOVE,
  update: UPDATE, upgrade: UPDATE, up: UPDATE, 'dist-upgrade': UPDATE, 'full-upgrade': UPDATE,
  publish: reach('Publishing a package'),
  list: PACKAGES, ls: PACKAGES, show: PACKAGES, view: PACKAGES, info: PACKAGES, search: PACKAGES,
  outdated: PACKAGES, why: PACKAGES, audit: PACKAGES, freeze: PACKAGES, policy: PACKAGES,
};

function explainPackages([verb, sub]: string[]): Step {
  if (verb === 'audit' && sub === 'fix') return UPDATE;
  return own(PACKAGE_VERBS, verb) ?? PACKAGE_WORK;
}

/** npm and its relatives. All but npm run a project's script by its bare name. */
function packageManager(valued: string, bareScripts: boolean): Extract<Explain, (...args: never[]) => unknown> {
  return (args, command) => {
    const words = operands(args, valued);
    const [verb, name] = words;
    if (verb === undefined) return PACKAGE_WORK;
    if (verb === 'run' || verb === 'run-script') return explainScript(name);
    if (verb === 'exec' || verb === 'x' || verb === 'dlx') {
      const rest = args.slice(args.indexOf(verb) + 1);
      return explain({ ...command, words: rest.slice(rest.findIndex((arg) => !arg.startsWith('-'))) });
    }
    if (/^(?:test|t|start|stop|restart)$/.test(verb)) return explainScript(verb === 't' ? 'test' : verb);
    return bareScripts && !own(PACKAGE_VERBS, verb) ? explainScript(verb) : explainPackages(words);
  };
}

const yarn = packageManager('--cwd', true);

/** Cargo, Go and Deno: one program for the whole toolchain. */
const TOOLCHAIN: Record<string, Step> = {
  test: TESTS, build: BUILD, run: APP, clippy: LINT, vet: LINT, lint: LINT,
  check: main('Checking the code'), clean: SCRIPTS.clean, publish: PACKAGE_VERBS.publish,
  get: INSTALL, install: INSTALL, add: INSTALL, remove: REMOVE, update: UPDATE,
};

const toolchain = (program: string): Explain => (args) => {
  const [verb, name] = operands(args);
  if (verb === 'fmt') return has(args, '--check') ? LINT : FORMAT;
  if (verb === 'task') return explainScript(name);
  if (verb === 'run' && name && SCRIPT_FILE.test(name)) return explainScript(name);
  return own(TOOLCHAIN, verb) ?? change(`Working with ${program}`);
};

// ─── Languages and shells ───

const PYTHON_MODULES: Record<string, Step> = {
  venv: change('Setting up a Python environment'),
  'json.tool': look('Going through some data'),
  'http.server': run('Starting a local web server'),
};

/** `-c`, `-e`, `-pe`: the next argument is the code itself. */
const CODE_FLAG = /^-(?:[0-9a-z]{0,5}[ce]|-eval|-print)$/;

/** Signals that an inline script may change files, spawn commands, or mutate external state. */
const MAY_CHANGE_SCRIPT = new RegExp([
  String.raw`\b(?:write_text|write_bytes|writelines|writeFile(?:Sync)?|appendFile(?:Sync)?|unlink(?:Sync)?|rmdir(?:Sync)?|rmSync|rename(?:Sync)?|makedirs|mkdir(?:Sync)?|chmod(?:Sync)?|chown(?:Sync)?|rmtree|copyfile|copytree|Popen|check_call|check_output|execSync|execFileSync|spawn(?:Sync)?)\s*\(`,
  String.raw`\.write\s*\(`,
  String.raw`\b(?:os\.(?:remove|unlink|rmdir|rename|replace|chmod|chown|system|popen|mkdir|makedirs)|shutil\.|subprocess\.|fs\.promises\.(?:writeFile|appendFile|rm|unlink|rmdir|rename|mkdir))`,
  String.raw`(?:^|[^\w.])(?:eval|exec)\s*\(`,
  String.raw`\b(?:requests|httpx|axios|session|client|http)\.(?:post|put|patch|delete)\s*\(`,
  String.raw`\bmethod\s*[:=]\s*['"](?:POST|PUT|PATCH|DELETE)['"]`,
  String.raw`\bopen\s*\([^)\n]{0,200},\s*['"][^'"]*[wax+]`,
  String.raw`\bmode\s*=\s*['"][^'"]*[wax+]`,
  String.raw`\bsqlite3\b[\s\S]{0,240}\b(?:INSERT|UPDATE|DELETE|DROP|ALTER)\b`,
].join('|'));

/** Clear inspection/read signals in an inline script. */
const READS_SCRIPT = /\b(?:open|Path|read_text|read_bytes|readFile(?:Sync)?|readdir(?:Sync)?|glob|iglob|listdir|scandir|walk|stat(?:Sync)?|exists(?:Sync)?|load|loads|JSON\.parse|print|console\.log|os\.environ|process\.env)\b/;

/** Boilerplate paths, MIME types, or regex-like strings that should never be reported as script targets. */
const SKIP_TARGET = /^(?:\/(?:dev|bin|sbin|usr\/bin|usr\/sbin|usr\/local\/bin|proc|sys)\b|\/etc\/os-release$|application\/|text\/|image\/|audio\/|video\/|multipart\/|utf-?8$|https?:\/\/)/i;
const BARE_FILE_EXT = /^[A-Za-z0-9._-]+\.(?:[cm]?[jt]sx?|json|jsonl|md|css|html|py|rb|go|rs|sh|ya?ml|toml|lock|txt|log|sql|sqlite|db|env|conf|ini|cfg|csv|xml|svg|png|jpg|webp|pdf|tgz|zip)$/i;
const GENERIC_DIR = /^(?:\.+|~|home|root|ubuntu|user|users|tmp|var|etc|usr|opt|srv|src|workspace|agent|agents|sessions)$/i;
const COMMENT_LIMIT = 90;

function sanitizeComment(raw: string): string {
  const clean = redactSecrets(raw.replace(/`/g, '').replace(/\s+/g, ' ').trim()).replace(/\.$/, '').trim();
  if (!/\p{L}+\s+\p{L}+/u.test(clean) || clean.length < 6) return '';
  const capped = clean.length > COMMENT_LIMIT ? `${clean.slice(0, COMMENT_LIMIT - 1).trimEnd()}…` : clean;
  return capped.charAt(0).toUpperCase() + capped.slice(1);
}

/** First meaningful comment or docstring at the top of an inline script. */
function leadingComment(lang: string, code: string): string {
  const lines = code.slice(0, 1024).split('\n');
  const isHash = lang === 'Python' || lang === 'Ruby';
  let seen = 0;
  for (let i = 0; i < lines.length && seen < 6; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    seen += 1;
    if (isHash) {
      if (line.startsWith('#')) {
        if (/^#(?:!|\s*-\*-|\s*coding[:=]|\s*(?:noqa|type:|pylint:|pragma:))/i.test(line)) continue;
        const found = sanitizeComment(line.replace(/^#+\s*/, ''));
        if (found) return found;
        continue;
      }
      const doc = /^(?:[rRuU]?"""|[rRuU]?''')([\s\S]*)$/.exec(line);
      if (doc) {
        const first = doc[1].replace(/(?:"""|''').*$/, '').trim();
        const found = sanitizeComment(first || (lines[i + 1] ?? '').replace(/(?:"""|''').*$/, ''));
        if (found) return found;
        continue;
      }
      // Imports can precede a top-level comment on line 2-3
      if (/^(?:import |from \S+ import )/.test(line)) continue;
      break;
    }
    if (line.startsWith('//')) {
      if (/^\/\/\s*(?:eslint-|@ts-|prettier-|vite-)/i.test(line)) continue;
      const found = sanitizeComment(line.replace(/^\/\/+\s*/, ''));
      if (found) return found;
      continue;
    }
    const block = /^\/\*+\s*([\s\S]*)$/.exec(line);
    if (block) {
      const first = block[1].replace(/\*\/.*$/, '').replace(/^\*\s*/, '').trim();
      const found = sanitizeComment(first || (lines[i + 1] ?? '').replace(/^\s*\*\s*/, '').replace(/\*\/.*$/, ''));
      if (found) return found;
      continue;
    }
    if (/^(?:['"]use strict['"];?|import |const |require\()/.test(line)) continue;
    break;
  }
  return '';
}

function scriptTargetLabel(raw: string): string {
  const cleaned = raw.replace(/\/\*+(?:\.[A-Za-z0-9]+)?$/, '').replace(/\/+$/, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return '';
  const tail = cleaned.split('/').filter(Boolean).at(-1) ?? '';
  if (!tail || !/^[A-Za-z0-9._@-]+$/.test(tail) || tail === '.' || tail === '..') return '';
  if (tail.includes('.')) {
    const label = fileLabel(cleaned);
    return label === 'some files' ? '' : label;
  }
  return GENERIC_DIR.test(tail) ? '' : tail;
}

/** File/folder targets and URLs referenced by quoted strings inside an inline script. */
function inlineTargets(code: string): { targets: LookedAt[]; urls: string[] } {
  const targets = new Map<string, LookedAt>();
  const urls: string[] = [];
  const sample = code.slice(0, 4096);
  for (const match of sample.matchAll(/'([^'\n]{2,180})'|"([^"\n]{2,180})"/g)) {
    const raw = (match[1] ?? match[2] ?? '').trim();
    if (!raw || /[\s{}$\\^|()]/.test(raw)) continue;
    if (/(?:token|api_key|password|secret|auth)=|Bearer\s/i.test(raw)) continue;
    if (/^https?:\/\/[^\s'"]+$/i.test(raw)) {
      if (urls.length < 3) urls.push(raw);
      continue;
    }
    if (SKIP_TARGET.test(raw)) continue;
    const looksLikePath = raw.includes('/') && /^(?:~\/|\/|\.\.?\/|[A-Za-z0-9._-]+\/)/.test(raw);
    const looksLikeFile = !raw.includes('/') && BARE_FILE_EXT.test(raw);
    if (!looksLikePath && !looksLikeFile) continue;
    const label = scriptTargetLabel(raw);
    // Two files can go by the same name
    if (label && !targets.has(fileKey(raw))) targets.set(fileKey(raw), { path: raw, label });
  }
  return { targets: [...targets.values()], urls };
}

function formatTargets(targets: LookedAt[]): string {
  const [first, ...others] = targets;
  return others.length === 0 ? first.label : `${first.label} and ${others.length} more`;
}

function explainInlineCode(lang: string, code: string, serving: boolean): Step {
  const trimmed = code.trim();
  const mayChange = trimmed !== '' && MAY_CHANGE_SCRIPT.test(trimmed);
  if (trimmed) {
    const comment = leadingComment(lang, trimmed);
    if (comment) {
      const rank = mayChange ? 2 : READS_SCRIPT.test(trimmed) ? 1 : 2;
      return { says: comment, rank, verbatim: true };
    }
    const { targets, urls } = inlineTargets(trimmed);
    if (targets.length > 0) {
      const what = formatTargets(targets);
      if (!mayChange && READS_SCRIPT.test(trimmed)) return { ...look(`Inspecting ${what}`), files: targets };
      return change(`Running a ${lang} script on ${what}`);
    }
    if (urls.length > 0) {
      const host = hostLabel(urls[0]);
      if (mayChange) return reach(host ? `Sending a request to ${host}` : 'Sending a request');
      return look(host ? `Fetching from ${host}` : 'Fetching a page');
    }
  }
  return (serving ? look : change)(`Running a ${lang} script`);
}

/** Runs code from a file, or a few lines given on the spot. */
const interpreter = (lang: string): Explain => (args, command) => {
  if (args.includes('--test')) return TESTS;
  const at = args.findIndex((arg) => arg === '-m' || CODE_FLAG.test(arg) || SCRIPT_FILE.test(arg));
  // Lines given on the spot may change anything. After a pipe they pick through what comes in.
  if (at < 0) return explainInlineCode(lang, command.heredoc ?? '', command.serving);
  if (CODE_FLAG.test(args[at])) return explainInlineCode(lang, args[at + 1] ?? '', command.serving);
  if (args[at] !== '-m') return explainScript(args[at]);
  const module = args[at + 1];
  return own(PYTHON_MODULES, module)
    ?? explain({ ...command, words: args.slice(at + 1) })
    ?? run(SHORT_SCRIPT);
};

/** Perl edits files in place with `-i`, as sed does. */
const perl: Explain = (args, command) => {
  if (!args.some((arg) => /^-[0-9lnpaw]*i/.test(arg))) {
    if (args.includes('--test')) return TESTS;
    const at = args.findIndex((arg) => CODE_FLAG.test(arg) || SCRIPT_FILE.test(arg));
    if (at < 0 || CODE_FLAG.test(args[at])) return (command.serving ? look : change)(SHORT_SCRIPT);
    return explainScript(args[at]);
  }
  return change(`Editing ${filesLabel(operands(args.filter((_, i) => !CODE_FLAG.test(args[i - 1] ?? ''))))}`);
};

const shell: Explain = (args, command) => {
  const inline = args.findIndex((arg) => /^-[a-z]*c$/.test(arg));
  if (inline >= 0) return explainAll(args[inline + 1] ?? '');
  const [file] = operands(args);
  if (file) return run(`Running ${fileLabel(file)}`);
  if (command.heredoc) return explainAll(command.heredoc) ?? (command.serving ? run : change)(SHORT_SCRIPT);
  // `curl ... | bash` runs what comes in
  return (command.serving ? run : change)(SHORT_SCRIPT);
};

// ─── Files ───

/** Shows files. With `script`, the first operand says what to do with them (`sed -n 1,40p`). */
function reads(valued = '', script = false): (args: string[]) => Step | null {
  return (args) => {
    const scriptGiven = !script || has(args, '-e', '-f');
    const files = operands(args, valued).slice(scriptGiven ? 0 : 1).filter((file) => file !== '-' && !/^\w+=/.test(file));
    return files.length > 0 ? reading(files) : null;
  };
}

const readsInput = reads('-k -t');
/** Writes back to a file with `-o`, often the one it read. */
const sort: Explain = (args) => {
  const at = args.findIndex((arg) => /^(?:-[a-zA-Z]*o|--output)$/.test(arg));
  return at < 0 ? readsInput(args) : change(`Writing ${filesLabel(args.slice(at + 1, at + 2))}`);
};

/** Shows one file; given a second, it writes that. */
function converts(valued: string): Explain {
  const show = reads(valued);
  return (args) => {
    const [, output] = operands(args, valued);
    return output ? change(`Writing ${filesLabel([output])}`) : show(args);
  };
}

const sed: Explain = (args) => {
  const files = operands(args, '-e -f -l').slice(has(args, '-e', '-f') ? 0 : 1);
  if (args.some((arg) => /^(?:-[a-zA-Z]*i|--in-place)/.test(arg))) return change(`Editing ${filesLabel(files)}`);
  return files.length > 0 ? reading(files) : null;
};

const search: Explain = (args) => {
  if (args.includes('--files')) return look('Listing files');
  const term = readableTerm(firstOperand(['', ...args], SEARCH_VALUE_FLAGS));
  return look(term ? `Searching the files for ${term}` : 'Searching the files');
};

const find: Explain = (args, command) => {
  if (args.includes('-delete')) return change('Deleting files');
  const at = args.findIndex((arg) => /^(?:-(?:exec|execdir|ok|okdir|x|X)|--exec|--exec-batch)$/.test(arg));
  const each = at < 0 ? null : explain({ ...command, words: args.slice(at + 1) });
  return each && each.rank > 1 ? each : look('Looking for files');
};

const remove: Explain = (args) => change(`Deleting ${filesLabel(operands(args))}`);
/** All operands but the last, which is where they go. */
const relocate = (says: string): Explain => (args) => change(`${says} ${filesLabel(operands(args, '-t').slice(0, -1))}`);

const tar: Explain = (args) => {
  const letters = args.filter((arg, i) => /^-[a-zA-Z]+$/.test(arg) || (i === 0 && /^[a-zA-Z]+$/.test(arg))).join('');
  if (letters.includes('x') || has(args, '--extract')) return change('Unpacking files');
  if (letters.includes('c') || has(args, '--create')) return change('Packing files');
  return letters.includes('t') || has(args, '--list') ? look('Listing files') : change('Working with an archive');
};

// ─── Git and GitHub ───

const HISTORY = look('Looking through the history');
const LATEST = 'Getting the latest changes';
const UNDO = change('Undoing changes');
/** A path rather than a branch, which can hold dots and slashes too (`release/1.7.1`). */
const FILE_PATH = /^\.\.?(?:\/|$)|\.(?:[cm]?[jt]sx?|json|md|css|html|py|rb|go|rs|java|kt|sh|ya?ml|toml|lock)$/;
const REPOSITORY = look('Checking the repository');

const GIT: Record<string, Step> = {
  status: look('Checking what has changed'), diff: look('Looking at the changes'),
  log: HISTORY, show: HISTORY, blame: HISTORY, reflog: HISTORY, shortlog: HISTORY,
  grep: look('Searching the files'), 'ls-files': look('Listing files'), 'ls-tree': look('Listing files'),
  fetch: look(LATEST), pull: change(LATEST),
  'rev-parse': REPOSITORY, 'rev-list': REPOSITORY, 'merge-base': REPOSITORY, 'merge-tree': REPOSITORY,
  'ls-remote': REPOSITORY, 'cat-file': REPOSITORY, describe: REPOSITORY, 'for-each-ref': REPOSITORY,
  'show-ref': REPOSITORY, 'check-ignore': REPOSITORY, version: REPOSITORY,
  add: change('Staging changes'), mv: change('Moving files'), rm: change('Deleting files'),
  init: change('Creating a repository'), clone: main('Copying a repository'),
  revert: main('Undoing changes'), 'cherry-pick': main('Copying commits over'), am: main('Applying a patch'),
};

/** Git verbs that read or change by their options. Null leaves the verb to the table. */
function explainGitVerb(verb: string, args: string[]): Step | null {
  const words = operands(args);
  const [sub] = words;
  switch (verb) {
    case 'commit':
      if (has(args, '--dry-run')) return GIT.status;
      return main(has(args, '--amend') ? 'Amending the last commit' : 'Committing changes');
    case 'push':
      if (has(args, '--dry-run', '-n')) return look('Checking what would be pushed');
      if (has(args, '--delete', '-d') || words.some((word) => word.startsWith(':'))) return reach('Deleting a remote branch');
      return reach(args.some((arg) => /^(?:-f|--force|\+)/.test(arg)) ? 'Force-pushing changes' : 'Pushing changes');
    case 'branch':
      if (has(args, '-d', '-D', '--delete')) return change('Deleting a branch');
      if (has(args, '-m', '-M', '--move')) return change('Renaming a branch');
      if (has(args, '-f', '--force')) return change('Moving a branch');
      return words.length === 0 || args.some((arg) => /^(?:-[alrv]|--(?:all|list|remotes|contains|merged|no-merged|format|sort))/.test(arg))
        ? look('Checking branches')
        : change('Creating a branch');
    case 'checkout':
    case 'switch':
      if (has(args, '-b', '-B', '-c', '-C', '--create', '--orphan')) return change('Creating a branch');
      return has(args, '--', '-p') || (verb === 'checkout' && (words.length > 1 || FILE_PATH.test(sub ?? ''))) ? UNDO : change('Switching branches');
    case 'restore':
      return has(args, '--staged', '-S') && !has(args, '--worktree', '-W') ? change('Unstaging changes') : UNDO;
    case 'reset':
      return change(has(args, '--hard') ? 'Throwing away changes' : 'Resetting changes');
    case 'clean':
      return args.some((arg) => /^-[a-zA-Z]*n|^--dry-run$/.test(arg)) ? look('Looking for stray files') : change('Deleting untracked files');
    case 'stash':
      if (sub === 'list' || sub === 'show') return look('Checking changes set aside');
      if (sub === 'pop' || sub === 'apply') return change('Bringing back changes set aside');
      return change(sub === 'drop' || sub === 'clear' ? 'Deleting changes set aside' : 'Setting changes aside');
    case 'tag':
      if (has(args, '-d', '--delete')) return change('Deleting a tag');
      return words.length === 0 || args.some((arg) => /^(?:-l|-n|--(?:list|contains|sort|points-at))/.test(arg))
        ? look('Checking tags')
        : change('Tagging a version');
    case 'worktree':
      if (sub === 'list') return look('Checking working copies');
      return change(sub === 'add' ? 'Setting up a working copy' : sub === 'remove' ? 'Removing a working copy' : 'Working with git');
    case 'merge':
    case 'rebase':
      if (has(args, '--abort', '--quit')) return change(`Cancelling a ${verb}`);
      return main(verb === 'merge' ? 'Merging changes' : 'Rebasing changes');
    case 'apply':
      return has(args, '--check', '--stat') ? look('Checking a patch') : main('Applying a patch');
    case 'remote':
      return sub === undefined || sub === 'show' || sub === 'get-url' ? REPOSITORY : null;
    case 'config':
      return args.some((arg) => /^(?:--get.*|--list|-l)$/.test(arg)) || (words.length === 1 && !args.some((arg) => arg.startsWith('--unset')))
        ? REPOSITORY
        : null;
    default:
      return null;
  }
}

const git: Explain = (all) => {
  let at = 0;
  while (all[at]?.startsWith('-')) at += has([all[at]], '-C', '-c', '--git-dir', '--work-tree') ? 2 : 1;
  const verb = all[at];
  if (verb === undefined) return REPOSITORY;
  return explainGitVerb(verb, all.slice(at + 1)) ?? own(GIT, verb) ?? change('Working with git');
};

const PULLS = look('Looking at pull requests');
const ISSUES = look('Looking at issues');
const RESULTS = look('Checking the test results on GitHub');
const RELEASES = look('Checking releases');

const GH: Record<string, Step> = {
  'pr view': PULLS, 'pr list': PULLS, 'pr diff': PULLS, 'pr status': PULLS, 'pr checks': RESULTS,
  'pr create': reach('Opening a pull request'), 'pr merge': reach('Merging a pull request'),
  'pr close': reach('Closing a pull request'), 'pr reopen': reach('Reopening a pull request'),
  'pr edit': reach('Editing a pull request'), 'pr ready': reach('Marking a pull request as ready'),
  'pr comment': reach('Commenting on a pull request'), 'pr review': reach('Reviewing a pull request'),
  'pr checkout': change('Switching branches'),
  'issue view': ISSUES, 'issue list': ISSUES, 'issue status': ISSUES,
  'issue create': reach('Opening an issue'), 'issue close': reach('Closing an issue'),
  'issue reopen': reach('Reopening an issue'), 'issue edit': reach('Editing an issue'),
  'issue comment': reach('Commenting on an issue'), 'issue delete': reach('Deleting an issue'),
  'run view': RESULTS, 'run list': RESULTS, 'run watch': look('Waiting for the tests on GitHub'),
  'run rerun': reach('Running the tests on GitHub again'), 'run cancel': reach('Stopping a run on GitHub'),
  'workflow run': reach('Starting a run on GitHub'),
  'release view': RELEASES, 'release list': RELEASES, 'release create': reach('Publishing a release'),
  'release edit': reach('Editing a release'), 'release upload': reach('Adding files to a release'),
  'release delete': reach('Deleting a release'),
  'repo view': look('Looking at a repository'), 'repo clone': GIT.clone,
  'repo create': reach('Creating a repository'), 'repo delete': reach('Deleting a repository'),
  'auth status': look('Checking GitHub'),
};

const gh: Explain = (args) => {
  const [noun, verb] = operands(args, '-R --repo');
  if (noun === 'search') return look('Searching GitHub');
  if (noun === 'api') {
    const sends = verb === 'graphql'
      ? args.some((arg) => /\bmutation\b/.test(arg))
      : requestMethod(args, /^(?:-[fF]|--(?:field|raw-field|input))/) !== 'GET';
    return sends ? reach('Changing something on GitHub') : look('Checking GitHub');
  }
  return own(GH, `${noun} ${verb}`) ?? change('Working with GitHub');
};

// ─── The network ───

/** The method a request is sent with: the one it names, or POST when it carries data. */
function requestMethod(args: string[], carriesData: RegExp): string {
  for (const [i, arg] of args.entries()) {
    const named = /^(?:-[a-zA-Z]*X|--(?:request|method)=?)(\w*)$/.exec(arg);
    if (named) return (named[1] || args[i + 1] || 'GET').toUpperCase();
  }
  if (has(args, '-G', '--get', '-I', '--head')) return 'GET';
  return args.some((arg) => carriesData.test(arg)) ? 'POST' : 'GET';
}

function explainRequest(args: string[], method: string, saves: boolean): Step {
  const address = args.find((arg) => /^(?:https?:\/\/|localhost\b|127\.)/.test(arg));
  const host = hostLabel(address?.startsWith('http') ? address : address && `http://${address}`);
  if (!/^(?:GET|HEAD|OPTIONS)$/.test(method)) return reach(host ? `Sending a request to ${host}` : 'Sending a request');
  if (host === 'this machine') return look('Checking a service on this machine');
  if (saves) return change(host ? `Downloading from ${host}` : 'Downloading a file');
  return look(host ? `Fetching from ${host}` : 'Fetching a page');
}

const curl: Explain = (args) => {
  const at = args.findIndex((arg) => /^(?:-[a-zA-Z]*[oO]|--output|--remote-name)$/.test(arg));
  const saves = at >= 0 && args[at + 1] !== '-' && args[at + 1] !== '/dev/null';
  return explainRequest(args, requestMethod(args, /^(?:-[a-zA-Z]*[dFT]$|-[dF].|--(?:data|form|json|upload-file))/), saves);
};

/** Saves what it gets, unless told to print it. */
const wget: Explain = (args) => {
  const prints = args.some((arg, i) => /^-[a-zA-Z]*O-$/.test(arg) || (/^-[a-zA-Z]*O$/.test(arg) && args[i + 1] === '-'));
  const at = args.findIndex((arg) => /^--method(?:=|$)/.test(arg));
  const named = at < 0 ? undefined : args[at].slice('--method='.length) || args[at + 1];
  const method = named?.toUpperCase() ?? (args.some((arg) => arg.startsWith('--post-')) ? 'POST' : 'GET');
  return explainRequest(args, method, !prints && !args.includes('--spider'));
};

// ─── Services and OpenClaw ───

const UNIT_ACTIONS: Record<string, string> = {
  start: 'Starting', stop: 'Stopping', kill: 'Stopping', restart: 'Restarting', 'try-restart': 'Restarting',
  reload: 'Reloading', 'daemon-reload': 'Reloading', 'reload-or-restart': 'Restarting',
  enable: 'Turning on', unmask: 'Turning on', disable: 'Turning off', mask: 'Turning off',
};

function explainService(verb: string | undefined, unit: string | undefined): Step {
  const name = unit?.replace(/\.service$/, '');
  const service = name === undefined ? 'services' : /^[\w@.:-]+$/.test(name) ? name : 'a service';
  const action = own(UNIT_ACTIONS, verb);
  if (action) return reach(`${action} ${service}`);
  return verb === undefined || /^(?:status|show|cat|is-|list-)/.test(verb) ? look(`Checking ${service}`) : change(`Working with ${service}`);
}

const OPENCLAW = look('Checking OpenClaw');

const openclaw: Explain = (args) => {
  if (has(args, '--help', '-h', '--version')) return OPENCLAW;
  const [noun, verb, name] = operands(args, '--params --timeout --token --url --profile');
  const settings = main('Changing OpenClaw settings');
  if (noun === 'gateway' && verb === 'restart') return reach('Restarting OpenClaw');
  if (noun === 'gateway' && (verb === 'stop' || verb === 'start')) return reach(verb === 'stop' ? 'Stopping OpenClaw' : 'Starting OpenClaw');
  if (noun === 'config' && /^(?:set|unset|patch|apply)$/.test(verb ?? '')) return settings;
  if (noun === 'update' && verb === undefined) return has(args, '--dry-run') ? OPENCLAW : reach('Updating OpenClaw');
  if (noun === 'doctor') return has(args, '--fix', '--repair') ? main('Repairing OpenClaw') : OPENCLAW;
  if (noun === 'message' && verb === 'send') return reach('Sending a message');
  const asked = noun === 'gateway' && verb === 'call' ? name?.split('.').at(-1) : verb ?? noun;
  const reading = /^(?:list|status|get|show|info|history|search|logs|check|validate|health|preview|runs|usage|probe)$/;
  return asked === undefined || reading.test(asked) ? OPENCLAW : change('Working with OpenClaw');
};

// ─── Every program ───

/** Shell words that only set the scene, or say nothing on their own. */
const SCENERY = new Set((
  'cd pushd popd set shopt export declare typeset local readonly unset alias source . eval echo printf true false : test [ [[ ]] '
  + '} fi for select case esac in done function return break continue shift exit read mapfile wait trap umask let pwd '
  + 'dirname basename realpath readlink seq yes clear tr'
).split(' '));

const DISK = look('Checking disk space');
const PROCESSES = look('Checking what is running');
const MACHINE = look('Checking this machine');
const NETWORK = look('Checking the network');
const LOGS = look('Reading the logs');
const COMPARE = look('Comparing files');
const LIST = look('Listing files');
const CHECK_FILE = look('Checking a file');
const INSTALLED = look('Checking what is installed');
const DATABASE = change('Working with the database');
const UNPACK = change('Unpacking files');
const PACK = change('Packing files');
const STOP_PROCESS = change('Stopping a process');
const COPY = change('Copying files');
const PERMISSIONS = change('Changing file permissions');
/** A formatter or linter, which only edits when told to. */
const lints = (edit: Step, ...flags: string[]): Explain => (args) => (has(args, ...flags) ? edit : LINT);

const PROGRAMS: Record<string, Explain> = {
  git, gh, openclaw, sed, find, fd: find, tar, bash: shell, sh: shell, zsh: shell,
  curl, wget,
  npm: packageManager('--prefix -w --workspace --registry -C', false),
  pnpm: packageManager('-C --dir -F --filter', true),
  // `yarn` on its own installs
  yarn: (args, command) => (args.length === 0 ? INSTALL : yarn(args, command)),
  bun: packageManager('--cwd -F --filter', true),
  npx: (args, command) => explain({ ...command, words: args.slice(Math.max(0, args.findIndex((arg) => !arg.startsWith('-')))) }),
  uv: (args, command) => (args[0] === 'run' ? explain({ ...command, words: args.slice(1) }) : explainPackages(operands(args[0] === 'pip' ? args.slice(1) : args))),
  pip: (args) => explainPackages(operands(args)),
  apt: (args) => (operands(args)[0] === 'update' ? change('Checking for package updates') : explainPackages(operands(args))),
  cargo: toolchain('Cargo'), go: toolchain('Go'), deno: toolchain('Deno'),
  node: interpreter('Node'), tsx: interpreter('Node'), 'ts-node': interpreter('Node'),
  python: interpreter('Python'), python3: interpreter('Python'),
  ruby: interpreter('Ruby'), php: interpreter('PHP'), perl,
  vitest: TESTS, jest: TESTS, mocha: TESTS, pytest: TESTS, unittest: TESTS,
  playwright: (args) => (args[0] === 'test' ? main('Running the browser tests') : args[0] === 'install' ? INSTALL : change('Running playwright')),
  tsc: TYPES, mypy: TYPES, pyright: TYPES,
  eslint: lints(FIX_STYLE, '--fix'), prettier: lints(FORMAT, '--write', '-w'), gofmt: lints(FORMAT, '-w'),
  ruff: (args) => (args[0] === 'format' && !has(args, '--check') ? FORMAT : has(args, '--fix') ? FIX_STYLE : LINT),
  black: (args) => (has(args, '--check') ? LINT : FORMAT),
  vite: (args) => (args[0] === 'build' ? BUILD : APP), next: (args) => own(SCRIPTS, args[0]) ?? APP,
  make: (args) => {
    const [target] = operands(args, '-C -f -j');
    return target === undefined ? BUILD : own(SCRIPTS, target) ?? run(/^[\w.-]+$/.test(target) ? `Running make ${target}` : 'Running make');
  },
  cat: reads(), less: reads(), bat: reads(), nl: reads(), tac: reads(), strings: reads(), zcat: reads(), xxd: converts('-l -s -c'),
  head: reads('-n -c'), tail: reads('-n -c'), sort, uniq: converts('-f -s -w'), cut: reads('-d -f -c -b'),
  awk: reads('-F -v -f', true), jq: look('Going through some data'),
  grep: search, rg: search, egrep: search, fgrep: search, ag: search,
  rm: remove, rmdir: remove, unlink: remove, trash: remove, shred: remove,
  mv: relocate('Moving'), cp: relocate('Copying'), scp: COPY, rsync: COPY,
  tee: (args, command) => (command.serving ? leaves : change)(`Writing ${filesLabel(operands(args))}`),
  mkdir: leaves('Creating a folder'), mktemp: leaves('Creating a scratch file'), touch: leaves('Creating a file'),
  sleep: aside('Waiting'), date: aside('Checking the time'),
  chmod: PERMISSIONS, chown: PERMISSIONS, ln: change('Linking files'),
  ls: LIST, tree: LIST, du: DISK, df: DISK, wc: look('Counting lines'), stat: CHECK_FILE, file: CHECK_FILE,
  diff: COMPARE, cmp: COMPARE, sha256sum: look('Checking files'), md5sum: look('Checking files'),
  zip: PACK, gzip: PACK, gunzip: UNPACK, unzip: (args) => (has(args, '-l') ? LIST : UNPACK),
  ps: PROCESSES, pgrep: PROCESSES, top: PROCESSES, lsof: PROCESSES, pidof: PROCESSES,
  free: look('Checking memory use'), ss: look('Checking open ports'), netstat: look('Checking open ports'),
  kill: (args) => (has(args, '-0', '-l') ? PROCESSES : STOP_PROCESS), pkill: STOP_PROCESS, killall: STOP_PROCESS,
  which: INSTALLED, type: INSTALLED, whereis: INSTALLED,
  uname: MACHINE, hostname: MACHINE, id: MACHINE, whoami: MACHINE, uptime: MACHINE, nproc: MACHINE, printenv: MACHINE,
  ping: NETWORK, dig: NETWORK, nslookup: NETWORK, host: NETWORK,
  journalctl: (args) => (args.some((arg) => /^--(?:vacuum|rotate)/.test(arg)) ? change('Cleaning up the logs') : LOGS), dmesg: LOGS,
  systemctl: (args) => { const [verb, unit] = operands(args, '-p -n -o -H -M -t --type --state'); return explainService(verb, unit); },
  // `systemctl stop nginx`, but `service nginx stop`
  service: (args) => { const [unit, verb] = operands(args); return explainService(verb, unit); },
  docker: (args) => (/^(?:ps|images|logs|inspect|stats|version|info)$/.test(operands(args)[0] ?? '') ? look('Checking Docker') : change('Working with Docker')),
  psql: DATABASE, sqlite3: DATABASE, mysql: DATABASE,
  ffmpeg: main('Processing media'), ffprobe: look('Checking media'), ssh: change('Working on another machine'),
  crontab: (args) => (has(args, '-l') ? look('Checking scheduled jobs') : main('Changing scheduled jobs')),
  reboot: reach('Restarting the machine'), shutdown: reach('Shutting down the machine'),
};
/** The same programs under other names. */
Object.assign(PROGRAMS, {
  bunx: PROGRAMS.npx, uvx: PROGRAMS.npx, pip3: PROGRAMS.pip, 'apt-get': PROGRAMS.apt, brew: PROGRAMS.pip, gawk: PROGRAMS.awk,
});

function explain(command: ShellCommand): Step | null {
  const words = unwrap(command.words);
  if (words.length === 0) return null;
  const [path, ...args] = words;
  const program = path.slice(path.lastIndexOf('/') + 1);
  if (command.writes && /^(?:cat|echo|printf)$/.test(program)) return change(`Writing ${fileLabel(command.writes)}`);
  if (SCENERY.has(program)) return null;
  if (args.length === 1 && /^(?:--?version|--help)$/.test(args[0])) return look(`Checking ${program}`);
  const known = own(PROGRAMS, program);
  if (known) return typeof known === 'function' ? known(args, command) : known;
  if (SCRIPT_FILE.test(program)) return explainScript(path);
  return /^[a-zA-Z][\w.+-]+$/.test(program) && !command.serving ? change(`Running ${program}`) : null;
}

const isReading = (step: Step) => step.files !== undefined && step.says.startsWith('Reading ');

/**
 * The step that speaks for a whole script; the first one, among equals. One that only looked speaks for
 * every file that was read, and says what was left behind.
 */
function explainAll(script: string): Step | null {
  let best: Step | null = null;
  let folder = '';
  const read: string[] = [];
  const left: string[] = [];
  for (const command of readShellCommands(script)) {
    if (command.words[0] === 'cd') folder = fileKey(command.words[1] ?? '~', folder);
    const step = explain(command);
    if (!step) continue;
    // Looking something up for another command is no purpose of its own
    const found = command.serving && step.rank === 1 ? aside(step.says) : step;
    if (isReading(found)) read.push(...found.files!.map(({ path }) => fileKey(path, folder)));
    if (step.leaves) left.push(step.says);
    else if (command.writes && step.rank <= 1) left.push(`Writing ${fileLabel(command.writes).replace(SOME_FILES, 'a file')}`);
    left.push(...step.left ?? []);
    if (!best || found.rank > best.rank) best = found;
  }
  if (!best || best.rank > 1) return best;
  const others = [...new Set(left)].filter((says) => says !== best.says);
  return { ...(isReading(best) ? reading([...new Set(read)]) : best), ...(others.length > 0 && { left: others }) };
}

/** Every leading gerund of this module and its neighbours, with its past tense and its plain form. */
const VERB_FORMS: Record<string, readonly [past: string, plain: string]> = {
  Adding: ['Added', 'add'],
  Amending: ['Amended', 'amend'],
  Applying: ['Applied', 'apply'],
  Bringing: ['Brought', 'bring'],
  Building: ['Built', 'build'],
  Cancelling: ['Cancelled', 'cancel'],
  Changing: ['Changed', 'change'],
  Checking: ['Checked', 'check'],
  Cleaning: ['Cleaned', 'clean'],
  Closing: ['Closed', 'close'],
  Commenting: ['Commented', 'comment'],
  Committing: ['Committed', 'commit'],
  Comparing: ['Compared', 'compare'],
  Copying: ['Copied', 'copy'],
  Counting: ['Counted', 'count'],
  Creating: ['Created', 'create'],
  Deleting: ['Deleted', 'delete'],
  Deploying: ['Deployed', 'deploy'],
  Downloading: ['Downloaded', 'download'],
  Editing: ['Edited', 'edit'],
  Fetching: ['Fetched', 'fetch'],
  Finding: ['Found', 'find'],
  Fixing: ['Fixed', 'fix'],
  'Force-pushing': ['Force-pushed', 'force-push'],
  Formatting: ['Formatted', 'format'],
  Getting: ['Got', 'get'],
  Going: ['Went', 'go'],
  Inspecting: ['Inspected', 'inspect'],
  Installing: ['Installed', 'install'],
  Linking: ['Linked', 'link'],
  Listing: ['Listed', 'list'],
  Looking: ['Looked', 'look'],
  Marking: ['Marked', 'mark'],
  Merging: ['Merged', 'merge'],
  Moving: ['Moved', 'move'],
  Opening: ['Opened', 'open'],
  Packing: ['Packed', 'pack'],
  Processing: ['Processed', 'process'],
  Publishing: ['Published', 'publish'],
  Pushing: ['Pushed', 'push'],
  Reading: ['Read', 'read'],
  Rebasing: ['Rebased', 'rebase'],
  Reloading: ['Reloaded', 'reload'],
  Removing: ['Removed', 'remove'],
  Renaming: ['Renamed', 'rename'],
  Reopening: ['Reopened', 'reopen'],
  Repairing: ['Repaired', 'repair'],
  Resetting: ['Reset', 'reset'],
  Restarting: ['Restarted', 'restart'],
  Reviewing: ['Reviewed', 'review'],
  Running: ['Ran', 'run'],
  Searching: ['Searched', 'search'],
  Sending: ['Sent', 'send'],
  Setting: ['Set', 'set'],
  Shutting: ['Shut', 'shut'],
  Staging: ['Staged', 'stage'],
  Starting: ['Started', 'start'],
  Stopping: ['Stopped', 'stop'],
  Switching: ['Switched', 'switch'],
  Tagging: ['Tagged', 'tag'],
  Throwing: ['Threw', 'throw'],
  Turning: ['Turned', 'turn'],
  Undoing: ['Undid', 'undo'],
  Unpacking: ['Unpacked', 'unpack'],
  Unstaging: ['Unstaged', 'unstage'],
  Updating: ['Updated', 'update'],
  Waiting: ['Waited', 'wait'],
  Working: ['Worked', 'work'],
  Writing: ['Wrote', 'write'],
};

/** How a call ended, as far as its words may claim: it did it, it did not manage to, or it still goes on. */
export type Ending = 'done' | 'tried' | 'begun';

/** "Pushed changes", "Tried to push changes" or "Started to push changes". */
export function wordsFor(ending: Ending, past: string, plain: string, rest: string): string {
  // A command that failed did run, and one that goes on did start
  if (ending === 'done' || (ending === 'tried' && plain === 'run') || (ending === 'begun' && plain === 'start')) return `${past}${rest}`;
  return `${ending === 'tried' ? 'Tried' : 'Started'} to ${plain}${rest}`;
}

/** Puts one of this module's present-tense phrases into words that claim no more than its ending allows. */
export function toEnding(says: string, ending: Ending): string {
  const [first] = says.split(' ', 1);
  const forms = own(VERB_FORMS, first);
  return forms ? wordsFor(ending, ...forms, says.slice(first.length)) : says;
}

/** Converts one of this module's present-tense phrases to past tense. */
export const toPastTense = (says: string): string => toEnding(says, 'done');

/** Enough of a script to say what it is for; it keeps a script of megabytes quick. */
const SCRIPT_LIMIT = 100_000;

/** Structured explanation for a command: present tense, past tense, and impact rank. */
export function analyzeCommand(script: string): CommandExplanation | null {
  const step = explainAll(script.slice(0, SCRIPT_LIMIT));
  if (!step) return null;
  const running = redactSecrets(step.says);
  const [left, ...more] = step.left ?? [];
  const also = left ? `, ${uncapitalized(redactSecrets(toPastTense(left)))}${more.length > 0 ? ' and more' : ''}` : '';
  return { running, finished: `${step.verbatim ? running : toPastTense(running)}${also}`, rank: step.rank };
}

const uncapitalized = (words: string) => words.charAt(0).toLowerCase() + words.slice(1);

/** The files a command looked at, when that is what it was for; each once, by its path from where the command stood. */
export function filesLookedAt(script: string, folder = ''): LookedAt[] {
  const files = explainAll(script.slice(0, SCRIPT_LIMIT))?.files ?? [];
  return [...new Map(files.map(({ path, label }) => [fileKey(path, folder), label]))].map(([path, label]) => ({ path, label }));
}

/** What a command is for, or null when it says nothing about that. */
export function explainCommand(script: string): string | null {
  return analyzeCommand(script)?.running ?? null;
}
