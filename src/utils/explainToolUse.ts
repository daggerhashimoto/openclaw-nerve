/**
 * What a tool call is doing, in words for someone who is not reading code.
 *
 * `describeToolUse` names the call itself (`exec: git fetch origin`) for the tool rows. This says
 * what it is for ("Getting the latest changes") for the one live line. The agent's own label wins:
 * OpenClaw's exec carries a `title` and Claude Code's Bash a `description`, both written to be read.
 */
import { analyzeCommand, explainCommand, toEnding, wordsFor, type Ending } from './explainCommand';
import { commandText, redactSecrets, toolDisplayName, toolScriptCalls } from './helpers';
import { fileLabel, filesLabel, hostLabel, readableTerm } from './toolLabels';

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

function withTerm(says: string, value: unknown): string {
  const term = phrase(value);
  return term ? `${says} for “${term}”` : says;
}

/** The agent's own human-readable label for a tool call, if it provided one. */
export function authorLabelOf(input: Input | null | undefined): string {
  if (!input || typeof input !== 'object') return '';
  const label = firstPhrase(input, 'title', 'description', 'toolSummary');
  return label ? capitalized(label) : '';
}

/** What a script of Codex code mode is for. Once it is over, its line names less. */
function explainCodeMode(script: string, over = false): string {
  const { commands, queries, opens, finds } = toolScriptCalls(script);
  const said = commands.length > 0 ? explainCommand(commands.join(' ; ')) : null;
  if (said) return redactSecrets(said);
  if (queries.length > 0) return over ? 'Searching the web' : withTerm('Searching the web', queries[0]);
  if (opens.length > 0) return `${over ? 'Opening' : 'Reading a page on'} ${hostLabel(opens[0]) || 'the web'}`;
  return finds.length > 0 ? 'Searching a page' : 'Running a short script';
}

/** The agent's own label for a command, or what the command is for. */
function explainExec(input: Input): string {
  const label = authorLabelOf(input);
  if (label) return label;
  const command = commandText(input).trim();
  if (!command && text(input.input)) return explainCodeMode(text(input.input));
  // Last, not first: hiding a secret in the command can take a quote along, and with it the next command
  return redactSecrets(explainCommand(command) ?? 'Running a command');
}

/** Common imperative verbs that agents start command titles with, mapped to past tense for finished steps. */
const IMPERATIVE_PAST: Record<string, string> = {
  Add: 'Added',
  Build: 'Built',
  Check: 'Checked',
  Clean: 'Cleaned',
  Commit: 'Committed',
  Compare: 'Compared',
  Confirm: 'Confirmed',
  Copy: 'Copied',
  Create: 'Created',
  Delete: 'Deleted',
  Deploy: 'Deployed',
  Edit: 'Edited',
  Fetch: 'Fetched',
  Find: 'Found',
  Fix: 'Fixed',
  Format: 'Formatted',
  Get: 'Got',
  Inspect: 'Inspected',
  Install: 'Installed',
  Lint: 'Linted',
  List: 'Listed',
  Locate: 'Located',
  Merge: 'Merged',
  Move: 'Moved',
  Open: 'Opened',
  Pull: 'Pulled',
  Push: 'Pushed',
  Rebuild: 'Rebuilt',
  Redeploy: 'Redeployed',
  Remove: 'Removed',
  Restart: 'Restarted',
  Run: 'Ran',
  Sample: 'Sampled',
  Scan: 'Scanned',
  Search: 'Searched',
  Send: 'Sent',
  Show: 'Showed',
  Start: 'Started',
  Stop: 'Stopped',
  Sync: 'Synced',
  Test: 'Tested',
  Trash: 'Trashed',
  Typecheck: 'Typechecked',
  Update: 'Updated',
  Verify: 'Verified',
  Write: 'Wrote',
};

/** An author title in words that claim no more than its ending allows, when it starts with a known verb. */
function endedAuthorLabel(label: string, ending: Ending): string {
  const [first] = label.split(' ', 1);
  const rest = label.slice(first.length);
  // One word alone may be a name
  if (rest === '') return label;
  if (first === 'Back' && /^ up\b/i.test(rest)) return wordsFor(ending, 'Backed', 'back', rest);
  // A title that already says it was done is as wrong as ours when it was not
  const verb = Object.hasOwn(IMPERATIVE_PAST, first) ? first : Object.keys(IMPERATIVE_PAST).find((plain) => IMPERATIVE_PAST[plain] === first);
  return verb ? wordsFor(ending, IMPERATIVE_PAST[verb], verb.toLowerCase(), rest) : toEnding(label, ending);
}

/** What a shell call did, tried to do or started to do, by its author's label or its command. Null only when the command says nothing. */
export function explainExecFinished(input: Input | null | undefined, ending: Ending = 'done'): string | null {
  const p = input && typeof input === 'object' ? input : {};
  const label = authorLabelOf(p);
  if (label) return endedAuthorLabel(label, ending);
  const command = commandText(p).trim();
  const script = command ? '' : text(p.input);
  const analyzed = analyzeCommand(command || toolScriptCalls(script).commands.join(' ; '));
  if (analyzed) return redactSecrets(ending === 'done' ? analyzed.finished : endedAuthorLabel(analyzed.running, ending));
  return script ? toEnding(explainCodeMode(script, true), ending) : null;
}

/** The files a patch touches, from the list Codex sends or from the patch itself. */
export function patchPaths(input: Input): string[] {
  const changes = Array.isArray(input.changes) ? input.changes as Input[] : [];
  const paths = changes.map((change) => text(change?.path)).filter(Boolean);
  const patch = text(input.input) || text(input.patch);
  const named = paths.length > 0 ? paths : [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((match) => match[1].trim());
  return [...new Set(named)];
}

function readingPage(url: unknown): string {
  return `Reading a page on ${hostLabel(text(url)) || 'the web'}`;
}

function explainWebSearch(input: Input): string {
  if (input.action === 'findInPage' && phrase(input.pattern)) return withTerm('Searching a page', input.pattern);
  if (text(input.url) && input.action && input.action !== 'search') return readingPage(input.url);
  const queries = Array.isArray(input.queries) ? input.queries : [];
  return withTerm('Searching the web', queries[0] ?? input.query);
}

export const FILE_KEYS = ['path', 'Path', 'file_path', 'notebook_path', 'filePath', 'absolute_path', 'AbsolutePath'];

/** The file a call is about, under whichever name its tool has for it. Empty when it names none. */
export function filePathOf(input: Input): string {
  return FILE_KEYS.map((key) => text(input[key])).find(Boolean) ?? '';
}

function fileFrom(input: Input): string {
  const path = filePathOf(input);
  return path ? fileLabel(path) : 'a file';
}

const PLAIN: Record<string, string> = {
  agents_wait: 'Waiting for its helpers',
  sessions_yield: 'Waiting for its helpers',
  sessions_list: 'Checking which chats are active',
  sessions_history: 'Reading an earlier conversation',
  sessions_send: 'Messaging another agent',
  sessions_create: 'Starting a new chat',
  conversations_send: 'Sending a message',
  agents_list: 'Checking which agents are available',
  session_status: 'Checking its own status',
  progress_card: 'Updating its plan',
  todowrite: 'Updating its plan',
  update_plan: 'Updating its plan',
  toolsearch: 'Finding the right tool',
  tool_search: 'Finding the right tool',
  ask_user: 'Asking you a question',
  askuserquestion: 'Asking you a question',
  call_operator: 'Calling you',
  openclaw: 'Asking OpenClaw',
  deep_research: 'Researching',
  tts: 'Recording a voice reply',
  image: 'Looking at an image',
  view_image: 'Looking at an image',
  image_generate: 'Creating an image',
  browser: 'Using the browser',
  heartbeat_respond: 'Answering a check-in',
  glob: 'Looking for files',
  ls: 'Listing files',
  pdf: 'Reading a PDF',
};

const WAITING = 'Waiting for background work';
const TYPING = 'Typing into a running command';
const HELPERS = 'Checking on its helpers';
const AUTOMATIONS = 'Checking automations';
const AUTOMATION_CHANGE = 'Changing an automation';

/**
 * Tools whose `action` says what they do. `none` is for a call without one, and `other` for an
 * action not listed here, so it must not promise that nothing changes.
 */
const ACTIONS: Record<string, { none?: string; other: string; [action: string]: string | undefined }> = {
  process: {
    none: WAITING, poll: WAITING, log: WAITING, status: 'Checking background work', list: 'Checking background work', kill: 'Stopping background work',
    write: TYPING, 'send-keys': TYPING, send_input: TYPING, submit: TYPING, paste: TYPING, other: 'Managing background work',
  },
  message: {
    none: 'Sending a message', send: 'Sending a message', read: 'Reading messages', react: 'Reacting to a message',
    edit: 'Editing a message', delete: 'Deleting a message', poll: 'Posting a poll', other: 'Working with messages',
  },
  subagents: {
    none: HELPERS, list: HELPERS, status: HELPERS, cancel: 'Stopping a helper', kill: 'Stopping a helper',
    steer: 'Messaging a helper', send: 'Messaging a helper', other: 'Managing its helpers',
  },
  automations: {
    list: AUTOMATIONS, get: AUTOMATIONS, status: AUTOMATIONS, runs: AUTOMATIONS, plan: AUTOMATIONS, scratch_get: AUTOMATIONS,
    add: AUTOMATION_CHANGE, update: AUTOMATION_CHANGE, remove: AUTOMATION_CHANGE, bind: AUTOMATION_CHANGE,
    run: 'Running an automation', other: 'Working with automations',
  },
  secrets: { list: 'Checking saved credentials', other: 'Working with saved credentials' },
};

/** The gateway tool's actions are named by area and verb, such as `config` and `patch`. */
function explainGateway(action: string): string {
  const parts = action.split('.');
  const verb = parts.at(-1) ?? '';
  if (/^(?:get|lookup|status)$/.test(verb)) return 'Checking OpenClaw';
  if (verb === 'restart') return 'Restarting OpenClaw';
  if (parts[0] === 'update' && verb === 'run') return 'Updating OpenClaw';
  return parts[0] === 'config' && parts.length > 1 ? 'Changing OpenClaw settings' : 'Working with OpenClaw';
}

/** The same tools under the names other harnesses give them. */
const ALIASES: Record<string, string> = {
  bash: 'exec',
  execute: 'exec',
  exec_command: 'exec',
  shell: 'exec',
  run_command: 'exec',
  run_shell_command: 'exec',
  manage_task: 'process',
  notebookread: 'read',
  read_file: 'read',
  view_file: 'read',
  write_file: 'write',
  file_write: 'write',
  multiedit: 'edit',
  notebookedit: 'edit',
  replace: 'edit',
  grep_search: 'grep',
  search_file_content: 'grep',
  list_directory: 'ls',
  websearch: 'web_search',
  tavily_search: 'web_search',
  google_web_search: 'web_search',
  webfetch: 'web_fetch',
  tavily_extract: 'web_fetch',
  task: 'sessions_spawn',
  agent: 'sessions_spawn',
  cron: 'automations',
};

/** One name for the same tool, whichever harness the agent runs in. */
export function canonicalTool(toolName: string): string {
  const name = toolDisplayName(toolName).toLowerCase();
  return Object.hasOwn(ALIASES, name) ? ALIASES[name] : name;
}

/** Verbs found in tool names, as what the agent is doing. */
const VERBS: Record<string, string> = {
  list: 'Listing', get: 'Checking', read: 'Reading', view: 'Looking at', show: 'Showing', search: 'Searching',
  find: 'Looking for', fetch: 'Fetching', create: 'Creating', generate: 'Creating', add: 'Adding', append: 'Adding',
  insert: 'Adding', update: 'Updating', modify: 'Changing', set: 'Changing', edit: 'Editing', rename: 'Renaming',
  move: 'Moving', reorder: 'Reordering', delete: 'Deleting', trash: 'Deleting', remove: 'Removing', dismiss: 'Dismissing',
  send: 'Sending', upload: 'Uploading', download: 'Downloading', start: 'Starting', stop: 'Stopping', pause: 'Pausing',
  play: 'Playing', run: 'Running',
};
/** Products by the word a tool's name has for them. */
export const PRODUCT_NAMES: Record<string, string> = {
  gmail: 'Gmail', google: 'Google', drive: 'Drive', docs: 'Docs', sheets: 'Sheets', slides: 'Slides', spotify: 'Spotify',
  github: 'GitHub', notion: 'Notion', slack: 'Slack', dir: 'folder',
};
const COUNTABLE = /\b(?:event|message|file|folder|goal|task|note|page|playlist|permission|widget|issue|comment|contact)$/;

/** A tool this file does not know, by its name: `calendar_event_create` is "Creating a calendar event". */
function explainUnknown(name: string): string {
  const wordsOf = (value: string) => value.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) return `Using ${wordsOf(mcp[1]).join(' ')}: ${wordsOf(mcp[2]).join(' ')}`;
  const words = wordsOf(name);
  const verb = words.lastIndexOf(words.filter((word) => Object.hasOwn(VERBS, word)).at(-1) ?? '');
  const things = words
    .filter((word, i) => i !== verb && (verb < 0 || !/^(?:my|to|batch|the)$/.test(word)))
    .map((word) => (Object.hasOwn(PRODUCT_NAMES, word) ? PRODUCT_NAMES[word] : word))
    .join(' ');
  if (verb < 0) return `Using ${things || 'a tool'}`;
  const article = COUNTABLE.test(things) ? (/^[aeiou]/i.test(things) ? 'an ' : 'a ') : '';
  return things ? `${VERBS[words[verb]]} ${article}${things}` : VERBS[words[verb]];
}

/** A plain sentence for a tool call. Never empty, and never the raw command. */
export function explainToolUse(toolName: string, args?: Input | null): string {
  const input = args ?? {};
  const name = toolDisplayName(toolName);
  const rawTool = canonicalTool(toolName);
  const tool = rawTool === 'tool' && typeof input.Action === 'string' && ('TaskId' in input || /^(?:list|status|kill|send_input)$/i.test(input.Action))
    ? 'process'
    : rawTool;
  if (Object.hasOwn(PLAIN, tool)) return PLAIN[tool];
  if (Object.hasOwn(ACTIONS, tool)) {
    const { none, other, ...listed } = ACTIONS[tool];
    const action = (text(input.action) || text(input.Action)).toLowerCase();
    return (action ? Object.hasOwn(listed, action) && listed[action] : none) || other;
  }
  switch (tool) {
    case 'exec':
      return explainExec(input);
    case 'read':
      return `Reading ${fileFrom(input)}`;
    case 'write':
      return `Writing ${fileFrom(input)}`;
    case 'edit':
      return `Editing ${fileFrom(input)}`;
    case 'apply_patch':
      return `Editing ${filesLabel(patchPaths(input))}`;
    case 'grep': {
      const term = readableTerm(text(input.pattern));
      return term ? `Searching the files for ${term}` : 'Searching the files';
    }
    case 'web_search':
      return explainWebSearch(input);
    case 'web_fetch':
      return readingPage(input.url);
    case 'memory_search':
      return withTerm('Searching its memory', input.query);
    case 'memory_get':
      return `Reading its notes in ${fileFrom(input)}`;
    case 'sessions_search':
      return withTerm('Searching earlier conversations', input.query);
    case 'sessions_spawn': {
      const job = firstPhrase(input, 'label', 'description', 'taskName');
      return job ? `Starting a helper: ${job}` : 'Starting a helper';
    }
    case 'gateway':
      return explainGateway(text(input.action));
    case 'write_stdin':
      return text(input.chars) ? TYPING : 'Waiting for a running command';
    case 'skill': {
      const skill = firstPhrase(input, 'skill', 'name');
      return skill ? `Opening the ${skill} skill` : 'Opening a skill';
    }
    default:
      return explainUnknown(name);
  }
}
