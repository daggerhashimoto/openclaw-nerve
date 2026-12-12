/**
 * Operator scopes: what a connection asked for, and whether that covers a method.
 *
 * A method's required scope comes from the manifest, which copies it from the published protocol
 * schema (`methods[<name>].scope` in @openclaw/gateway-protocol's protocol.schema.json). The rules
 * follow OpenClaw 2026.12.2 (src/shared/operator-scope-compat.ts `operatorScopeSatisfied`):
 *
 * - `operator.admin` covers every scope;
 * - `operator.write` covers `operator.read`, `operator.talk`, `operator.cron` and the session scopes;
 * - `operator.read` and `operator.sessions.write` cover `operator.sessions.read`;
 * - `operator.approvals`, `operator.questions`, `operator.pairing` and the rest only themselves.
 *
 * A "dynamic" scope is one OpenClaw works out per call from the params. `requiredScope` does that for
 * the dynamic methods Nerve uses (src/shared/session-method-scopes-base.ts and
 * src/gateway/method-scopes.ts in OpenClaw 2026.12.2), and the hardening applies it before dispatch;
 * `scopeAllows` alone takes a dynamic scope to need write.
 *
 * Scopes are not a boundary between clients: whoever holds the sidecar token may ask for
 * `operator.admin` and gets it. They keep a client that asks for less to what it asked for.
 */

export const KNOWN_SCOPES = [
  'operator.admin',
  'operator.read',
  'operator.write',
  'operator.approvals',
  'operator.pairing',
  'operator.questions',
  'operator.cron',
  'operator.talk',
  'operator.talk.secrets',
  'operator.sessions.read',
  'operator.sessions.write',
  'operator.session-share.read',
  'operator.session-share.steer',
] as const;

const KNOWN = new Set<string>(KNOWN_SCOPES);

/**
 * The scope list exactly as a connect request sent it, kept for each list `grantedScopes` returns: a
 * device block signs this list (duplicates and scopes the sidecar does not know included), not the
 * granted one, so the signature is checked against it (`signedScopesOf`). A WeakMap: it lives as
 * long as the granted list does.
 */
const SIGNED = new WeakMap<readonly string[], readonly string[]>();

/** At most this many scopes, of at most this length, are kept as signed; a longer list is not taken as signed. */
const MAX_SIGNED_SCOPES = 64;
const MAX_SCOPE_LENGTH = 256;

/** The scopes a connect request asked for that the sidecar knows, without duplicates. */
export function grantedScopes(requested: unknown): string[] {
  const granted: string[] = [];
  if (Array.isArray(requested)) {
    const out = new Set<string>();
    for (const scope of requested.slice(0, 32)) {
      if (typeof scope === 'string' && KNOWN.has(scope)) out.add(scope);
    }
    granted.push(...out);
  }
  // OpenClaw signs and checks `scopes` as sent, an absent list as empty (its connect handling)
  if (!Array.isArray(requested)) SIGNED.set(granted, []);
  else if (requested.length <= MAX_SIGNED_SCOPES && requested.every((scope) => typeof scope === 'string' && scope.length <= MAX_SCOPE_LENGTH)) {
    SIGNED.set(granted, [...requested as string[]]);
  }
  return granted;
}

/**
 * The scope list a connect request sent, for a list `grantedScopes` returned; null when the request
 * sent one that cannot have been signed as a list of scopes (too long, or not all strings).
 */
export function signedScopesOf(granted: readonly string[]): readonly string[] | null {
  return SIGNED.get(granted) ?? null;
}

/** Scopes that `operator.write` covers besides itself. */
const COVERED_BY_WRITE = new Set(['operator.read', 'operator.talk', 'operator.cron', 'operator.sessions.read', 'operator.sessions.write']);

/** Whether a connection with `granted` may call a method that needs `required`. */
export function scopeAllows(granted: ReadonlySet<string>, required: string): boolean {
  if (required === 'none') return true;
  if (granted.has('operator.admin')) return true;
  if (required === 'dynamic') return granted.has('operator.write');
  if (!required.startsWith('operator.')) return false;
  if (granted.has(required)) return true;
  if (COVERED_BY_WRITE.has(required) && granted.has('operator.write')) return true;
  return required === 'operator.sessions.read' && (granted.has('operator.read') || granted.has('operator.sessions.write'));
}

function own(params: Readonly<Record<string, unknown>>, key: string): boolean {
  return Object.hasOwn(params, key);
}

/** sessions.patch fields OpenClaw lets `operator.write` change (SESSIONS_PATCH_WRITE_SCOPE_MUTATIONS). */
const PATCH_WRITE_FIELDS = new Set([
  'label', 'autoLabel', 'icon', 'color', 'category', 'boardFace', 'boardPresentation', 'pinned', 'sidebarRoot',
  'archived', 'snoozedUntil', 'unread', 'model', 'agentRuntime', 'thinkingLevel', 'cyberAccessProgram', 'fastMode',
  'permissionMode', 'communication',
  // SESSIONS_PATCH_WRITE_SCOPE_ENVELOPE_FIELDS
  'key', 'agentId', 'expectedSessionId', 'expectedLifecycleRevision', 'expectedPermissionMode', 'expectedMarkedUnreadAt',
  'expectedSidebarRoot', 'expectedCategory', 'expectedArchived', 'expectedSidebarAncestors',
]);

/** sessions.delete fields that keep an archived-only delete at `operator.write` (SESSIONS_DELETE_WRITE_SCOPE_FIELDS). */
const DELETE_WRITE_FIELDS = new Set(['key', 'agentId', 'deleteTranscript', 'expectedSessionId', 'archivedOnly']);

/** `/new` or `/reset` sent through `agent` resets a session, which OpenClaw keeps to admins. */
const SESSION_RESET_COMMAND = /^\/(new|reset)(?:\s+([\s\S]*))?$/i;

/**
 * The scope one call needs: the manifest's scope, or for a dynamic method the one OpenClaw would
 * require for these params. Unknown dynamic methods need write, as in `scopeAllows`.
 */
export function requiredScope(method: string, params: Readonly<Record<string, unknown>>, manifestScope: string): string {
  if (manifestScope !== 'dynamic') return manifestScope;
  switch (method) {
    case 'sessions.create':
      return params.incognito === true || own(params, 'execNode') || own(params, 'toolOverrides') || params.permissionMode === 'full'
        ? 'operator.admin'
        : 'operator.write';
    case 'sessions.patch':
      if (params.permissionMode === 'full' || own(params, 'sandboxMode')) return 'operator.admin';
      return Object.keys(params).every((key) => PATCH_WRITE_FIELDS.has(key)) ? 'operator.write' : 'operator.admin';
    case 'sessions.delete':
      return params.archivedOnly === true && Object.keys(params).every((key) => DELETE_WRITE_FIELDS.has(key))
        ? 'operator.write'
        : 'operator.admin';
    case 'agent':
      return typeof params.message === 'string' && SESSION_RESET_COMMAND.test(params.message) ? 'operator.admin' : 'operator.write';
    default:
      return 'operator.write';
  }
}
