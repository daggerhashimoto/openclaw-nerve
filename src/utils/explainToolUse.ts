/**
 * What a tool call is doing, in words for someone who is not reading code.
 *
 * `describeToolUse` names the call itself (`exec: git fetch origin`) for the tool rows. This says
 * what it is for ("Getting the latest changes") for the one live line. The agent's own label wins:
 * OpenClaw's exec carries a `title` and Claude Code's Bash a `description`, both written to be read.
 */
import {
  commandSegments, commandText, extractProjectName, redactSecrets, shellWords, toolDisplayName, unwrapShell,
} from './helpers';

type Input = Record<string, unknown>;

const LABEL_LIMIT = 140;

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function capitalized(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** One readable line of free text: no line breaks, code ticks or closing period, and no secrets. */
function phrase(value: unknown): string {
  const line = redactSecrets(text(value).split('\n')[0].replace(/`/g, '').replace(/\s+/g, ' ')).trim();
  if (!/\p{L}/u.test(line)) return '';
  return line.length > LABEL_LIMIT ? `${line.slice(0, LABEL_LIMIT - 1).trimEnd()}…` : line.replace(/\.$/, '');
}

/** The first of these fields that says something. */
function firstPhrase(input: Input, ...keys: string[]): string {
  for (const key of keys) {
    const found = phrase(input[key]);
    if (found) return found;
  }
  return '';
}

/** Names that say little without the folder they are in. */
const COMMON_FILE = /^(?:index|main|mod|lib|page|layout|route|types|utils|helpers|config|__init__|readme|package|changelog)\.[a-z]+$/i;

/** A file as a person would name it: its own name, with the folder only when the name needs it. */
export function fileLabel(path: string): string {
  // A path cut out of a script can bring the bracket that closed around it.
  const clean = path.includes('(') ? path : path.replace(/[)};,]+$/, '');
  const parts = clean.trim().split('/').filter(Boolean);
  const name = parts.at(-1);
  if (!name || name === '.' || name === '..' || /[$*{}]/.test(name)) return 'some files';
  const folder = parts.at(-2);
  const named = folder && /^[\w.@-]+$/.test(folder) && !/^(?:\.+|~|src|home|workspace)$/.test(folder) ? folder : '';
  if (/^skill\.md$/i.test(name) && named) return `the ${named} skill`;
  return COMMON_FILE.test(name) && named ? `${name} in ${named}` : name;
}

function hostLabel(url: unknown): string {
  try {
    const { hostname } = new URL(text(url));
    return /^(?:localhost|127\.|0\.0\.0\.0|\[::1\])/.test(hostname) ? 'this machine' : hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** A search as typed, when it reads as words; a pattern full of symbols does not, nor does a hidden secret. */
function readableTerm(term: string | undefined): string {
  const clean = redactSecrets(term?.trim() ?? '');
  return /^[\p{L}\p{N}_ .,'/@#:-]{2,48}$/u.test(clean) && /\p{L}/u.test(clean) ? `“${clean}”` : '';
}

/**
 * One command of a script. When a script runs several, the highest rank is what it is for: tests
 * (2) over the files read around them (1), and those over a folder made or a pause (0).
 */
interface Step {
  says: string;
  rank: 0 | 1 | 2;
}

const minorStep = (says: string): Step => ({ says, rank: 0 });
const step = (says: string): Step => ({ says, rank: 1 });
const mainStep = (says: string): Step => ({ says, rank: 2 });

const GIT: Record<string, Step> = {
  status: step('Checking what has changed'),
  diff: step('Looking at the changes'),
  log: step('Looking through the history'),
  show: step('Looking through the history'),
  blame: step('Looking through the history'),
  add: step('Staging changes'),
  commit: mainStep('Committing changes'),
  push: mainStep('Pushing changes'),
  pull: step('Getting the latest changes'),
  fetch: step('Getting the latest changes'),
  checkout: step('Switching branches'),
  switch: step('Switching branches'),
  branch: step('Checking branches'),
  merge: mainStep('Merging changes'),
  rebase: mainStep('Rebasing changes'),
  restore: mainStep('Undoing changes'),
  reset: mainStep('Resetting changes'),
  clone: mainStep('Copying a repository'),
  'worktree add': step('Setting up a working copy'),
  'stash list': step('Checking changes set aside'),
  'stash pop': step('Bringing back changes set aside'),
  'stash apply': step('Bringing back changes set aside'),
  stash: step('Setting changes aside'),
  revert: mainStep('Undoing changes'),
  apply: mainStep('Applying a patch'),
  grep: step('Searching the files'),
  'ls-files': step('Listing files'),
};

const GH: Record<string, Step> = {
  'pr create': mainStep('Opening a pull request'),
  'pr merge': mainStep('Merging a pull request'),
  'pr checks': step('Checking the test results on GitHub'),
  'pr comment': mainStep('Commenting on a pull request'),
  'pr review': mainStep('Reviewing a pull request'),
  'run view': step('Checking the test results on GitHub'),
  'run watch': step('Waiting for the tests on GitHub'),
  pr: step('Looking at pull requests'),
  run: step('Checking the test results on GitHub'),
  issue: step('Looking at issues'),
  search: step('Searching GitHub'),
  release: step('Checking releases'),
};

const SCRIPTS: Record<string, Step> = {
  test: mainStep('Running the tests'),
  build: mainStep('Building the project'),
  lint: mainStep('Checking the code style'),
  typecheck: mainStep('Checking the types'),
  dev: mainStep('Starting the app'),
  start: mainStep('Starting the app'),
  preview: mainStep('Starting the app'),
};

const CARGO_AND_GO: Record<string, Step> = {
  test: SCRIPTS.test,
  build: SCRIPTS.build,
  check: SCRIPTS.build,
  clippy: SCRIPTS.lint,
  vet: SCRIPTS.lint,
  fmt: SCRIPTS.lint,
  run: SCRIPTS.start,
};

/** Programs that always do one thing, whatever they are given. */
const PROGRAMS: Record<string, Step> = {
  vitest: SCRIPTS.test,
  jest: SCRIPTS.test,
  pytest: SCRIPTS.test,
  playwright: mainStep('Running the browser tests'),
  tsc: SCRIPTS.typecheck,
  mypy: SCRIPTS.typecheck,
  eslint: SCRIPTS.lint,
  prettier: SCRIPTS.lint,
  ruff: SCRIPTS.lint,
  make: SCRIPTS.build,
  vite: SCRIPTS.build,
  ls: step('Listing files'),
  tree: step('Listing files'),
  find: step('Looking for files'),
  fd: step('Looking for files'),
  du: step('Checking disk space'),
  df: step('Checking disk space'),
  wc: step('Counting lines'),
  stat: step('Checking a file'),
  diff: step('Comparing files'),
  cmp: step('Comparing files'),
  jq: step('Going through some data'),
  ps: step('Checking what is running'),
  pgrep: step('Checking what is running'),
  top: step('Checking what is running'),
  free: step('Checking memory use'),
  lsof: step('Checking what is running'),
  ss: step('Checking open ports'),
  kill: step('Stopping a process'),
  pkill: step('Stopping a process'),
  rm: step('Deleting files'),
  trash: step('Deleting files'),
  mv: step('Moving files'),
  cp: step('Copying files'),
  rsync: step('Copying files'),
  mkdir: minorStep('Creating a folder'),
  chmod: minorStep('Changing file permissions'),
  tar: step('Packing files'),
  zip: step('Packing files'),
  unzip: step('Unpacking files'),
  sleep: minorStep('Waiting'),
  date: minorStep('Checking the time'),
  journalctl: step('Reading the logs'),
  ssh: step('Working on another machine'),
  docker: step('Working with Docker'),
  ffmpeg: mainStep('Processing media'),
  psql: step('Querying the database'),
  sqlite3: step('Querying the database'),
};

/** Shell steps that only set the scene for the one that matters. */
const SCENERY = new Set([
  'cd', 'set', 'export', 'source', '.', 'echo', 'printf', 'true', 'false', 'fi', 'for', 'done', 'exit', 'unset',
  'umask', 'trap', 'read', 'local', 'wait', 'test', '[', '[[',
]);

/** Words that come before the program: the command after them is the one that runs. */
const PREFIXES = new Set(['sudo', 'env', 'time', 'nohup', 'command', 'exec', '!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until']);

const READERS = new Set(['cat', 'head', 'tail', 'less', 'bat', 'nl', 'sed', 'awk', 'strings']);
const SEARCHERS = new Set(['grep', 'rg', 'egrep', 'ag']);
const WRITERS = new Set(['cat', 'echo', 'printf', 'tee']);
const RUNNERS = new Set(['npx', 'bunx', 'uvx', 'uv', 'poetry']);
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const INSTALLS = new Set(['install', 'i', 'ci', 'add']);
/** What a package manager does itself, rather than a script of the project. */
const PACKAGE_QUERIES = new Set(['view', 'info', 'show', 'search', 'ls', 'list', 'outdated', 'why', 'audit', 'config', 'pack', 'link', 'version']);

/** The words from the program on, past `sudo`, `timeout 30`, `FOO=bar` and the like. */
function fromProgram(words: string[]): string[] {
  let at = 0;
  while (at < words.length) {
    const word = words[at];
    if (/^\w+=/.test(word) || PREFIXES.has(word)) at += 1;
    else if (word === 'timeout' || word === 'nice') {
      at += 1;
      while (/^(?:-|\d)/.test(words[at] ?? '')) at += 1;
    } else break;
  }
  return words.slice(at);
}

/** A table entry by name; a name such as `constructor` is not one. */
function known(table: Record<string, Step>, name: string | undefined): Step | undefined {
  return name !== undefined && Object.hasOwn(table, name) ? table[name] : undefined;
}

function explainScript(name: string | undefined): Step {
  if (!name) return step('Checking the project');
  const readable = /^[\w:.-]+$/.test(name) ? `Running the ${name} script` : 'Running a project script';
  return known(SCRIPTS, name.split(':')[0]) ?? step(readable);
}

function explainGit(args: string[]): Step {
  let at = 0;
  while (args[at]?.startsWith('-')) at += args[at] === '-C' || args[at] === '-c' ? 2 : 1;
  const [verb, sub] = args.slice(at);
  if (verb === 'checkout' && args.includes('--')) return GIT.restore;
  return known(GIT, `${verb} ${sub}`) ?? known(GIT, verb) ?? step('Working with git');
}

function explainOpenClaw(args: string[]): Step {
  const [verb, sub] = args.filter((arg) => !arg.startsWith('-'));
  if (verb === 'config' && /^(?:set|unset|patch)$/.test(sub ?? '')) return mainStep('Changing OpenClaw settings');
  if (verb === 'gateway' && /^(?:restart|start|stop)$/.test(sub ?? '')) return mainStep('Restarting OpenClaw');
  if (verb === 'update' && sub === undefined && !args.includes('--dry-run')) return mainStep('Updating OpenClaw');
  return step('Checking OpenClaw');
}

const REDIRECT = /^\d?&?>{1,2}(.*)$/;

/** The file a command's output goes to, for the programs that only pass text along. */
function writtenFile(program: string, args: string[]): string | undefined {
  if (program === 'tee') return args.find((arg) => !arg.startsWith('-'));
  const at = args.findIndex((arg) => /^>{1,2}/.test(arg));
  if (at < 0) return undefined;
  const target = REDIRECT.exec(args[at])?.[1] || args[at + 1];
  return target && !/^(?:&|\/dev\/)/.test(target) ? target : undefined;
}

/** The last file a command reads: not where its output goes, a number, or a `s/a/b/` edit. */
function lastFile(args: string[]): string | undefined {
  const redirect = args.findIndex((arg) => REDIRECT.test(arg));
  return (redirect < 0 ? args : args.slice(0, redirect))
    .filter((arg) => /[./]/.test(arg) && !/^[-<|&]|\s|^[\d.]+$|^s([/|#,]).*\1.*\1\w*$/.test(arg))
    .at(-1);
}

function explainStep(words: string[]): Step | null {
  const [first, ...args] = fromProgram(words);
  if (!first || first.startsWith('#')) return null;
  const program = first.split('/').pop() ?? first;
  const written = WRITERS.has(program) ? writtenFile(program, args) : undefined;
  if (written) return (program === 'cat' ? step : minorStep)(`Writing ${fileLabel(written)}`);
  if (SCENERY.has(program)) return null;

  if (program === 'git') return explainGit(args);
  if (program === 'gh') return known(GH, `${args[0]} ${args[1]}`) ?? known(GH, args[0]) ?? step('Checking GitHub');
  if (program === 'openclaw') return explainOpenClaw(args);
  if (RUNNERS.has(program)) return explainStep(args.filter((arg, i) => !arg.startsWith('-') && !(i === 0 && arg === 'run')));
  if (PACKAGE_MANAGERS.has(program)) {
    const [verb, name] = args.filter((arg) => !arg.startsWith('-'));
    if (INSTALLS.has(verb)) return mainStep('Installing packages');
    if (verb === 'run') return explainScript(name);
    if (verb === 'exec' || verb === 'dlx') return explainStep(args.slice(args.indexOf(verb) + 1).filter((arg) => arg !== '--'));
    if (verb === 'publish') return mainStep('Publishing a package');
    return verb && PACKAGE_QUERIES.has(verb) ? step('Checking packages') : explainScript(verb);
  }
  if (program === 'cargo' || program === 'go') return known(CARGO_AND_GO, args[0]) ?? step('Checking the project');
  if (program === 'pip' || program === 'pip3' || program === 'apt' || program === 'apt-get' || program === 'brew') {
    return args.includes('install') ? mainStep('Installing packages') : step('Checking packages');
  }
  if (/^(?:python[\d.]*|node|tsx|deno|ruby|bash|sh|zsh)$/.test(program)) {
    if (args.includes('unittest') || args.includes('pytest') || args.includes('--test')) return SCRIPTS.test;
    const script = args.find((arg) => /^[^\s'"]+\.(?:py|[cm]?[jt]s|rb|sh)$/.test(arg));
    const module = args[args.indexOf('-m') + 1];
    if (args.includes('-m') && /^[\w.]+$/.test(module ?? '')) return step(`Running ${module}`);
    return step(script ? `Running ${fileLabel(script)}` : 'Running a short script');
  }
  if (SEARCHERS.has(program)) {
    const term = readableTerm(args.find((arg) => !arg.startsWith('-')));
    return step(term ? `Searching the files for ${term}` : 'Searching the files');
  }
  if (READERS.has(program)) {
    const file = lastFile(args);
    const edits = program === 'sed' && args.some((arg) => /^-i|^--in-place/.test(arg));
    return step(`${edits ? 'Editing' : 'Reading'} ${file ? fileLabel(file) : 'some files'}`);
  }
  if (program === 'curl' || program === 'wget') {
    const host = hostLabel(args.find((arg) => /^https?:\/\//.test(arg)));
    const sends = args.some((arg, i) => /^(?:-d|-F|--data.*|--form.*|--json|-T|--upload-file)$/.test(arg)
      || /^(?:-X)?(?:POST|PUT|PATCH|DELETE)$/.test(arg) && /^-/.test(args[i - 1] ?? arg));
    if (sends) return mainStep(host ? `Sending a request to ${host}` : 'Sending a request');
    if (host === 'this machine') return step('Checking a service on this machine');
    return step(host ? `Fetching from ${host}` : 'Fetching a page');
  }
  if (program === 'systemctl' || program === 'service') {
    const [one, two] = args.filter((arg) => !arg.startsWith('-'));
    // `systemctl stop nginx`, but `service nginx stop`
    const [verb, unit] = program === 'service' ? [two, one] : [one, two];
    const service = unit ? unit.replace(/\.service$/, '') : 'services';
    if (verb === 'restart' || verb === 'reload') return mainStep(`Restarting ${service}`);
    if (verb === 'start') return mainStep(`Starting ${service}`);
    if (verb === 'stop') return mainStep(`Stopping ${service}`);
    return step(`Checking ${service}`);
  }
  return known(PROGRAMS, program) ?? null;
}

/** Enough of a command to say what it is for; the rest of a long script would not change that. */
const COMMAND_LIMIT = 4000;

/** The commands of a script, without its comments and the text it feeds in with `<<EOF`. */
function scriptCommands(script: string): string[] {
  const kept: string[] = [];
  const open: string[] = [];
  for (const line of script.replace(/\\\n/g, ' ').split('\n')) {
    if (open.length > 0) {
      if (line.trim() === open[0]) open.shift();
      continue;
    }
    if (/^\s*#/.test(line)) continue;
    kept.push(line);
    for (const match of line.replace(/<<</g, '').matchAll(/<<-?\s*(["']?)([A-Za-z_]\w*)\1/g)) open.push(match[2]);
  }
  return commandSegments(kept.join('\n'), true).map((command) => command.replace(/^[({\s]+/, '').replace(/[)}\s]+$/, ''));
}

function explainCommand(input: Input): string {
  const command = redactSecrets(unwrapShell(commandText(input).trim())).slice(0, COMMAND_LIMIT);
  if (!command) return text(input.input) ? 'Running a short script' : 'Running a command';
  const steps = scriptCommands(command)
    .map((line) => explainStep(shellWords(line)))
    .filter((found) => found !== null);
  if (steps.length > 0) return steps.reduce((best, found) => (found.rank > best.rank ? found : best)).says;
  const project = extractProjectName(text(input.workdir) || text(input.cwd));
  return project ? `Running a command in ${project}` : 'Running a command';
}

function explainPatch(input: Input): string {
  const changes = Array.isArray(input.changes) ? input.changes as Input[] : [];
  const paths = changes.map((change) => text(change?.path)).filter(Boolean);
  if (paths.length === 0) {
    const patch = text(input.input) || text(input.patch);
    paths.push(...[...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((match) => match[1]));
  }
  if (paths.length === 0) return 'Editing files';
  const more = paths.length - 1;
  return `Editing ${fileLabel(paths[0])}${more ? ` and ${more} more ${more === 1 ? 'file' : 'files'}` : ''}`;
}

function withTerm(says: string, value: unknown): string {
  const term = phrase(value);
  return term ? `${says} for “${term}”` : says;
}

function explainWebSearch(input: Input): string {
  const url = text(input.url);
  if (input.action === 'findInPage' && phrase(input.pattern)) return withTerm('Searching a page', input.pattern);
  if (url && input.action && input.action !== 'search') return `Reading a page on ${hostLabel(url) || 'the web'}`;
  const queries = Array.isArray(input.queries) ? input.queries : [];
  return withTerm('Searching the web', queries[0] ?? input.query);
}

const FILE_KEYS = ['path', 'file_path', 'notebook_path', 'filePath', 'absolute_path', 'AbsolutePath'];

function fileFrom(input: Input): string {
  const path = FILE_KEYS.map((key) => text(input[key])).find(Boolean);
  return path ? fileLabel(path) : 'a file';
}

const PLAIN: Record<string, string> = {
  agents_wait: 'Waiting for its helpers',
  sessions_yield: 'Waiting for its helpers',
  sessions_list: 'Checking which chats are active',
  sessions_history: 'Reading an earlier conversation',
  sessions_send: 'Messaging another agent',
  agents_list: 'Checking which agents are available',
  subagents: 'Checking on its helpers',
  session_status: 'Checking its own status',
  progress_card: 'Updating the progress card',
  todowrite: 'Updating its plan',
  update_plan: 'Updating its plan',
  toolsearch: 'Finding the right tool',
  tool_search: 'Finding the right tool',
  ask_user: 'Asking you a question',
  askuserquestion: 'Asking you a question',
  call_operator: 'Calling you',
  tts: 'Recording a voice reply',
  image: 'Looking at an image',
  view_image: 'Looking at an image',
  image_generate: 'Creating an image',
  browser: 'Using the browser',
  gateway: 'Checking the gateway',
  heartbeat_respond: 'Answering a check-in',
  ls: 'Listing files',
  pdf: 'Reading a PDF',
  secrets: 'Checking saved credentials',
};

const PROCESS: Record<string, string> = {
  list: 'Checking background work',
  kill: 'Stopping background work',
  write: 'Typing into a running command',
  'send-keys': 'Typing into a running command',
  paste: 'Typing into a running command',
};

/** The same tools under the names other harnesses give them. */
const ALIASES: Record<string, string> = {
  shell: 'exec',
  run_command: 'exec',
  run_shell_command: 'exec',
  read_file: 'read',
  view_file: 'read',
  write_file: 'write',
  replace: 'edit',
  grep_search: 'grep',
  search_file_content: 'grep',
  list_directory: 'ls',
  google_web_search: 'web_search',
};

/** A tool this file does not know, by name: `mcp__context7__query-docs` is "Using context7: query docs". */
function explainUnknown(name: string): string {
  const spaced = (value: string) => value.replace(/[_.-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').trim().toLowerCase();
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  return mcp ? `Using ${spaced(mcp[1])}: ${spaced(mcp[2])}` : `Using ${spaced(name) || 'a tool'}`;
}

/** A plain sentence for a tool call. Never empty, and never the raw command. */
export function explainToolUse(toolName: string, args?: Input | null): string {
  const input = args ?? {};
  const name = toolDisplayName(toolName);
  const lower = name.toLowerCase();
  const tool = Object.hasOwn(ALIASES, lower) ? ALIASES[lower] : lower;
  switch (tool) {
    case 'bash':
    case 'exec':
    case 'exec_command':
      return capitalized(firstPhrase(input, 'title', 'description') || explainCommand(input));
    case 'read':
    case 'notebookread':
      return `Reading ${fileFrom(input)}`;
    case 'write':
      return `Writing ${fileFrom(input)}`;
    case 'edit':
    case 'multiedit':
    case 'notebookedit':
      return `Editing ${fileFrom(input)}`;
    case 'apply_patch':
      return explainPatch(input);
    case 'grep': {
      const term = readableTerm(text(input.pattern));
      return term ? `Searching the files for ${term}` : 'Searching the files';
    }
    case 'glob':
      return 'Looking for files';
    case 'web_search':
    case 'websearch':
    case 'tavily_search':
      return explainWebSearch(input);
    case 'web_fetch':
    case 'webfetch':
    case 'tavily_extract':
      return `Reading a page on ${hostLabel(input.url) || 'the web'}`;
    case 'memory_search':
      return withTerm('Searching its memory', input.query);
    case 'memory_get':
      return `Reading its notes in ${fileFrom(input)}`;
    case 'sessions_search':
      return withTerm('Searching earlier conversations', input.query);
    case 'sessions_spawn':
    case 'task':
    case 'agent': {
      const job = firstPhrase(input, 'label', 'description', 'taskName');
      return job ? `Starting a helper: ${job}` : 'Starting a helper';
    }
    case 'automations':
    case 'cron':
      return /^(?:add|update|remove|bind)$/.test(text(input.action)) ? 'Changing an automation' : 'Checking automations';
    case 'process': {
      const action = text(input.action);
      return Object.hasOwn(PROCESS, action) ? PROCESS[action] : 'Waiting for background work';
    }
    case 'write_stdin':
      return text(input.chars) ? 'Typing into a running command' : 'Waiting for a running command';
    case 'message':
      if (input.action === 'read') return 'Reading messages';
      return input.action === 'react' ? 'Reacting to a message' : 'Sending a message';
    case 'skill': {
      const skill = firstPhrase(input, 'skill', 'name');
      return skill ? `Opening the ${skill} skill` : 'Opening a skill';
    }
    default:
      return Object.hasOwn(PLAIN, tool) ? PLAIN[tool] : explainUnknown(name);
  }
}
