/**
 * AuthGate — guards the app behind authentication when enabled.
 *
 * Shows a loading spinner during auth check, the login page when
 * unauthenticated, or renders children (the full app) when authenticated.
 */
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useAuth } from './useAuth';
import { fetchConnectDefaults, InitialConnectDefaults } from './connectDefaults';
import { BootMark } from '@/components/BootMark';
import { Button } from '@/components/ui/button';
import { Pane } from '@/components/ui/Pane';
import NerveLogo from '@/components/NerveLogo';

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
      <div className="nerve-login flex min-h-dvh items-center justify-center bg-background pl-[max(1.25rem,env(safe-area-inset-left,0px))] pr-[max(1.25rem,env(safe-area-inset-right,0px))] pt-[max(2.5rem,env(safe-area-inset-top,0px))] pb-[max(2.5rem,env(safe-area-inset-bottom,0px))]">
        <div className="w-full max-w-[26rem]" role="alert">
          <span className="nerve-wordmark">
            <NerveLogo size={32} static />
            <span>nerve</span>
            <Pane state="error" className="nerve-brand-pane" label={locked ? 'Locked' : 'Server unreachable'} />
          </span>
          <p className="mt-3 text-[1rem] leading-relaxed text-foreground">
            {working ? 'Signing out…' : locked ? 'Sign-out pending' : 'Unable to reach the Nerve server.'}
          </p>
          <p className="mt-2 text-[0.867rem] leading-relaxed text-muted-foreground">
            {locked
              ? 'This screen is locked. Stay connected until Nerve confirms sign-out.'
              : 'Check that the Nerve service is running and reachable, then try again.'}
          </p>
          <div className="mt-6">
            <Button variant="main" type="button" className="min-h-[44px]" disabled={working} onClick={() => { void retry(); }}>
              <RefreshCw size={14} aria-hidden="true" />
              {locked ? 'Retry sign-out' : 'Retry'}
            </Button>
          </div>
        </div>
      </div>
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
