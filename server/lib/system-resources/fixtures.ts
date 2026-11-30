/** Reads the captured host files that the parser and collector tests share. Test-only. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '__fixtures__');

export function linuxFixture(name: string): string {
  return fs.readFileSync(path.join(root, 'linux', name), 'utf8');
}

export function darwinFixture(name: string): string {
  return fs.readFileSync(path.join(root, 'darwin', name), 'utf8');
}
