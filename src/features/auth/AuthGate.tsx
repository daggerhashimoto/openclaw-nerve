/**
 * AuthGate — guards the app behind authentication when enabled.
 *
 * Shows the boot mark during the check, the login page when
 * unauthenticated, or renders children (the full app) when authenticated.
 */
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useAuth } from './useAuth';
import { fetchConnectDefaults, InitialConnectDefaults } from './connectDefaults';
import { BootMark } from '@/components/BootMark';
import { Button } from '@/components/ui/button';
import { SignPage } from './SignPage';

const LoginPage = lazy(() => import('./LoginPage').then((m) => ({ default: m.LoginPage })));

// Production HTML preloads this module alongside React. Once signed in, evaluate
// it alongside the settings request. Mount the resolved component directly so a
// Suspense retry for the outer shell doesn't hold up the gateway connection.
function ConnectionStartup({ onLogout }: { onLogout: () => void }) {
  const [entry, setEntry] = useState<typeof import('./AuthenticatedApp') | { error: unknown }>();
  const chunk = useRef<Promise<typeof import('./AuthenticatedApp')> | null>(null);
  const initial = useRef<ReturnType<typeof fetchConnectDefaults> | null>(null);
  useEffect(() => {
    // StrictMode replays the effect. Reuse both requests for this mount.
    initial.current ??= fetchConnectDefaults();
    chunk.current ??= import('./AuthenticatedApp');
    let active = true;
    void chunk.current.then(
      module => { if (active) setEntry(module); },
      error => { if (active) setEntry({ error }); },
    );
    return () => { active = false; };
  }, []);
  // Hand off once. A remounted connection manager gets fresh settings.
  const take = useCallback(() => {
    const request = initial.current;
    initial.current = null;
    return request ?? fetchConnectDefaults();
  }, []);
  if (!entry) return <BootMark />;
  if ('error' in entry) throw entry.error;
  const App = entry.default;
  return (
    <InitialConnectDefaults.Provider value={take}>
      <App onLogout={onLogout} />
    </InitialConnectDefaults.Provider>
  );
}

export function AuthGate() {
  const { state, error, login, logout, retry, usesGatewayToken } = useAuth();

  if (state === 'loading') {
    return <BootMark />;
  }

  if (state === 'error' || state === 'signing-out' || state === 'sign-out-pending') {
    const locked = state !== 'error';
    const working = state === 'signing-out';
    return (
      <SignPage
        failed
        title={working ? 'Signing out' : locked ? 'You are not signed out yet' : 'Nerve does not answer'}
        note={locked
          ? 'This screen stays locked until the server confirms it. Keep the connection.'
          : 'Check that its server is running and can be reached, then try again.'}
      >
        <Button variant="main" busy={working} onClick={() => { void retry(); }}>
          <RefreshCw aria-hidden="true" />
          {locked ? 'Sign out again' : 'Try again'}
        </Button>
      </SignPage>
    );
  }

  if (state === 'login') {
    return (
      <Suspense fallback={<BootMark />}>
        <LoginPage onLogin={login} error={error} usesGatewayToken={usesGatewayToken} />
      </Suspense>
    );
  }

  return (
    <Suspense fallback={<BootMark />}>
      <ConnectionStartup onLogout={logout} />
    </Suspense>
  );
}
