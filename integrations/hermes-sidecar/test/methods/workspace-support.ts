/**
 * Shared by the workspace tests: a Hermes home in a temp directory (TMPDIR), laid out from
 * test/fixtures/hs-13-home.json, and a writer that changes a memory file the way Hermes' memory tool
 * does, as a separate process.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import { makeTempDir } from '../helpers/harness.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');
const FIXTURE = path.join(FIXTURES, 'hs-13-home.json');

/**
 * This card's subset of the published schema (@openclaw/gateway-protocol 2026.12.2, written by
 * scripts/extract-card-schemas.mjs from the patterns in hs-13-protocol.roots.json). It sits beside
 * the other fixtures rather than in test/fixtures/protocol/, where test/seams/conventions.test.ts
 * expects the ten wave-1 cards' files only, so the schema helper's `cardValidator` cannot load it;
 * it is validated here with the same Ajv options.
 */
const schemaFile = JSON.parse(readFileSync(path.join(FIXTURES, 'hs-13-protocol.schema.json'), 'utf8')) as Record<string, unknown>;
delete schemaFile.$id;
const ajv = new Ajv({ allErrors: true, strict: false, validateFormats: false });
ajv.addSchema(schemaFile, 'hs-13');

/** Throw a readable error unless `value` matches `definition` of the published schema. */
export function expectValidWorkspacePayload(definition: string, value: unknown): void {
  const validate = ajv.getSchema(`hs-13#/definitions/${definition}`);
  if (!validate) throw new Error(`no schema for ${definition}`);
  if (!validate(value)) {
    const errors = (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`);
    throw new Error(`${definition} (hs-13): ${errors.slice(0, 6).join('; ')}`);
  }
}

export const HOME_FILES = (JSON.parse(readFileSync(FIXTURE, 'utf8')) as { files: Record<string, string> }).files;

/** Whether `python3` with `fcntl` runs here: the memory lock needs it (src/workspace/lock.ts). */
export const HAS_PYTHON = spawnSync('python3', ['-I', '-S', '-c', 'import fcntl'], { stdio: 'ignore' }).status === 0;

/** A Hermes home with the fixture's files (or `files`), and its real path. */
export async function makeHermesHome(files: Record<string, string> = HOME_FILES): Promise<string> {
  const home = await fs.realpath(await makeTempDir('hermes-home'));
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(home, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, { mode: 0o600 });
  }
  return home;
}

/**
 * Hermes' memory `add`, as tools/memory_tool_store.py:355-421 does it: take the exclusive flock on
 * `<file>.lock` (:260-303), read the file again, append the entry unless it is there, replace the
 * file through a temp file and a rename (:715-721, utils/files.py:418-470).
 */
const HERMES_ADD = `import os,sys,fcntl,tempfile
path,content,hold=sys.argv[1],sys.argv[2],sys.argv[3]=='hold'
fd=os.open(path+'.lock',os.O_RDWR|os.O_CREAT|getattr(os,'O_NOFOLLOW',0),0o600)
fcntl.flock(fd,fcntl.LOCK_EX)
sys.stdout.write('locked\\n');sys.stdout.flush()
if hold:
 sys.stdin.readline()
raw=open(path,encoding='utf-8-sig').read() if os.path.exists(path) else ''
entries=list(dict.fromkeys(e.strip() for e in raw.split('\\n\\u00a7\\n') if e.strip()))
if content not in entries:
 entries.append(content)
f=tempfile.NamedTemporaryFile('w',dir=os.path.dirname(path),prefix='.mem_',suffix='.tmp',delete=False,encoding='utf-8')
f.write('\\n\\u00a7\\n'.join(entries));f.flush();os.fsync(f.fileno());f.close()
os.replace(f.name,path)
fcntl.flock(fd,fcntl.LOCK_UN)
sys.stdout.write('done\\n');sys.stdout.flush()
`;

export interface HermesWrite {
  /** Resolves once the writer holds the lock. */
  locked: Promise<void>;
  /** With `hold`, let it go on to read and write. */
  go(): void;
  /** Resolves once it wrote and let the lock go. */
  done: Promise<void>;
  child: ChildProcess;
}

/** Add `entry` to the memory file at `file` as Hermes would; with `hold`, wait under the lock for `go()`. */
export function hermesAdd(file: string, entry: string, options: { hold?: boolean } = {}): HermesWrite {
  const child = spawn('python3', ['-I', '-S', '-c', HERMES_ADD, file, entry, options.hold ? 'hold' : 'now'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  let onLocked!: () => void;
  let onDone!: () => void;
  let onFail!: (err: Error) => void;
  const locked = new Promise<void>((resolve, reject) => {
    onLocked = resolve;
    onFail = reject;
  });
  const done = new Promise<void>((resolve, reject) => {
    onDone = resolve;
    child.once('close', (code) => (code === 0 ? resolve() : reject(new Error(`Hermes-style writer exited ${code}`))));
    child.once('error', reject);
  });
  done.catch(() => {});
  locked.catch(() => {});
  child.stdout!.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
    if (output.includes('locked\n')) onLocked();
    if (output.includes('done\n')) onDone();
  });
  child.once('close', () => onFail(new Error('Hermes-style writer exited before it held the lock')));
  return { locked, go: () => child.stdin!.write('go\n'), done, child };
}
