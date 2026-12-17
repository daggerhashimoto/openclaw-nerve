import { isLoopbackHost } from './gatewayUrls';

/** Only retain the answered grants, never the hello's device token or a requested scope list. */
export interface NativeAttention {
  progress: boolean;
  approvals: boolean;
  requester: boolean;
  questions: boolean;
  controlUi?: string;
}

function controlUiLink(raw: unknown, gateway: string, page: string): string | undefined {
  if (typeof raw !== 'string') return;
  try {
    const target = new URL(gateway);
    const link = new URL(raw);
    if (link.protocol !== (target.protocol === 'wss:' ? 'https:' : 'http:') ||
        link.host !== target.host || link.username || link.password || link.search || link.hash) return;
    // The gateway's own loopback is another machine for a browser that is elsewhere.
    if (isLoopbackHost(link.hostname) && !isLoopbackHost(page)) return;
    return link.href;
  } catch { return; }
}

export function readNativeAttention(payload: unknown, gateway: string, viewerToken: boolean, trustedRelay = false,
  page = window.location.hostname): NativeAttention | null {
  const hello = payload as { auth?: { role?: unknown; scopes?: unknown; method?: unknown }; controlUiUrl?: unknown } | null;
  const auth = hello?.auth;
  // Empty browser credentials allow Nerve's relay to inject a shared service credential.
  // Neither the relay's device identity nor its administrator scope identifies the viewer.
  if ((!viewerToken && !trustedRelay) || auth?.role !== 'operator' || auth.method !== 'token' || !Array.isArray(auth.scopes)) return null;
  const grants = new Set(auth.scopes);
  const admin = grants.has('operator.admin');
  return {
    progress: admin || grants.has('operator.read') || grants.has('operator.write'),
    approvals: viewerToken && (admin || grants.has('operator.approvals')),
    questions: admin || grants.has('operator.questions'),
    requester: viewerToken && (admin || grants.has('operator.questions')),
    controlUi: viewerToken ? controlUiLink(hello?.controlUiUrl, gateway, page) : undefined,
  };
}
