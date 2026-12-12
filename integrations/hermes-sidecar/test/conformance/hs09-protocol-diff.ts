/**
 * HS-09 drift guard, OpenClaw side: what changed in a `@openclaw/gateway-protocol` release for this
 * sidecar, against what is vendored here from 2026.12.2:
 *
 * - `test/fixtures/protocol-subset.schema.json`: the frames, the definitions the chat core uses, and
 *   the `methods` entries (scopes) of every manifest method;
 * - `test/fixtures/protocol/*.schema.json`: each group's definitions;
 * - `test/fixtures/protocol/hs-09.method-names.json`: every published method name and scope, which
 *   the code scan (hs09-drift-scan.ts) uses to recognise a method named in Nerve's code.
 *
 * Pure: it takes the parsed files. `hs09-protocol-release.ts` is the command that fetches a release
 * and runs it; hs09-drift.test.ts checks it on planted changes.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ProtocolSchema {
  methods: Record<string, { scope?: string; since?: string }>;
  definitions: Record<string, unknown>;
  [key: string]: unknown;
}

export interface MethodNames {
  version: string;
  methods: Record<string, string | null>;
}

/** One vendored schema file and its name under test/fixtures. */
export interface VendoredFile {
  file: string;
  schema: ProtocolSchema;
}

export interface Vendored {
  subset: ProtocolSchema;
  groups: VendoredFile[];
  names: MethodNames;
}

export const SUBSET_FILE = 'protocol-subset.schema.json';
export const PROTOCOL_PACKAGE = '@openclaw/gateway-protocol';

/**
 * The release a local schema file belongs to: the version of the `package.json` beside it, only
 * when that file is the protocol package's own; otherwise unknown (it can still be compared, but
 * never stamped into the names fixture).
 */
export function localRelease(schemaPath: string): string {
  const pkg = path.join(path.dirname(schemaPath), 'package.json');
  if (!existsSync(pkg)) return 'unknown';
  try {
    const meta = JSON.parse(readFileSync(pkg, 'utf8')) as { name?: unknown; version?: unknown };
    return meta.name === PROTOCOL_PACKAGE && typeof meta.version === 'string' && /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(meta.version) ? meta.version : 'unknown';
  } catch {
    return 'unknown';
  }
}


export interface ProtocolDiff {
  /** The root frame union (`oneOf` and its `discriminator`) differs: every frame is checked against it. */
  rootChanged: boolean;
  /** Manifest methods the release no longer has. */
  manifestMissing: string[];
  /** Manifest methods whose scope changed: the registry would enforce the old one. */
  scopeChanges: Array<{ method: string; from: string | null; to: string | null }>;
  /** Vendored definitions (core and every group's) that the release defines differently, in any copy. */
  changedDefinitions: string[];
  /** Each vendored copy that differs, as `<file>: <definition>` (a definition can be vendored in several files). */
  changedCopies: string[];
  /** Vendored definitions the release no longer has. */
  missingDefinitions: string[];
  /** Methods the release adds or drops against the vendored list of names (for the code scan). */
  addedMethods: string[];
  removedMethods: string[];
}

/** JSON with object keys sorted: two definitions compare equal when they say the same. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function diffProtocol(vendored: Vendored, release: ProtocolSchema): ProtocolDiff {
  const manifest = Object.entries(vendored.subset.methods);
  const files: VendoredFile[] = [{ file: SUBSET_FILE, schema: vendored.subset }, ...vendored.groups];
  const changedCopies: string[] = [];
  const changed = new Set<string>();
  const missing = new Set<string>();
  // Every copy is compared on its own: one file that still matches must not hide another that does not
  for (const { file, schema } of files) {
    for (const [name, definition] of Object.entries(schema.definitions ?? {})) {
      if (!(name in (release.definitions ?? {}))) missing.add(name);
      else if (canonical(release.definitions[name]) !== canonical(definition)) {
        changed.add(name);
        changedCopies.push(`${file}: ${name}`);
      }
    }
  }
  const releaseNames = new Set(Object.keys(release.methods ?? {}));
  const vendoredNames = new Set(Object.keys(vendored.names.methods));
  const root = (schema: ProtocolSchema) => canonical({ oneOf: schema.oneOf ?? null, discriminator: schema.discriminator ?? null });
  return {
    rootChanged: root(vendored.subset) !== root(release),
    manifestMissing: manifest.filter(([name]) => !releaseNames.has(name)).map(([name]) => name).sort(),
    scopeChanges: manifest
      .filter(([name, entry]) => releaseNames.has(name) && (release.methods[name].scope ?? null) !== (entry.scope ?? null))
      .map(([name, entry]) => ({ method: name, from: entry.scope ?? null, to: release.methods[name].scope ?? null }))
      .sort((a, b) => a.method.localeCompare(b.method)),
    changedDefinitions: [...changed].sort(),
    changedCopies: changedCopies.sort(),
    missingDefinitions: [...missing].sort(),
    addedMethods: [...releaseNames].filter((name) => !vendoredNames.has(name)).sort(),
    removedMethods: [...vendoredNames].filter((name) => !releaseNames.has(name)).sort(),
  };
}

/**
 * Why a file cannot be a release's protocol.schema.json; empty when it can. Checked before
 * anything is compared or written, so a wrong file never replaces a vendored one.
 */
export function releaseProblems(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ['not a JSON object'];
  const schema = value as Partial<ProtocolSchema>;
  const problems: string[] = [];
  const methods = schema.methods;
  if (!methods || typeof methods !== 'object' || Array.isArray(methods) || Object.keys(methods).length === 0) problems.push('no `methods` map');
  else if (Object.values(methods).some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry))) problems.push('a `methods` entry is not an object');
  // A scope is a string, or absent (the names fixture writes null for none)
  else if (Object.values(methods).some((entry) => entry.scope !== undefined && entry.scope !== null && typeof entry.scope !== 'string')) problems.push('a method `scope` is neither a string nor absent');
  const definitions = schema.definitions;
  if (!definitions || typeof definitions !== 'object' || Array.isArray(definitions) || Object.keys(definitions).length === 0) problems.push('no `definitions` map');
  if (!Array.isArray(schema.oneOf) || schema.oneOf.length === 0) problems.push('no root frame union (`oneOf`)');
  return problems;
}

/** The release a vendored file says it came from (its `x-provenance`, or the names file's `version`). */
export function releaseOf(file: object): string | null {
  const { version, 'x-provenance': provenance } = file as { version?: unknown; 'x-provenance'?: unknown };
  if (typeof version === 'string') return version;
  const match = typeof provenance === 'string' ? /@openclaw\/gateway-protocol (\S+?)[,\s]/.exec(provenance) : null;
  return match ? match[1] : null;
}

/** Each vendored file and the release it says it came from: all must agree. */
export function vendoredReleases(vendored: Vendored): Array<{ file: string; release: string | null }> {
  return [
    { file: SUBSET_FILE, release: releaseOf(vendored.subset) },
    ...vendored.groups.map(({ file, schema }) => ({ file, release: releaseOf(schema) })),
    { file: 'protocol/hs-09.method-names.json', release: releaseOf(vendored.names) },
  ];
}

/** Whether a diff touches what the sidecar relies on (new or dropped methods elsewhere do not). */
export function diffMatters(diff: ProtocolDiff): boolean {
  return diff.rootChanged || diff.manifestMissing.length > 0 || diff.scopeChanges.length > 0 || diff.changedDefinitions.length > 0 || diff.missingDefinitions.length > 0;
}

/** The list of names to vendor from a release: every method and its scope. */
export function methodNamesOf(release: ProtocolSchema, version: string): MethodNames & { 'x-provenance': string } {
  const methods: Record<string, string | null> = {};
  for (const name of Object.keys(release.methods ?? {}).sort()) methods[name] = release.methods[name].scope ?? null;
  return {
    'x-provenance': `Every method name and scope in protocol.schema.json of @openclaw/gateway-protocol ${version}, written by test/conformance/hs09-protocol-release.ts --write-names. The code scan (test/conformance/hs09-drift-scan.ts) uses it to recognise a method named in Nerve's code.`,
    version,
    methods,
  };
}

// ─── The vendored files ───────────────────────────────────────────────────────

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');
export const METHOD_NAMES_FILE = path.join(FIXTURES, 'protocol/hs-09.method-names.json');

export function readVendored(): Vendored {
  const read = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as ProtocolSchema;
  const groups = readdirSync(path.join(FIXTURES, 'protocol'))
    .filter((name) => /^[a-z][a-z0-9-]*\.schema\.json$/.test(name))
    .sort()
    .map((name) => ({ file: `protocol/${name}`, schema: read(path.join(FIXTURES, 'protocol', name)) }));
  return {
    subset: read(path.join(FIXTURES, SUBSET_FILE)),
    groups,
    names: JSON.parse(readFileSync(METHOD_NAMES_FILE, 'utf8')) as MethodNames,
  };
}

/** A readable report of a diff, one line per finding. */
export function describeDiff(diff: ProtocolDiff): string[] {
  const lines: string[] = [];
  if (diff.rootChanged) lines.push('frame union changed: the root `oneOf` every frame is checked against');
  for (const name of diff.manifestMissing) lines.push(`method gone: ${name} (the manifest lists it)`);
  for (const change of diff.scopeChanges) lines.push(`scope changed: ${change.method} ${change.from ?? '(none)'} -> ${change.to ?? '(none)'}`);
  for (const name of diff.changedDefinitions) {
    const files = diff.changedCopies.filter((copy) => copy.endsWith(`: ${name}`)).map((copy) => copy.slice(0, -(name.length + 2)));
    lines.push(`definition changed: ${name} (in ${files.join(', ')})`);
  }
  for (const name of diff.missingDefinitions) lines.push(`definition gone: ${name}`);
  if (diff.addedMethods.length > 0) lines.push(`methods added (not used by the sidecar): ${diff.addedMethods.join(', ')}`);
  if (diff.removedMethods.length > 0) lines.push(`methods removed: ${diff.removedMethods.join(', ')}`);
  return lines;
}
