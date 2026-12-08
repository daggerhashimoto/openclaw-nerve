/**
 * AuthGate — guards the app behind authentication when enabled.
 *
 * Shows a loading spinner during auth check, the login page when
 * unauthenticated, or renders children (the full app) when authenticated.
 */
import { lazy, Suspense, useEffect } from 'react';
import { useAuth } from './useAuth';
import { BootMark } from '@/components/BootMark';

const loadAuthenticatedApp = () => import('./AuthenticatedApp');
const AuthenticatedApp = lazy(loadAuthenticatedApp);
const LoginPage = lazy(() => import('./LoginPage').then((m) => ({ default: m.LoginPage })));

export function AuthGate() {
  const { state, error, login, logout } = useAuth();

  // Warm the authenticated app chunk in parallel with /api/auth/status so there is no waterfall.
  useEffect(() => {
    void loadAuthenticatedApp();
  }, []);

  if (state === 'loading') {
    return <BootMark />;
  }

  if (state === 'login') {
    return (
      <Suspense fallback={<BootMark />}>
        <LoginPage onLogin={login} error={error} />
      </Suspense>
    );
  }

  return (
    <Suspense fallback={<BootMark />}>
      <AuthenticatedApp onLogout={logout} />
    </Suspense>
  );
}
