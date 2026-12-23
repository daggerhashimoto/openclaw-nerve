/**
 * Whether a text is JSON, and the line to look at when it is not.
 *
 * Browsers word this differently and one of them never says where, so the place is found here. The
 * browser's own parser still decides whether the text is JSON.
 */

const SPACE = /[\t\n\r ]*/y;
const STRING = /"(?:[^"\\\p{Cc}]|[\x7f-\x9f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/uy;
const OTHER_VALUE = /(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?![\w.+-])/y;

/** Where the text stops making sense as JSON, or null when it is JSON to the end. */
function firstOddPlace(text: string): number | null {
  let at = 0;
  const take = (pattern: RegExp): boolean => {
    pattern.lastIndex = at;
    const found = pattern.exec(text);
    if (found) at += found[0].length;
    return found !== null;
  };
  const sign = (wanted: string): boolean => {
    if (text[at] !== wanted) return false;
    at += 1;
    take(SPACE);
    return true;
  };
  /** The bracket that closes each list and object the place is inside of. */
  const inside: Array<']' | '}'> = [];
  const name = () => take(STRING) && (take(SPACE), sign(':'));

  take(SPACE);
  for (;;) {
    // A value. An opening bracket leads to the first value inside, unless it closes at once.
    if (sign('{')) {
      inside.push('}');
      if (text[at] !== '}') {
        if (!name()) return at;
        continue;
      }
    } else if (sign('[')) {
      inside.push(']');
      if (text[at] !== ']') continue;
    } else if (!take(STRING) && !take(OTHER_VALUE)) {
      return at;
    } else {
      take(SPACE);
    }
    // After it, everything that ends here ends, or a comma leads to the next one
    while (inside.length > 0 && sign(inside[inside.length - 1])) inside.pop();
    if (inside.length === 0) return at === text.length ? null : at;
    if (!sign(',')) return at;
    if (inside[inside.length - 1] === '}' && !name()) return at;
  }
}

export interface JsonProblem {
  /** The line to look at, counted from 1. */
  line: number;
  /** Where that line begins in the text. */
  offset: number;
}

/** What keeps a text from being JSON, or null when it is. */
export function jsonProblem(text: string): JsonProblem | null {
  try {
    JSON.parse(text);
    return null;
  } catch {
    const odd = firstOddPlace(text) ?? text.length;
    // Where the text just ends, the last line with something on it is the one to look at
    const at = Math.min(odd, text.trimEnd().length);
    const before = text.slice(0, at);
    return { line: before.split('\n').length, offset: before.lastIndexOf('\n') + 1 };
  }
}

export function jsonProblemInWords({ line }: JsonProblem): string {
  return `This is not valid JSON yet. Look at line ${line}, or just before it.`;
}
