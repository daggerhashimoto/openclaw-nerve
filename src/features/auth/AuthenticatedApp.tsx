import App from '@/App';
import { GatewayProvider } from '@/contexts/GatewayContext';
import { SettingsProvider } from '@/contexts/SettingsContext';
import { SessionProvider } from '@/contexts/SessionContext';
import { ChatProvider } from '@/contexts/ChatContext';
import { QuestionsProvider } from '@/features/questions/QuestionsContext';

export default function AuthenticatedApp({ onLogout }: { onLogout?: () => void }) {
  return (
    <GatewayProvider>
      <SettingsProvider>
        <SessionProvider>
          <QuestionsProvider>
            <ChatProvider>
              <App onLogout={onLogout} />
            </ChatProvider>
          </QuestionsProvider>
        </SessionProvider>
      </SettingsProvider>
    </GatewayProvider>
  );
}
