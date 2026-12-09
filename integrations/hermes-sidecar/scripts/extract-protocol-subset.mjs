// Write the part of @openclaw/gateway-protocol's protocol.schema.json the sidecar's frame tests
// validate against: the frame union, the definitions those tests name, everything they reference,
// and the `methods` entries (with their scopes) of the methods in src/manifest.ts.
//
// The full schema is 5.5 MB in a 10 MB package; vendoring the subset keeps it out of Nerve's
// dependencies (install.sh runs a full `npm ci` for every user).
//
// usage:
//   npm pack @openclaw/gateway-protocol@2026.12.2   # in a scratch directory, then untar it
//   node integrations/hermes-sidecar/scripts/extract-protocol-subset.mjs \
//     <scratch>/package/protocol.schema.json 2026.12.2 \
//     integrations/hermes-sidecar/test/fixtures/protocol-subset.schema.json
import { readFileSync, writeFileSync } from 'node:fs';

const [schemaPath, version, outPath] = process.argv.slice(2);
if (!schemaPath || !version || !outPath) {
  console.error('usage: extract-protocol-subset.mjs <protocol.schema.json> <version> <out.json>');
  process.exit(2);
}

const ROOTS = [
  'RequestFrame', 'ResponseFrame', 'EventFrame', 'ErrorShape',
  'ConnectParams', 'HelloOk', 'TickEvent', 'ShutdownEvent',
  'ChatEvent', 'AgentEvent',
  'ChatSendParams', 'ChatHistoryParams', 'ChatAbortParams', 'ChatMessageGetParams', 'ChatMessageGetResult',
  'SessionsListParams', 'AgentsListParams', 'AgentsListResult',
];

// Every method name in the manifest (kept in step by hand; the manifest test checks the scopes)
const manifest = readFileSync(new URL('../src/manifest.ts', import.meta.url), 'utf8');
const methodNames = [...manifest.matchAll(/^\s*m\('([^']+)'/gm)].map((match) => match[1]);

const schema = JSON.parse(readFileSync(schemaPath, 'utf8'));
const keep = new Set();
const visit = (node) => {
  if (Array.isArray(node)) return node.forEach(visit);
  if (!node || typeof node !== 'object') return;
  const ref = node.$ref;
  if (typeof ref === 'string' && ref.startsWith('#/definitions/')) {
    const name = ref.slice('#/definitions/'.length);
    if (!keep.has(name)) {
      keep.add(name);
      visit(schema.definitions[name]);
    }
  }
  Object.values(node).forEach(visit);
};
for (const name of ROOTS) {
  if (!schema.definitions[name]) throw new Error(`definition ${name} is missing from ${schemaPath}`);
  keep.add(name);
  visit(schema.definitions[name]);
}
visit(schema.oneOf);

const subset = {
  'x-provenance': `Subset of protocol.schema.json from @openclaw/gateway-protocol ${version}, written by scripts/extract-protocol-subset.mjs: the frame union, ${ROOTS.length} named definitions and what they reference, and the methods map entries of the methods in src/manifest.ts. Definitions are copied unchanged.`,
  $schema: schema.$schema,
  $id: schema.$id,
  title: schema.title,
  description: schema.description,
  oneOf: schema.oneOf,
  discriminator: schema.discriminator,
  methods: Object.fromEntries(methodNames.filter((name) => schema.methods[name]).map((name) => [name, schema.methods[name]])),
  definitions: Object.fromEntries([...keep].sort().map((name) => [name, schema.definitions[name]])),
};
writeFileSync(outPath, `${JSON.stringify(subset, null, 1)}\n`);
console.log(`wrote ${outPath}: ${keep.size} definitions, ${Object.keys(subset.methods).length} methods`);
