import { useEffect, useLayoutEffect, useCallback, useRef, useState, type ReactNode } from 'react';
import { X, LogOut, Maximize2, Minimize2 } from 'lucide-react';
import { ConnectionSettings } from './ConnectionSettings';
import { AudioSettings } from './AudioSettings';
import { AppearanceSettings } from './AppearanceSettings';
import { SettingsPart } from './parts';
import { InstallAppRow } from '@/pwa/InstallAppRow';
import { NotificationsSettings } from '@/push/NotificationsRow';
import { HostTab } from '@/features/system/HostTab';
import { Button } from '@/components/ui/button';
import { TabStrip } from '@/components/ui/TabStrip';
import { Toast } from '@/components/ui/Toast';
import { ToolButton } from '@/components/ui/ToolButton';
import { useBackHandler } from '@/hooks/useBackHandler';
import { useToast } from '@/hooks/useToast';
import { MODAL_DIALOG_SELECTOR } from '@/lib/modalDialog';
import type { TTSProvider } from '@/features/tts/useTTS';
import type { STTInputMode, STTProvider } from '@/contexts/SettingsContext';

interface SettingsDrawerProps {
  open: boolean;
  onClose: () => void;
  /** Open on a given tab (Host from status bar, Connection from palette, Models from an agent). Each new id moves the tab once. */
  focus?: { id: number; section: 'host' | 'advanced' | 'models' } | null;
  /** The page of the Models tab. Without it, on a gateway that cannot, the tab is not there. */
  models?: ReactNode;
  /** Changes to models that nobody saved yet. */
  unsavedModels?: number;
  // Connection settings
  gatewayUrl: string;
  gatewayToken: string;
  onUrlChange: (url: string) => void;
  onTokenChange: (token: string) => void;
  onReconnect: () => void;
  connectionState: 'disconnected' | 'connecting' | 'connected' | 'reconnecting';
  // Audio settings
  soundEnabled: boolean;
  onToggleSound: () => void;
  uiSoundVolume: number;
  onUiSoundVolumeChange: (volume: number) => void;
  ttsProvider: TTSProvider;
  ttsModel: string;
  onTtsProviderChange: (provider: TTSProvider) => void;
  onTtsModelChange: (model: string) => void;
  sttProvider: STTProvider;
  sttInputMode: STTInputMode;
  sttModel: string;
  onSttProviderChange: (provider: STTProvider) => void;
  onSttInputModeChange: (mode: STTInputMode) => void;
  onSttModelChange: (model: string) => void;
  wakeWordEnabled: boolean;
  onToggleWakeWord: () => void;
  liveTranscriptionPreview: boolean;
  onToggleLiveTranscriptionPreview: () => void;
  // Agent identity
  agentName?: string;
  // Auth
  onLogout?: () => void;
  // Gateway restart
  onGatewayRestart?: () => void;
  gatewayRestarting?: boolean;
}

type SettingsCategory = 'advanced' | 'models' | 'audio' | 'appearance' | 'app' | 'host';
type LegacySettingsCategory = SettingsCategory | 'audio-input' | 'voice-output';

const SETTINGS_CATEGORY_KEY = 'nerve:settings-category';
const INCOMING_CALL_SHEET_SELECTOR = '[data-testid="incoming-call-sheet"]';

function normalizeSavedCategory(value: string | null): SettingsCategory | null {
  const raw = value as LegacySettingsCategory | null;
  if (!raw) return null;
  if (raw === 'audio-input' || raw === 'voice-output') return 'audio';
  if (raw === 'advanced' || raw === 'models' || raw === 'audio' || raw === 'appearance' || raw === 'app' || raw === 'host') return raw;
  return null;
}

const SETTINGS_CATEGORIES = [
  { id: 'advanced', name: 'Connection' },
  { id: 'models', name: 'Models' },
  { id: 'audio', name: 'Audio' },
  { id: 'appearance', name: 'Appearance' },
  { id: 'app', name: 'App' },
  { id: 'host', name: 'Host' },
] as const satisfies ReadonlyArray<{ id: SettingsCategory; name: string }>;

/** What Nerve's own server answers stays open without a gateway, and so does the way to connect to one. */
const WITHOUT_GATEWAY: ReadonlySet<SettingsCategory> = new Set(['advanced', 'app', 'host']);

const tabId = (id: SettingsCategory) => `settings-tab-${id}`;
const PANEL_ID = 'settings-tabpanel';

/**
 * Settings: a page at the right edge, over the app. A head, the tabs with a diamond under the open
 * one, the open tab's parts, and a foot with Sign out and the version.
 */
export function SettingsDrawer({
  open,
  onClose,
  focus = null,
  models,
  unsavedModels = 0,
  gatewayUrl,
  gatewayToken,
  onUrlChange,
  onTokenChange,
  onReconnect,
  connectionState,
  soundEnabled,
  onToggleSound,
  uiSoundVolume,
  onUiSoundVolumeChange,
  ttsProvider,
  ttsModel,
  onTtsProviderChange,
  onTtsModelChange,
  sttProvider,
  sttInputMode,
  sttModel,
  onSttProviderChange,
  onSttInputModeChange,
  onSttModelChange,
  wakeWordEnabled,
  onToggleWakeWord,
  liveTranscriptionPreview,
  onToggleLiveTranscriptionPreview,
  agentName,
  onLogout,
  onGatewayRestart,
  gatewayRestarting,
}: SettingsDrawerProps) {
  const drawerRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);

  useLayoutEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const handleClose = useCallback(() => {
    onCloseRef.current();
  }, []);

  // Android hardware back closes the drawer instead of leaving the installed app.
  useBackHandler(open, handleClose);
  const isConnected = connectionState === 'connected' || connectionState === 'reconnecting';
  const toast = useToast();
  const [activeCategory, setActiveCategory] = useState<SettingsCategory>(() => {
    try {
      return normalizeSavedCategory(localStorage.getItem(SETTINGS_CATEGORY_KEY)) || 'advanced';
    } catch {
      return 'advanced';
    }
  });
  const isThere = (id: SettingsCategory) => id !== 'models' || Boolean(models);
  const currentCategory: SettingsCategory = isThere(activeCategory) && (isConnected || WITHOUT_GATEWAY.has(activeCategory)) ? activeCategory : 'advanced';
  const tabs = SETTINGS_CATEGORIES.filter((tab) => isThere(tab.id)).map((tab) => ({
    ...tab,
    disabled: !isConnected && !WITHOUT_GATEWAY.has(tab.id),
    waits: tab.id === 'models' && unsavedModels > 0 && currentCategory !== 'models' ? 'not saved' : undefined,
  }));
  /** Models is a table: it can have the whole window. */
  const [wantsWhole, setWantsWhole] = useState(false);
  const whole = wantsWhole && currentCategory === 'models';

  // External focus requests (status bar Host readout, command palette Connection settings) move the
  // tab once per request id, so picking another tab afterwards still works.
  const [seenFocus, setSeenFocus] = useState<typeof focus>(null);
  if (open && focus && focus !== seenFocus) {
    setSeenFocus(focus);
    setActiveCategory(focus.section);
  }

  // Persist the user's preferred category once connected.
  useEffect(() => {
    if (!isConnected) return;

    try {
      localStorage.setItem(SETTINGS_CATEGORY_KEY, activeCategory);
    } catch {
      // ignore storage errors
    }
  }, [activeCategory, isConnected]);

  // Escape closes Settings, unless a picker, menu or dialog inside it already closed on that key.
  // Marked used, so the app's own Escape (which stops a running reply) stands down.
  const handleKeyDown = useCallback((e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    e.preventDefault();
    onCloseRef.current();
  }, []);

  // Focus trap - keep focus within enabled controls inside the drawer
  const handleTabKey = useCallback((e: KeyboardEvent) => {
    if (e.key !== 'Tab' || !drawerRef.current) return;

    const drawer = drawerRef.current;
    const active = document.activeElement as HTMLElement | null;
    // A higher modal (ConfirmDialog or a Radix DialogContent such as VoicePhrasesModal) owns Tab
    // navigation while open; also leave focus alone when the operator is inside IncomingCallSheet.
    const hasOtherModal = Array.from(document.querySelectorAll(MODAL_DIALOG_SELECTOR))
      .some((modal) => modal !== drawer);
    if (hasOtherModal || active?.closest(INCOMING_CALL_SHEET_SELECTOR)) return;

    const focusableElements = Array.from(
      drawer.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])'
      ),
    ).filter((el) => !el.matches(':disabled'));
    if (focusableElements.length === 0) {
      e.preventDefault();
      drawer.focus();
      return;
    }

    const firstElement = focusableElements[0];
    const lastElement = focusableElements[focusableElements.length - 1];

    if (!active || !drawer.contains(active)) {
      e.preventDefault();
      (e.shiftKey ? lastElement : firstElement).focus();
      return;
    }

    if (e.shiftKey && (active === firstElement || active === drawer)) {
      e.preventDefault();
      lastElement.focus();
    } else if (!e.shiftKey && active === lastElement) {
      e.preventDefault();
      firstElement.focus();
    }
  }, []);

  useEffect(() => {
    if (!open) return;

    previousFocusRef.current = document.activeElement as HTMLElement | null;
    // On the window, after everything inside had its turn with the key: Models closes its setter first
    window.addEventListener('keydown', handleKeyDown);
    document.addEventListener('keydown', handleTabKey);
    // Focus the close button when drawer opens
    closeButtonRef.current?.focus();
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('keydown', handleTabKey);
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus();
      }
    };
  }, [open, handleKeyDown, handleTabKey]);

  if (!open) return null;

  return (
    <>
      <div className="motion-fade-in fixed inset-0 z-40 bg-background/80" onClick={onClose} />

      <div
        ref={drawerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        tabIndex={-1}
        className="settings-page pt-safe pr-safe pb-safe"
        data-whole={whole || undefined}
      >
        <div className="settings-head">
          <h2 id="settings-title" className="type-title">Settings</h2>
          <div className="settings-tools">
            {currentCategory === 'models' && (
              <ToolButton
                className="settings-whole"
                icon={whole ? Minimize2 : Maximize2}
                label={whole ? 'Back to the side' : 'Use the whole window'}
                onClick={() => setWantsWhole(!whole)}
              />
            )}
            <ToolButton ref={closeButtonRef} icon={X} label="Close settings" title="Close (Esc)" onClick={onClose} />
          </div>
        </div>
        <div className="settings-tabs">
          <TabStrip label="Settings categories" tabs={tabs} active={currentCategory} onChange={setActiveCategory} idOf={tabId} panelOf={() => PANEL_ID} />
        </div>

        <div className="settings-body">
          <div
            key={currentCategory}
            id={PANEL_ID}
            role="tabpanel"
            aria-labelledby={tabId(currentCategory)}
            data-settings-section={currentCategory}
            className={currentCategory === 'models' ? 'settings-fill' : 'settings-scroll'}
          >
            {currentCategory === 'models' && models}

            {currentCategory === 'audio' && (
              <AudioSettings
                section="all"
                soundEnabled={soundEnabled}
                onToggleSound={onToggleSound}
                uiSoundVolume={uiSoundVolume}
                onUiSoundVolumeChange={onUiSoundVolumeChange}
                ttsProvider={ttsProvider}
                ttsModel={ttsModel}
                onTtsProviderChange={onTtsProviderChange}
                onTtsModelChange={onTtsModelChange}
                sttProvider={sttProvider}
                sttInputMode={sttInputMode}
                sttModel={sttModel}
                onSttProviderChange={onSttProviderChange}
                onSttInputModeChange={onSttInputModeChange}
                onSttModelChange={onSttModelChange}
                wakeWordEnabled={wakeWordEnabled}
                onToggleWakeWord={onToggleWakeWord}
                liveTranscriptionPreview={liveTranscriptionPreview}
                onToggleLiveTranscriptionPreview={onToggleLiveTranscriptionPreview}
                agentName={agentName}
              />
            )}

            {currentCategory === 'appearance' && <AppearanceSettings tell={toast.show} />}

            {currentCategory === 'app' && (
              <SettingsPart name="On this device">
                <NotificationsSettings />
                <InstallAppRow />
              </SettingsPart>
            )}

            {currentCategory === 'host' && <HostTab />}

            {currentCategory === 'advanced' && (
              <ConnectionSettings
                url={gatewayUrl}
                token={gatewayToken}
                onUrlChange={onUrlChange}
                onTokenChange={onTokenChange}
                onReconnect={onReconnect}
                connectionState={connectionState}
                onGatewayRestart={onGatewayRestart}
                gatewayRestarting={gatewayRestarting}
              />
            )}
          </div>
          <Toast control={toast} />
        </div>

        <div className="settings-foot">
          {onLogout ? (
            <Button size="row" variant="quiet" onClick={onLogout}>
              <LogOut aria-hidden="true" />
              Sign out
            </Button>
          ) : <span />}
          <span className="type-small">Nerve <span className="type-mono">v{__APP_VERSION__}</span></span>
        </div>
      </div>
    </>
  );
}
