/** Only retain the answered grants, never the hello's device token or a requested scope list. */
export interface NativeAttention {
  progress: boolean;
  progressWrite: boolean;
  progressAgentScope: boolean;
  approvals: boolean;
  requester: boolean;
  questions: boolean;
  controlUi?: string;
}

function controlUiLink(raw: unknown, gateway: string): string | undefined {
  if (typeof raw !== 'string') return;
  try {
    const target = new URL(gateway);
    const link = new URL(raw);
    if (link.protocol !== (target.protocol === 'wss:' ? 'https:' : 'http:') ||
        link.host !== target.host || link.username || link.password || link.search || link.hash) return;
    // The gateway's loopback. Even a page on localhost can come through a tunnel from another machine,
    // so nothing here shows that this browser would reach the same gateway.
    if (/^(localhost|127(\.\d+){3}|\[::1\])$/.test(link.hostname)) return;
    return link.href;
  } catch { return; }
}

export function readNativeAttention(payload: unknown, gateway: string, viewerToken: boolean, trustedRelay = false): NativeAttention | null {
  const hello = payload as {
    auth?: { role?: unknown; scopes?: unknown; method?: unknown; sessionCap?: unknown };
    features?: { capabilities?: unknown };
    controlUiUrl?: unknown;
  } | null;
  const auth = hello?.auth;
  // Empty browser credentials allow Nerve's relay to inject a shared service credential.
  // Neither the relay's device identity nor its administrator scope identifies the viewer.
  if ((!viewerToken && !trustedRelay) || auth?.role !== 'operator' || auth.method !== 'token' || !Array.isArray(auth.scopes)) return null;
  const grants = new Set(auth.scopes);
  const admin = grants.has('operator.admin');
  const capabilities = hello?.features?.capabilities;
  return {
    progress: admin || grants.has('operator.read') || grants.has('operator.write'),
    // A connection capped below write (view or suggest) may read progress but not ask for updates,
    // the same rule interventionAccess applies to every other session write.
    progressWrite: (admin || grants.has('operator.write')) && (auth.sessionCap === undefined || auth.sessionCap === 'write'),
    progressAgentScope: Array.isArray(capabilities) && capabilities.includes('progress-card-agent-scope-v1'),
    approvals: viewerToken && (admin || grants.has('operator.approvals')),
    questions: admin || grants.has('operator.questions'),
    requester: viewerToken && (admin || grants.has('operator.questions')),
    controlUi: viewerToken ? controlUiLink(hello?.controlUiUrl, gateway) : undefined,
  };
}
