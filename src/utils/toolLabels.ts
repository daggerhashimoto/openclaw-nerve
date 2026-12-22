/** Names for files, sites and searches, as a person would say them. */
import { redactSecrets } from './helpers';

/** Names that say little without the folder they are in. */
const COMMON_FILE = /^(?:index|main|mod|lib|page|layout|route|types|utils|helpers|config|__init__|readme|package|changelog)\.[a-z]+$/i;

const SOME_FILES = 'some files';

/** A file by its own name, with the folder only when the name needs it. */
export function fileLabel(path: string): string {
  const parts = path.trim().split('/').filter(Boolean);
  const name = parts.at(-1);
  if (!name || name === '.' || name === '..' || /[$*?{}]/.test(name)) return SOME_FILES;
  const folder = parts.at(-2);
  const named = folder && /^[\w.@-]+$/.test(folder) && !/^(?:\.+|~|src|home|workspace)$/.test(folder) ? folder : '';
  if (/^skill\.md$/i.test(name) && named) return `the ${named} skill`;
  return COMMON_FILE.test(name) && named ? `${name} in ${named}` : name;
}

/** Several files: the first by name, the others counted. */
export function filesLabel(paths: string[]): string {
  const first = paths.length > 0 ? fileLabel(paths[0]) : SOME_FILES;
  const more = paths.length - 1;
  return more < 1 || first === SOME_FILES ? first : `${first} and ${more} more ${more === 1 ? 'file' : 'files'}`;
}

/** The site an address is on; empty when it is none. */
export function hostLabel(url: string | undefined): string {
  try {
    const { hostname } = new URL(url ?? '');
    return /^(?:localhost|127\.|0\.0\.0\.0|\[::1\])/.test(hostname) ? 'this machine' : hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** Long, unbroken and with digits in it: more likely a key than a word. */
const LIKE_A_KEY = /^(?=.*\d)(?=.*[a-z])[\w-]{20,}$/i;

/** A search as typed, when it reads as words; a pattern full of symbols does not, nor does a key or a hidden secret. */
export function readableTerm(term: string | undefined): string {
  const clean = redactSecrets(term?.trim() ?? '');
  return !LIKE_A_KEY.test(clean) && /^[\p{L}\p{N}_ .,'/@#:-]{2,48}$/u.test(clean) && /\p{L}/u.test(clean) ? `“${clean}”` : '';
}
