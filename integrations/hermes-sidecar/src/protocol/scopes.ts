/**
 * Operator scopes: what a connection asked for, and whether that covers a method.
 *
 * A method's required scope comes from the manifest, which copies it from the published protocol
 * schema (`methods[<name>].scope` in @openclaw/gateway-protocol's protocol.schema.json). HS-10 owns
 * the finer map; the rules here are the conservative minimum: admin covers everything, write covers
 * read, and a "dynamic" scope (one OpenClaw decides per call) needs write.
 */

export const KNOWN_SCOPES = [
  'operator.admin',
  'operator.read',
  'operator.write',
  'operator.approvals',
  'operator.pairing',
  'operator.questions',
] as const;

const KNOWN = new Set<string>(KNOWN_SCOPES);

/** The scopes a connect request asked for that the sidecar knows, without duplicates. */
export function grantedScopes(requested: unknown): string[] {
  if (!Array.isArray(requested)) return [];
  const out = new Set<string>();
  for (const scope of requested.slice(0, 32)) {
    if (typeof scope === 'string' && KNOWN.has(scope)) out.add(scope);
  }
  return [...out];
}

/** Whether a connection with `granted` may call a method that needs `required`. */
export function scopeAllows(granted: ReadonlySet<string>, required: string): boolean {
  if (granted.has('operator.admin')) return true;
  if (required === 'none') return true;
  if (required === 'dynamic') return granted.has('operator.write');
  if (required === 'operator.read') return granted.has('operator.read') || granted.has('operator.write');
  return granted.has(required);
}
