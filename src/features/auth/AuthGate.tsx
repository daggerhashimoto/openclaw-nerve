/**
 * AuthGate — guards the app behind authentication when enabled.
 *
 * Shows a loading spinner during auth check, the login page when
 * unauthenticated, or renders children (the full app) when authenticated.
 */
import { lazy, Suspense, useCallback, useEffect, useRef, type ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import { useAuth } from './useAuth';
import { fetchConnectDefaults, InitialConnectDefaults } from './connectDefaults';
import { BootMark } from '@/components/BootMark';
import { Button } from '@/components/ui/button';
import { Pane } from '@/components/ui/Pane';
import NerveLogo from '@/components/NerveLogo';

const loadAuthenticatedApp = () => import('./AuthenticatedApp');
const AuthenticatedApp = lazy(loadAuthenticatedApp);
const LoginPage = lazy(() => import('./LoginPage').then((m) => ({ default: m.LoginPage })));

// Mount only after auth succeeds, outside the lazy app's Suspense boundary.
// Either effect can run first. Hand the request off once, then forget it so
// a remount or a later sign-in always gets fresh settings.
function ConnectionStartup({ children }: { children: ReactNode }) {
  const initial = useRef<ReturnType<typeof fetchConnectDefaults> | 'taken' | null>(null);
  useEffect(() => {
    initial.current ??= fetchConnectDefaults();
  }, []);
  const take = useCallback(() => {
    const request = initial.current;
    initial.current = 'taken';
    return request && request !== 'taken' ? request : fetchConnectDefaults();
  }, []);
  return <InitialConnectDefaults.Provider value={take}>{children}</InitialConnectDefaults.Provider>;
}

export function AuthGate() {
  const { state, error, login, logout, retry, usesGatewayToken } = useAuth();

  // Warm the authenticated app chunk in parallel with /api/auth/status so there is no waterfall.
  useEffect(() => {
    void loadAuthenticatedApp();
  }, []);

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
            <Button type="button" className="min-h-[44px]" disabled={working} onClick={() => { void retry(); }}>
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
    <ConnectionStartup>
      <Suspense fallback={<BootMark />}>
        <AuthenticatedApp onLogout={logout} />
      </Suspense>
    </ConnectionStartup>
  );
}
