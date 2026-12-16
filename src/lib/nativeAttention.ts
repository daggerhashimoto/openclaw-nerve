/** Only retain the answered grants, never the hello's device token or a requested scope list. */
export interface NativeAttention {
  progress: boolean;
  requester: boolean;
  questions: boolean;
}

export function readNativeAttention(payload: unknown, viewerToken: boolean, trustedRelay = false): NativeAttention | null {
  const hello = payload as { auth?: { role?: unknown; scopes?: unknown; method?: unknown } } | null;
  const auth = hello?.auth;
  // Empty browser credentials allow Nerve's relay to inject a shared service credential.
  // Neither the relay's device identity nor its administrator scope identifies the viewer.
  if ((!viewerToken && !trustedRelay) || auth?.role !== 'operator' || auth.method !== 'token' || !Array.isArray(auth.scopes)) return null;
  const grants = new Set(auth.scopes);
  const admin = grants.has('operator.admin');
  return {
    progress: admin || grants.has('operator.read') || grants.has('operator.write'),
    questions: admin || grants.has('operator.questions'),
    requester: viewerToken && (admin || grants.has('operator.questions')),
  };
}
