/**
 * HS-09: check a `@openclaw/gateway-protocol` release against this sidecar.
 *
 *   npx tsx integrations/hermes-sidecar/test/conformance/hs09-protocol-release.ts <version | protocol.schema.json> [--test] [--write-names] [--keep]
 *
 * - With a version, it packs that release from the npm registry into a temp directory (under
 *   TMPDIR) and unpacks it; with a path, it reads that `protocol.schema.json`.
 * - It prints what changed for the sidecar (hs09-protocol-diff.ts): manifest methods gone or with
 *   another scope, vendored definitions changed or gone, methods added or removed.
 * - `--test` then runs the sidecar's tests with `HERMES_SIDECAR_PROTOCOL_SCHEMA` set to the release,
 *   so every frame, result and event the tests record, the manifest's scopes and each card's
 *   payloads are validated against it (test/helpers/schema.ts).
 * - `--write-names` rewrites test/fixtures/protocol/hs-09.method-names.json from the release: do it
 *   when the sidecar moves to that release, together with the subset and the cards' schema files.
 *
 * It exits 1 when something the sidecar relies on changed or a test failed. It needs the network
 * only to fetch a release by version; it never runs as part of the test suite. See docs/hs-09.md.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeDiff, diffMatters, diffProtocol, METHOD_NAMES_FILE, methodNamesOf, readVendored, releaseProblems, type ProtocolSchema } from './hs09-protocol-diff.js';

const PACKAGE = '@openclaw/gateway-protocol';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

function usage(): never {
  process.stderr.write('usage: hs09-protocol-release.ts <version | path/to/protocol.schema.json> [--test] [--write-names] [--keep]\n');
  process.exit(2);
}

/** The release's schema file and its version, fetched when a version is given. */
function locate(arg: string, keep: boolean): { schemaPath: string; version: string; cleanup: () => void } {
  if (arg.endsWith('.json')) {
    if (!existsSync(arg)) usage();
    const pkg = path.join(path.dirname(arg), 'package.json');
    const version = existsSync(pkg) ? String((JSON.parse(readFileSync(pkg, 'utf8')) as { version?: unknown }).version ?? 'unknown') : 'unknown';
    return { schemaPath: path.resolve(arg), version, cleanup: () => {} };
  }
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(arg)) usage();
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hermes-sidecar-protocol-'));
  const cleanup = () => {
    if (!keep) rmSync(dir, { recursive: true, force: true });
  };
  try {
    execFileSync('npm', ['pack', `${PACKAGE}@${arg}`, '--pack-destination', dir, '--silent'], { stdio: ['ignore', 'pipe', 'inherit'] });
    const tarball = readdirSync(dir).find((name) => name.endsWith('.tgz'));
    if (!tarball) throw new Error('npm pack wrote no tarball');
    execFileSync('tar', ['-xzf', path.join(dir, tarball), '-C', dir], { stdio: 'inherit' });
  } catch (err) {
    cleanup();
    throw err;
  }
  return { schemaPath: path.join(dir, 'package', 'protocol.schema.json'), version: arg, cleanup };
}

function main(): void {
  const args = process.argv.slice(2);
  const target = args.find((arg) => !arg.startsWith('--'));
  if (!target) usage();
  const flags = new Set(args.filter((arg) => arg.startsWith('--')));
  for (const flag of flags) if (!['--test', '--write-names', '--keep'].includes(flag)) usage();

  const { schemaPath, version, cleanup } = locate(target, flags.has('--keep'));
  let failed = false;
  try {
    // A file that is not a release's schema is refused before anything is compared or written
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(schemaPath, 'utf8'));
    } catch {
      parsed = null;
    }
    const problems = parsed === null ? ['not JSON'] : releaseProblems(parsed);
    if (flags.has('--write-names') && version === 'unknown') problems.push('its release is unknown (no package.json beside it): pass a version, or the unpacked package');
    if (problems.length > 0) {
      process.stderr.write(`${schemaPath} is not a usable protocol.schema.json: ${problems.join('; ')}\n`);
      process.exitCode = 2;
      return;
    }
    const release = parsed as ProtocolSchema;
    const vendored = readVendored();
    const diff = diffProtocol(vendored, release);
    process.stdout.write(`${PACKAGE} ${version} against the vendored ${vendored.names.version}:\n`);
    const lines = describeDiff(diff);
    process.stdout.write(lines.length > 0 ? `${lines.map((line) => `  ${line}`).join('\n')}\n` : '  nothing changed for the sidecar\n');
    if (diffMatters(diff)) failed = true;

    if (flags.has('--write-names')) {
      writeFileSync(METHOD_NAMES_FILE, `${JSON.stringify(methodNamesOf(release, version), null, 1)}\n`);
      process.stdout.write(`wrote ${path.relative(REPO, METHOD_NAMES_FILE)}\n`);
    }

    if (flags.has('--test')) {
      process.stdout.write(`running the sidecar's tests against ${version}\n`);
      const run = spawnSync('npx', ['vitest', 'run', '--project', 'node', 'integrations/hermes-sidecar'], {
        cwd: REPO,
        stdio: 'inherit',
        env: { ...process.env, HERMES_SIDECAR_PROTOCOL_SCHEMA: schemaPath },
      });
      if (run.status !== 0) failed = true;
    }
  } finally {
    if (flags.has('--keep')) process.stdout.write(`kept ${schemaPath}\n`);
    cleanup();
  }
  process.exit(failed ? 1 : 0);
}

main();
