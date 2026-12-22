import { readGatewayMethods } from './gatewayPolicy';

/** A `sessions.changed` payload that may change who can do what in a conversation, or end it. */
export function changesAccess(payload: unknown): boolean {
  const change = payload as { accessChanged?: unknown; reason?: unknown } | null | undefined;
  return Boolean(change?.accessChanged) ||
    /access|member|sharing|permission|reset|delete|owner/i.test(typeof change?.reason === 'string' ? change.reason : '');
}

/**
 * Who a connection is for and what it may do, from the gateway's hello. Two connections of one viewer
 * give the same key: what differs between them (connection id, device token, times) is left out.
 */
export function readViewerKey(payload: unknown): string {
  const auth = (payload as { auth?: Record<string, unknown> } | null)?.auth;
  const scopes = Array.isArray(auth?.scopes) ? [...auth.scopes].sort() : [];
  return JSON.stringify([auth?.method, auth?.role, scopes, auth?.sessionCap, auth?.profileActivityViewerId]);
}

/** New queue/process rights are viewer-only. A trusted relay retains existing reply Stop. */
export interface InterventionAccess {
  guarded: boolean;
  custody: boolean;
  read: boolean;
  stop: boolean;
  write: boolean;
  profileId?: string;
}

export function readInterventionAccess(payload: unknown, viewerToken: boolean, trustedRelay = false): InterventionAccess {
  const hello = payload as {
    auth?: { role?: unknown; method?: unknown; scopes?: unknown; sessionCap?: unknown; profileActivityViewerId?: unknown };
    features?: { capabilities?: unknown };
  } | null;
  const auth = hello?.auth;
  const caps = hello?.features?.capabilities;
  const methods = readGatewayMethods(hello);
  const custody = Array.isArray(caps) && caps.includes('chat-input-custody-v1');
  // No dedicated expectedSessionId capability. Never downgrade a modern
  // maintenance call on rejection, even when the operator uses the relay.
  const guarded = custody || ['chat.steerNow', 'chat.pendingInputs.own', 'chat.pendingInputs.dismiss',
    'sessions.processes.list', 'sessions.processes.stop'].some(method => methods?.has(method));
  const viewer = (viewerToken || trustedRelay) && auth?.role === 'operator' && auth.method === 'token';
  const scopes = new Set(viewer && Array.isArray(auth.scopes) ? auth.scopes : []);
  const writer = scopes.has('operator.admin') || scopes.has('operator.write');
  const read = (writer || scopes.has('operator.read')) &&
    (auth?.sessionCap === undefined || ['write', 'view', 'suggest'].includes(String(auth.sessionCap)));
  const write = writer && (auth?.sessionCap === undefined || auth.sessionCap === 'write');
  const profile = auth?.profileActivityViewerId;
  return { guarded, custody, read: viewerToken && read, write: viewerToken && write, stop: write,
    profileId: viewerToken && viewer && typeof profile === 'string' && profile.trim() ? profile : undefined };
}
