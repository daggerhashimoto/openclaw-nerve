// Write each group's own subset of @openclaw/gateway-protocol's protocol.schema.json, so a
// group validates its params, results and events without touching a file another group regenerates.
//
// For every `test/fixtures/protocol/<group>.roots.json` (or only the groups named on the command
// line) this writes `test/fixtures/protocol/<group>.schema.json`: the definitions whose names match
// the group's `patterns`, everything they reference, and the `methods` entries (scopes) of the
// methods src/manifest.ts gives that group. A roots file may `include` other groups' roots (conformance
// validates everything). Each output is self-contained.
//
// A group that needs another definition adds a pattern to its own roots file and regenerates its
// own schema file only:
//   npm pack @openclaw/gateway-protocol@2026.12.2   # in an empty directory, then untar it
//   node integrations/hermes-sidecar/scripts/extract-group-schemas.mjs \
//     <dir>/package/protocol.schema.json 2026.12.2 cron
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [schemaPath, version, ...onlyGroups] = process.argv.slice(2);
if (!schemaPath || !version) {
  console.error('usage: extract-group-schemas.mjs <protocol.schema.json> <version> [group ...]');
  process.exit(2);
}

/**
 * The definition a local reference points into: the first JSON Pointer token after
 * `#/definitions/`, decoded (`#/definitions/B/properties/x` is inside B). Throws when the pointer
 * does not resolve, so a subset never holds a reference it cannot satisfy.
 */
function definitionOf(schema, ref) {
  const tokens = decodeURIComponent(ref.slice(2)).split('/').map((t) => t.replace(/~1/g, '/').replace(/~0/g, '~'));
  let node = schema;
  for (const token of tokens) {
    node = node !== null && typeof node === 'object' && Object.hasOwn(node, token) ? node[token] : undefined;
    if (node === undefined) throw new Error(`reference ${ref} does not resolve`);
  }
  return tokens[1];
}

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, '../test/fixtures/protocol');
const schema = JSON.parse(readFileSync(schemaPath, 'utf8'));
const manifest = readFileSync(path.join(here, '../src/manifest.ts'), 'utf8');
const ownerOf = new Map([...manifest.matchAll(/^\s*m\('([^']+)',\s*'[^']+',\s*'[^']+',\s*'([^']+)'/gm)].map((m) => [m[1], m[2]]));

const rootsOf = (group) => JSON.parse(readFileSync(path.join(dir, `${group}.roots.json`), 'utf8'));
const groups = readdirSync(dir).filter((f) => f.endsWith('.roots.json')).map((f) => f.slice(0, -'.roots.json'.length)).sort();

function patternsOf(group, seen = new Set()) {
  if (seen.has(group)) return [];
  seen.add(group);
  const roots = rootsOf(group);
  return [...(roots.patterns ?? []), ...(roots.include ?? []).flatMap((other) => patternsOf(other, seen))];
}

function groupsOf(group, seen = new Set()) {
  if (seen.has(group)) return [];
  seen.add(group);
  return [group, ...(rootsOf(group).include ?? []).flatMap((other) => groupsOf(other, seen))];
}

for (const group of onlyGroups.length > 0 ? onlyGroups : groups) {
  const patterns = patternsOf(group).map((p) => new RegExp(p));
  const roots = Object.keys(schema.definitions).filter((name) => patterns.some((re) => re.test(name))).sort();
  const keep = new Set();
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== 'object') return;
    const ref = node.$ref;
    if (typeof ref === 'string' && ref.startsWith('#/definitions/')) {
      const name = definitionOf(schema, ref);
      if (!keep.has(name)) {
        keep.add(name);
        visit(schema.definitions[name]);
      }
    }
    Object.values(node).forEach(visit);
  };
  for (const name of roots) {
    keep.add(name);
    visit(schema.definitions[name]);
  }
  const owners = new Set(groupsOf(group));
  const methods = Object.fromEntries([...ownerOf]
    .filter(([name, owner]) => owners.has(owner) && schema.methods[name])
    .map(([name]) => [name, schema.methods[name]]));
  const out = {
    'x-provenance': `Subset of protocol.schema.json from @openclaw/gateway-protocol ${version} for ${group}, written by scripts/extract-group-schemas.mjs from test/fixtures/protocol/${group}.roots.json: ${roots.length} definitions named there and what they reference, and the methods map entries of the manifest methods owned by ${[...owners].sort().join(', ')}. Definitions are copied unchanged.`,
    $schema: schema.$schema,
    $id: `${schema.$id}#${group}`,
    methods,
    roots,
    definitions: Object.fromEntries([...keep].sort().map((name) => [name, schema.definitions[name]])),
  };
  const file = path.join(dir, `${group}.schema.json`);
  writeFileSync(file, `${JSON.stringify(out, null, 1)}\n`);
  console.log(`wrote ${path.relative(process.cwd(), file)}: ${roots.length} roots, ${keep.size} definitions, ${Object.keys(methods).length} methods`);
}
