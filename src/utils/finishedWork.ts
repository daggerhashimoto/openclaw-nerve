/**
 * What an agent did before it answered, as one sentence: "Read parser.ts, ran 5 commands, 1 failed".
 *
 * The past tense of `describeToolUse`. Calls are grouped by what they did, in the order in which each
 * kind came up first. The sentence is a list of parts, so that a file can be a link and a command can
 * stand in mono without anybody having to read markup.
 *
 * It says only what the calls show. A file that every try to change it failed on was not changed, so the
 * sentence says "Tried to change". A call that never came back was only started, one that was refused did
 * not run, and one that waits for an OK only asked. It knows nothing about time, thinking or narration.
 */

import { capitalized, moreWords, timesWord } from '@/lib/text/lists';
import { canonicalTool, filePathOf, patchPaths, PRODUCT_NAMES } from './explainToolUse';
import { commandSegments, commandText, redactSecrets, toolDisplayName, toolScriptCalls, unwrapShell } from './helpers';
import { hostLabel } from './toolLabels';

type Input = Record<string, unknown>;

export interface ToolCall {
  /** Empty for a result without a call; then only its failure counts. */
  name: string;
  input?: Input | null;
  failed?: boolean;
  /**
   * How it ended, when it did not simply come back. `open`: nothing ever came back from it, so nobody knows
   * how far it got. `refused`: somebody or a rule said no before it ran. `asked`: it waits for an OK.
   */
  end?: 'open' | 'refused' | 'asked';
}

export type WorkPart =
  | { kind: 'text' | 'mono'; text: string }
  /** Shown in mono, and it opens the file. */
  | { kind: 'file'; text: string; path: string };

export interface FinishedWork {
  parts: WorkPart[];
  /** All parts as one text, for a label or a tooltip. */
  text: string;
  failed: number;
}

export interface WorkNames {
  /** What an agent is called, by its id. */
  agentName?: (agentId: string) => string | undefined;
}

/** How many kinds of work the sentence names before it says "and 2 more". */
const MOST_GROUPS = 3;
/** A command longer than this is cut. The opened step shows all of it. */
const MOST_COMMAND = 48;

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
const say = (words: string): WorkPart => ({ kind: 'text', text: words });
const mono = (words: string): WorkPart => ({ kind: 'mono', text: words });

/** What only leads up to the work, or reports on it. */
const ON_THE_WAY = /^(?:cd|set|export|source|\.|echo|printf|sleep|true|wait|mkdir|pwd|\)|\}|fi|done|then|else|esac)(?:\s|;|$)/;

/** The statements of a script in order, each a pipeline: what `&&`, `;` and a new line part, outside quotes and texts of its own. */
function statementsOf(command: string): string[] {
  const statements: string[] = [];
  let current = '';
  let quote = '';
  const end = () => {
    if (current.trim()) statements.push(current.trim());
    current = '';
  };
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i];
    if (char === '\\') {
      current += char + (command[i + 1] ?? '');
      i += 1;
    } else if (quote) {
      if (char === quote) quote = '';
      current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if (char === '#' && (i === 0 || /\s/.test(command[i - 1]))) {
      const line = command.indexOf('\n', i);
      i = line < 0 ? command.length : line - 1;
    } else if (char === '<' && command[i + 1] === '<') {
      // A text of its own, up to its closing word
      const word = /^<<-?\s*(["']?)([\w-]+)\1[^\n]*\n/.exec(command.slice(i));
      const close = word ? new RegExp(`\\n[\\t ]*${word[2]}[\\t ]*(?=\\n|$)`).exec(command.slice(i + word[0].length - 1)) : null;
      current += word ? `<<${word[2]}` : '<<';
      if (word && close) i += word[0].length - 1 + close.index + close[0].length - 1;
      else i += 1;
    } else if (char === '\n' || char === ';') end();
    else if ((char === '&' && command[i + 1] === '&') || (char === '|' && command[i + 1] === '|')) {
      end();
      i += 1;
    } else current += char;
  }
  end();
  return statements;
}

/**
 * The command that did the work, without the way there: no `cd`, no variables, no plumbing. When it did
 * more than that one, dots say so: the first part of a command may be its harmless one.
 */
function commandLabel(input: Input): string {
  const statements = statementsOf(unwrapShell(commandText(input).trim()))
    .map((statement) => statement.replace(/^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, ''));
  const deeds = statements.filter((statement) => !ON_THE_WAY.test(statement));
  const main = commandSegments(deeds[0] ?? statements[0] ?? '')[0] ?? '';
  const label = shortCommand(main);
  return deeds.length > 1 && !label.endsWith('…') ? `${label} …` : label;
}

function shortCommand(main: string): string {
  const label = redactSecrets(main)
    .replace(/\s*<<-?\s*\S+.*$/, '')
    .replace(/\s+(?:\d|&)?>{1,2}\s*(?:&\d|\S+)/g, '')
    .replace(/(^|[\s"'=:])\/(?:home\/[^/\s]+|root)\//g, '$1~/')
    .replace(/\s+/g, ' ')
    .trim();
  return label.length > MOST_COMMAND ? `${label.slice(0, MOST_COMMAND - 1).trimEnd()}…` : label;
}

// ─── Kinds of work ───

/** One thing that was done. `about` tells whether two calls were about the same file or page. */
interface Deed {
  group: string;
  about: string;
  failed: boolean;
}

type End = NonNullable<ToolCall['end']>;

/** Before what it would have done, for a call that did not simply come back. */
const INSTEAD: Record<End, string> = { open: 'started to', refused: 'did not', asked: 'asked to' };

/** How a group reads. `count` is how many different things it was about, `calls` how often it happened. */
interface Group {
  did: string;
  /** After "tried to", "started to", "did not" and "asked to". */
  to: string;
  /** A call that failed did it all the same: a failed command did run. */
  evenFailed?: boolean;
  rest: (group: { about: string; count: number; calls: number }, names: WorkNames) => WorkPart[];
}

const times = (words: string) => ({ calls }: { calls: number }) => [say(`${words}${calls === 1 ? '' : ` ${timesWord(calls)}`}`)];

const files: Group['rest'] = ({ about, count }) => {
  if (count > 1) return [say(`${count} files`)];
  const name = about.split(/[\\/]/).filter(Boolean).pop();
  return name ? [{ kind: 'file', text: name, path: about }] : [say('a file')];
};

const GROUPS: Record<string, Group> = {
  read: { did: 'read', to: 'read', rest: files },
  change: { did: 'changed', to: 'change', rest: files },
  run: { did: 'ran', to: 'run', evenFailed: true, rest: ({ about, calls }) => [calls > 1 ? say(`${calls} commands`) : about ? mono(about) : say('a command')] },
  search: { did: 'searched', to: 'search', rest: times('the web') },
  page: {
    did: 'opened', to: 'open',
    rest: ({ about, count }) => {
      const host = hostLabel(about);
      if (count > 1) return [say(`${count} pages`)];
      return host === '' ? [say('a page')] : host === 'this machine' ? [say('a page on this machine')] : [mono(host)];
    },
  },
  memory: { did: 'looked', to: 'look', rest: times('in its memory') },
  handoff: {
    did: 'handed', to: 'hand',
    rest: ({ about, calls }, { agentName }) => [say(calls > 1 ? `over ${calls} tasks` : about ? `one task to ${agentName?.(about) ?? about}` : 'over one task')],
  },
  plan: { did: 'updated', to: 'update', rest: () => [say('its plan')] },
  cron: { did: 'changed', to: 'change', rest: ({ calls }) => [say(calls === 1 ? 'a cron' : `${calls} crons`)] },
  'cron run': { did: 'started', to: 'start', rest: ({ calls }) => [say(calls === 1 ? 'a cron' : `${calls} crons`)] },
  'cron look': { did: 'looked', to: 'look', rest: times('at the crons') },
  message: { did: 'sent', to: 'send', rest: ({ calls }) => [say(calls === 1 ? 'a message' : `${calls} messages`)] },
  ask: { did: 'asked', to: 'ask', rest: ({ calls }) => [say(calls === 1 ? 'you a question' : `you ${calls} questions`)] },
  tend: { did: 'checked', to: 'check', rest: times('on a running command') },
  type: { did: 'typed', to: 'type', rest: times('into a running command') },
  kill: { did: 'stopped', to: 'stop', rest: ({ calls }) => [say(calls === 1 ? 'a running command' : `${calls} running commands`)] },
  clear: { did: 'cleared', to: 'clear', rest: ({ calls }) => [say(calls === 1 ? 'away an old command' : 'away old commands')] },
};

/** What was done with a command that runs on its own (`process`), by its action. */
function tendGroup(action: string): string {
  if (/^(?:write|send-keys|submit|paste)$/.test(action)) return 'type';
  if (/^(?:kill|stop|terminate)$/.test(action)) return 'kill';
  return /^(?:clear|remove)$/.test(action) ? 'clear' : 'tend';
}

/** Any tool without a kind of its own: "used calendar twice". */
const USED = 'used ';
const usedGroup = (name: string): Group => ({ did: 'used', to: 'use', rest: times(name) });

/** Tools of one product or area, which come as many: `calendar_event_create` is calendar. */
const FAMILIES = new Set([...Object.keys(PRODUCT_NAMES).filter((name) => name !== 'dir'), 'calendar', 'sessions', 'nodes', 'tavily']);

function toolWords(name: string): string {
  const server = /^mcp__(.+?)__/.exec(name)?.[1];
  const words = (server ?? name).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const [first = 'a tool'] = words;
  if (!FAMILIES.has(first)) return words.join(' ') || first;
  return Object.hasOwn(PRODUCT_NAMES, first) ? PRODUCT_NAMES[first] : first;
}

/** What sends words to somebody, among the many things the message tool can do. */
const SENDS = /^(?:send|reply|thread-reply|broadcast|poll|sticker|sendWithEffect|sendAttachment)$/;

function deedsOf({ name, input, failed = false }: ToolCall): Deed[] {
  const p = input && typeof input === 'object' ? input : {};
  const deed = (group: string, about = ''): Deed[] => [{ group, about, failed }];
  const tool = canonicalTool(name);
  switch (tool) {
    case 'read': return deed('read', filePathOf(p));
    case 'edit':
    case 'write': return deed('change', filePathOf(p));
    case 'apply_patch': {
      const paths = patchPaths(p);
      return paths.length > 0 ? paths.flatMap((path) => deed('change', path)) : deed('change');
    }
    case 'exec': {
      if (commandText(p).trim() !== '' || typeof p.input !== 'string') return deed('run', commandLabel(p));
      // Codex code mode: one call is a script with calls of its own.
      const { commands, queries, opens, finds, stdin } = toolScriptCalls(p.input);
      const inside = [
        ...commands.flatMap((command) => deed('run', commandLabel({ command }))),
        ...(queries.length > 0 ? deed('search') : []),
        ...opens.flatMap((page) => deed('page', page)),
        ...(finds.length > 0 && opens.length === 0 ? deed('page') : []),
        ...(stdin.length > 0 ? deed('tend') : []),
      ];
      return inside.length > 0 ? inside : deed('run');
    }
    case 'process': return deed(tendGroup(text(p.action)));
    case 'write_stdin': return deed(typeof p.chars === 'string' && p.chars !== '' ? 'type' : 'tend');
    case 'web_search': {
      const page = text(p.url);
      return page && p.action && p.action !== 'search' ? deed('page', page) : deed('search');
    }
    case 'web_fetch': {
      const pages = Array.isArray(p.urls) ? p.urls.map(text).filter(Boolean) : [];
      return pages.length > 0 ? pages.flatMap((page) => deed('page', page)) : deed('page', text(p.url));
    }
    case 'memory_search':
    case 'memory_get': return deed('memory');
    case 'sessions_spawn': return deed('handoff', text(p.agentId));
    case 'automations': {
      const action = text(p.action);
      if (action === '' || /^(?:add|update|remove|bind|enable|disable)$/.test(action)) return deed('cron');
      if (action === 'run' || action === 'wake') return deed('cron run');
      return /^(?:status|list|get|plan|runs|scratch_get)$/.test(action) ? deed('cron look') : deed(`${USED}cron`);
    }
    case 'message': return deed(p.action === undefined || SENDS.test(text(p.action)) ? 'message' : `${USED}messages`);
    case 'sessions_send':
    case 'conversations_send': return deed('message');
    case 'ask_user':
    case 'askuserquestion': return deed('ask');
    case 'progress_card':
    case 'todowrite':
    case 'update_plan': return deed('plan');
    default: return deed(USED + toolWords(toolDisplayName(name)));
  }
}

interface Clause {
  words: WorkPart[];
}

function clauseOf(name: string, end: End | undefined, deeds: readonly Deed[], names: WorkNames): Clause {
  const group = name.startsWith(USED) ? usedGroup(name.slice(USED.length)) : GROUPS[name];
  const done = group.evenFailed ? deeds : deeds.filter((deed) => !deed.failed);
  const all = done.length > 0 ? done : deeds;
  // The same file read twice is one file. A call that names none may have been about any.
  const count = new Set(all.map((deed, i) => deed.about || `#${i}`)).size;
  const verb = end ? `${INSTEAD[end]} ${group.to}` : done.length > 0 ? group.did : `tried to ${group.to}`;
  return { words: [say(`${verb} `), ...group.rest({ about: all[0].about, count, calls: all.length }, names)] };
}

function clausesOf(calls: readonly ToolCall[], names: WorkNames): Clause[] {
  const groups = new Map<string, { name: string; end?: End; deeds: Deed[] }>();
  for (const call of calls.filter(({ name }) => name !== '')) {
    const { end } = call;
    for (const deed of deedsOf(call)) {
      const key = `${end ?? ''} ${deed.group}`;
      const group = groups.get(key) ?? { name: deed.group, end, deeds: [] };
      group.deeds.push(deed);
      groups.set(key, group);
    }
  }
  // Waiting for a command belongs to running it.
  if ([...groups.values()].some(({ name }) => name === 'run')) groups.delete(' tend');
  return [...groups.values()].map(({ name, end, deeds }) => clauseOf(name, end, deeds, names));
}

/** Joins neighbouring words, and starts with a capital. */
function sentence(parts: readonly WorkPart[]): WorkPart[] {
  const out: WorkPart[] = [];
  for (const part of parts) {
    const last = out[out.length - 1];
    if (part.kind === 'text' && last?.kind === 'text') last.text += part.text;
    else out.push({ ...part });
  }
  if (out[0]?.kind === 'text') out[0].text = capitalized(out[0].text);
  return out;
}

/** The sentence for the calls behind one answer. Null when there were none. */
export function describeFinishedWork(calls: readonly ToolCall[], names: WorkNames = {}): FinishedWork | null {
  const clauses = clausesOf(calls, names);
  // The sentence says already what did not run
  const failed = calls.filter((call) => call.failed && call.end !== 'refused' && call.end !== 'asked').length;
  if (clauses.length === 0 && failed === 0) return null;
  const more = clauses.length - MOST_GROUPS;
  const parts = sentence([
    ...clauses.slice(0, MOST_GROUPS).flatMap(({ words }, i) => (i === 0 ? words : [say(', '), ...words])),
    ...(more > 0 ? [say(` and ${moreWords(more)}`)] : []),
    ...(failed > 0 ? [say(`${clauses.length > 0 ? ', ' : ''}${failed} failed`)] : []),
  ]);
  return { parts, text: parts.map((part) => part.text).join(''), failed };
}

/** One call as a step of its own: "Read parser.ts". The step shows its failure itself. */
export function describeFinishedCall(call: ToolCall, names: WorkNames = {}): WorkPart[] {
  return sentence(clausesOf([call], names).flatMap(({ words }, i) => (i === 0 ? words : [say(', '), ...words])));
}
