/**
 * Whether a few lines of Python, given on the spot, can only have looked at things.
 *
 * Every name that is called or reached through a dot has to be on a list, every import too, and `open` may
 * only read. Anything else is a no. See `readOnlyCommand` for why a wrong no is the cheap mistake.
 */

const words = (list: string) => new Set(list.split(' '));

const MODULES = words('ast base64 collections configparser csv datetime difflib fnmatch functools glob hashlib html itertools json math operator os pathlib pprint re statistics string struct sys textwrap time tomllib');

const KEYWORDS = words('and as assert break continue def elif else except finally for from if import in is lambda not or pass raise return try while with None True False');

/** Fine to call by their bare name. `open` is looked at by itself. */
const FUNCTIONS = words(
  'abs all any bool bytes chr dict divmod enumerate filter float format frozenset hash hex int isinstance iter len list map max min next ord pprint '
  + 'print range repr reversed round set sorted str sum tuple type zip Counter OrderedDict Path PurePath defaultdict deque exit',
);

/** Fine to reach through a dot, whatever they belong to. `replace`, `write`, `touch` and the like can change a file. */
const MEMBERS = words(
  'Counter DictReader JSONDecodeError OrderedDict Path abspath add append argv b64decode basename capitalize center chain clear compile copy count date datetime decode defaultdict '
  + 'deque digest dirname dumps encode endswith environ error exists exit expanduser extend find findall finditer fnmatch format fromisoformat fromtimestamp fullmatch get getcwd getenv '
  + 'getmtime getsize glob group groupby groupdict groups hexdigest iglob index insert is_dir is_file isalnum isalpha isdigit isdir isfile islice isoformat isspace items iterdir '
  + 'join joinpath keys listdir literal_eval ljust load loads lower lstrip match md5 mean median most_common name now parent parents parse partition parts path pformat pop pprint '
  + 'read read_bytes read_text reader readline readlines relative_to relpath resolve rfind rglob rjust rpartition rsplit rstrip scandir search seek sep setdefault sha1 sha256 sort '
  + 'split splitext splitlines st_mtime st_mode st_size start startswith stat stdin stdout stderr stem strftime strip strptime sub suffix tell time timedelta title today total_seconds '
  + 'union update upper utcnow values walk zfill',
);

/** Names that could reach anything else. */
const REFUSED = words('breakpoint compile delattr eval exec getattr globals input locals memoryview open setattr vars');

const TOKEN = /#[^\n]*|([A-Za-z]{0,2})('''[\s\S]*?'''|"""[\s\S]*?"""|'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*")|[A-Za-z_]\w*|\d[\w.]*|\n|[^\S\n]+|\\\n|[^\s\w]/gy;

/** Stand for a text in the code: one that `open` takes for reading, and any other. */
const READING = "'r'";
const TEXT = "''";

/** The code without comments and texts, and what stands in the braces of its f-strings. Null when it cannot be read. */
function tokensOf(code: string): string[] | null {
  const tokens: string[] = [];
  let end = 0;
  for (const [token, prefix, text] of code.matchAll(TOKEN)) {
    end += token.length;
    if (text === undefined) {
      if (/^['"]$/.test(token)) return null;
      if (!/^(?:#|\\\n|[^\S\n])/.test(token)) tokens.push(token);
      continue;
    }
    if (!/^(?:r|b|u|f|rb|br|fr|rf)?$/i.test(prefix)) return null;
    const inside = /^(?:'''|""")/.test(text) ? text.slice(3, -3) : text.slice(1, -1);
    if (/f/i.test(prefix)) {
      const filled = inside.replace(/\{\{|\}\}/g, '');
      const parts = [...filled.matchAll(/\{([^{}]*)\}/g)].map((match) => match[1]);
      if (/[{}]/.test(filled.replace(/\{[^{}]*\}/g, ''))) return null;
      for (const part of parts) {
        const inner = tokensOf(part);
        if (!inner) return null;
        tokens.push('(', ...inner, ')');
      }
    }
    tokens.push(/^r[bt]?$/.test(inside) ? READING : TEXT);
  }
  return end === code.length ? tokens : null;
}

/** Whether the `open(` whose bracket stands at `from` only reads. */
function opensToRead(tokens: readonly string[], from: number): boolean {
  let depth = 0;
  let start = from + 1;
  const given: (readonly string[])[] = [];
  for (let i = from; i < tokens.length; i += 1) {
    if (/^[([{]$/.test(tokens[i])) depth += 1;
    else if (/^[)\]}]$/.test(tokens[i])) depth -= 1;
    if (depth === 0 || (depth === 1 && tokens[i] === ',')) {
      given.push(tokens.slice(start, i).filter((token) => token !== '\n'));
      start = i + 1;
    }
    if (depth === 0) {
      return given.every((argument, at) => {
        if (argument.length === 0) return true;
        if (argument[0] === '*') return false;
        if (argument[1] === '=') return argument[0] === 'mode' ? argument.length === 3 && argument[2] === READING : /^(?:encoding|errors|newline|file)$/.test(argument[0]);
        return at === 0 || (at === 1 && argument.length === 1 && argument[0] === READING);
      });
    }
  }
  return false;
}

export function isReadOnlyPython(code: string): boolean {
  const tokens = tokensOf(code);
  if (!tokens || !tokens.some((token) => token !== '\n')) return false;
  // Functions of its own do no more than what stands in them
  const own = new Set(tokens.filter((_, i) => tokens[i - 1] === 'def'));
  let importing: 'module' | 'name' | null = null;
  return tokens.every((token, i) => {
    const before = tokens[i - 1];
    if (token === '\n' || token === ';') {
      importing = null;
      return true;
    }
    // Python reads letters of other alphabets as these, and a list, a star or a dot may bring in any name
    if (!/^[A-Za-z_]/.test(token)) return /^[ -~]+$/.test(token) && !/^[@`\\]$/.test(token) && !(importing === 'name' && /^[(*]$/.test(token)) && !(token === '.' && before === 'from');
    if (/^__/.test(token)) return token === '__name__';
    if (token === 'import') {
      importing = importing === 'module' ? 'name' : 'module';
      return true;
    }
    if (token === 'from' && (before === undefined || before === '\n' || before === ';')) {
      importing = 'module';
      return true;
    }
    if (importing === 'module' && token !== 'as' && before !== 'as') return before === '.' ? MEMBERS.has(token) : MODULES.has(token);
    if (importing === 'name' && token !== 'as' && before !== 'as') return FUNCTIONS.has(token) || MEMBERS.has(token) || MODULES.has(token);
    if (KEYWORDS.has(token)) return true;
    if (before === '.') return MEMBERS.has(token);
    if (token === 'open' && tokens[i + 1] === '(') return opensToRead(tokens, i + 1);
    if (REFUSED.has(token)) return false;
    if (tokens[i + 1] !== '(') return true;
    // `from os import remove` was refused above, so an imported name is fine
    return before === 'def' || own.has(token) || FUNCTIONS.has(token) || MEMBERS.has(token);
  });
}
