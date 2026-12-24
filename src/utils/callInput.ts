/**
 * What a call was given, as plain text for its opened step: the whole command, the words that were searched
 * for, the address, the message. The line above it is a summary, and may name only the harmless part.
 */

import { canonicalTool, FILE_KEYS, filePathOf } from './explainToolUse';
import { commandText, redactSecrets, unwrapShell } from './helpers';

type Input = Record<string, unknown>;

/** One argument is shown up to here. The arguments of an unknown tool can be whole files. */
const MOST_VALUE = 4000;

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
const texts = (value: unknown) => (Array.isArray(value) ? value.map(text).filter(Boolean) : []);

function valueText(value: unknown): string {
  const words = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  return words.length > MOST_VALUE ? `${words.slice(0, MOST_VALUE - 1)}…` : words;
}

/** Every argument on a line of its own: "query: when the tests ran". */
const named = (given: readonly (readonly [string, unknown])[]) => given.map(([name, value]) => `${name}: ${valueText(value)}`).join('\n');

/** All that was given. A text that stands alone needs no name. */
function everything(input: Input): string {
  const given = Object.entries(input).filter(([, value]) => value !== undefined && value !== null && value !== '');
  return given.length === 1 && typeof given[0][1] === 'string' ? valueText(given[0][1]) : named(given);
}

function wordsOf(name: string, input: Input): string {
  switch (canonicalTool(name)) {
    case 'exec': return unwrapShell(commandText(input).trim()) || text(input.input) || everything(input);
    // What they wrote stands under the step as a diff or a file
    case 'edit':
    case 'write':
    case 'apply_patch': return '';
    case 'read': {
      const rest = Object.entries(input).filter(([key]) => !FILE_KEYS.includes(key));
      return [filePathOf(input), named(rest)].filter(Boolean).join('\n');
    }
    case 'web_search': return texts(input.queries).join('\n') || text(input.query) || everything(input);
    case 'web_fetch': return texts(input.urls).join('\n') || text(input.url) || everything(input);
    case 'memory_search': return text(input.query) || everything(input);
    default: return everything(input);
  }
}

/** Empty where the step shows it another way, or nothing was given. */
export function inputOf(name: string, input: Input | null | undefined): string {
  return input && typeof input === 'object' ? redactSecrets(wordsOf(name, input)).trim() : '';
}
