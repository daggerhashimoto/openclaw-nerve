/**
 * AuthGate — guards the app behind authentication when enabled.
 *
 * Shows a loading spinner during auth check, the login page when
 * unauthenticated, or renders children (the full app) when authenticated.
 */
import App from '@/App';
import { GatewayProvider } from '@/contexts/GatewayContext';
import { SettingsProvider } from '@/contexts/SettingsContext';
import { SessionProvider } from '@/contexts/SessionContext';
import { ChatProvider } from '@/contexts/ChatContext';
import { QuestionsProvider } from '@/features/questions/QuestionsContext';
import { LoginPage } from './LoginPage';
import { useAuth } from './useAuth';
import { BootMark } from '@/components/BootMark';

export function AuthGate() {
  const { state, error, login, logout } = useAuth();

  if (state === 'loading') {
    return <BootMark />;
  }

  if (state === 'login') {
    return <LoginPage onLogin={login} error={error} />;
  }

  return (
    <GatewayProvider>
      <SettingsProvider>
        <SessionProvider>
          <QuestionsProvider>
            <ChatProvider>
              <App onLogout={logout} />
            </ChatProvider>
          </QuestionsProvider>
        </SessionProvider>
      </SettingsProvider>
    </GatewayProvider>
  );
}
