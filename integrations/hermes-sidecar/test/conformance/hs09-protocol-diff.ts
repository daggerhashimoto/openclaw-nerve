/**
 * HS-09 drift guard, OpenClaw side: what changed in a `@openclaw/gateway-protocol` release for this
 * sidecar, against what is vendored here from 2026.12.2:
 *
 * - `test/fixtures/protocol-subset.schema.json`: the frames, the definitions the chat core uses, and
 *   the `methods` entries (scopes) of every manifest method;
 * - `test/fixtures/protocol/hs-*.schema.json`: each card's definitions;
 * - `test/fixtures/protocol/hs-09.method-names.json`: every published method name and scope, which
 *   the code scan (hs09-drift-scan.ts) uses to recognise a method named in Nerve's code.
 *
 * Pure: it takes the parsed files. `hs09-protocol-release.ts` is the command that fetches a release
 * and runs it; hs09-drift.test.ts checks it on planted changes.
 */
import { readdirSync, readFileSync } from 'node:fs';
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

export interface ProtocolDiff {
  /** Manifest methods the release no longer has. */
  manifestMissing: string[];
  /** Manifest methods whose scope changed: the registry would enforce the old one. */
  scopeChanges: Array<{ method: string; from: string | null; to: string | null }>;
  /** Vendored definitions (core and every card's) that the release defines differently. */
  changedDefinitions: string[];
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

export function diffProtocol(vendored: { subset: ProtocolSchema; cards: ProtocolSchema[]; names: MethodNames }, release: ProtocolSchema): ProtocolDiff {
  const manifest = Object.entries(vendored.subset.methods);
  const definitions = new Map<string, unknown>();
  for (const file of [vendored.subset, ...vendored.cards]) {
    for (const [name, definition] of Object.entries(file.definitions ?? {})) definitions.set(name, definition);
  }
  const releaseNames = new Set(Object.keys(release.methods ?? {}));
  const vendoredNames = new Set(Object.keys(vendored.names.methods));
  return {
    manifestMissing: manifest.filter(([name]) => !releaseNames.has(name)).map(([name]) => name).sort(),
    scopeChanges: manifest
      .filter(([name, entry]) => releaseNames.has(name) && (release.methods[name].scope ?? null) !== (entry.scope ?? null))
      .map(([name, entry]) => ({ method: name, from: entry.scope ?? null, to: release.methods[name].scope ?? null }))
      .sort((a, b) => a.method.localeCompare(b.method)),
    changedDefinitions: [...definitions].filter(([name, definition]) => name in (release.definitions ?? {}) && canonical(release.definitions[name]) !== canonical(definition)).map(([name]) => name).sort(),
    missingDefinitions: [...definitions.keys()].filter((name) => !(name in (release.definitions ?? {}))).sort(),
    addedMethods: [...releaseNames].filter((name) => !vendoredNames.has(name)).sort(),
    removedMethods: [...vendoredNames].filter((name) => !releaseNames.has(name)).sort(),
  };
}

/** Whether a diff touches what the sidecar relies on (new or dropped methods elsewhere do not). */
export function diffMatters(diff: ProtocolDiff): boolean {
  return diff.manifestMissing.length > 0 || diff.scopeChanges.length > 0 || diff.changedDefinitions.length > 0 || diff.missingDefinitions.length > 0;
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

export function readVendored(): { subset: ProtocolSchema; cards: ProtocolSchema[]; names: MethodNames } {
  const read = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as ProtocolSchema;
  const cards = readdirSync(path.join(FIXTURES, 'protocol'))
    .filter((name) => /^hs-\d{2}\.schema\.json$/.test(name))
    .sort()
    .map((name) => read(path.join(FIXTURES, 'protocol', name)));
  return {
    subset: read(path.join(FIXTURES, 'protocol-subset.schema.json')),
    cards,
    names: JSON.parse(readFileSync(METHOD_NAMES_FILE, 'utf8')) as MethodNames,
  };
}

/** A readable report of a diff, one line per finding. */
export function describeDiff(diff: ProtocolDiff): string[] {
  const lines: string[] = [];
  for (const name of diff.manifestMissing) lines.push(`method gone: ${name} (the manifest lists it)`);
  for (const change of diff.scopeChanges) lines.push(`scope changed: ${change.method} ${change.from ?? '(none)'} -> ${change.to ?? '(none)'}`);
  for (const name of diff.changedDefinitions) lines.push(`definition changed: ${name}`);
  for (const name of diff.missingDefinitions) lines.push(`definition gone: ${name}`);
  if (diff.addedMethods.length > 0) lines.push(`methods added (not used by the sidecar): ${diff.addedMethods.join(', ')}`);
  if (diff.removedMethods.length > 0) lines.push(`methods removed: ${diff.removedMethods.join(', ')}`);
  return lines;
}
