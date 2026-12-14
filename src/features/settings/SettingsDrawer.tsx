import { useEffect, useLayoutEffect, useCallback, useRef, useState } from 'react';
import { X, LogOut } from 'lucide-react';
import { ConnectionSettings } from './ConnectionSettings';
import { AudioSettings } from './AudioSettings';
import './night-settings.css';
import { AppearanceSettings } from './AppearanceSettings';
import { InstallAppRow } from '@/pwa/InstallAppRow';
import { NotificationsSettings } from '@/push/NotificationsRow';
import { HostTab } from '@/features/system/HostTab';
import { useBackHandler } from '@/hooks/useBackHandler';
import type { TTSProvider } from '@/features/tts/useTTS';
import type { STTInputMode, STTProvider } from '@/contexts/SettingsContext';

interface SettingsDrawerProps {
  night?: boolean;
  open: boolean;
  onClose: () => void;
  /** Open on a given tab (Host from status bar, Connection from palette). Each new id moves the tab once. */
  focus?: { id: number; section: 'host' | 'advanced' } | null;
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

type SettingsCategory = 'advanced' | 'audio' | 'appearance' | 'app' | 'host';
type LegacySettingsCategory = SettingsCategory | 'audio-input' | 'voice-output';

const SETTINGS_CATEGORY_KEY = 'nerve:settings-category';
const MODAL_DIALOG_SELECTOR =
  '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"], [role="dialog"][data-slot="dialog-content"]';
const INCOMING_CALL_SHEET_SELECTOR = '[data-testid="incoming-call-sheet"]';

function normalizeSavedCategory(value: string | null): SettingsCategory | null {
  const raw = value as LegacySettingsCategory | null;
  if (!raw) return null;
  if (raw === 'audio-input' || raw === 'voice-output') return 'audio';
  if (raw === 'advanced' || raw === 'audio' || raw === 'appearance' || raw === 'app' || raw === 'host') return raw;
  return null;
}

const SETTINGS_CATEGORIES = [
  { key: 'advanced', label: 'Connection' },
  { key: 'audio', label: 'Audio' },
  { key: 'appearance', label: 'Appearance' },
  { key: 'app', label: 'App' },
  { key: 'host', label: 'Host' },
] as const satisfies ReadonlyArray<{ key: SettingsCategory; label: string }>;

/**
 * Slide-in drawer containing connection, audio, appearance and app settings, and the Host readout.
 * A floating Panel plate on the right with the edge light along its inner edge; the
 * header is a nameplate row, the categories are the same underline tabs as the
 * workspace column, and the content is a list of rows separated by hairlines.
 */
export function SettingsDrawer({
  open,
  night = false,
  onClose,
  focus = null,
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
  // The App tab always carries the notifications row (it explains why push is
  // unavailable when it is), so it is never empty. App and Host need no gateway: Nerve's own server answers them.
  const categories = SETTINGS_CATEGORIES;
  const [activeCategory, setActiveCategory] = useState<SettingsCategory>(() => {
    try {
      return normalizeSavedCategory(localStorage.getItem(SETTINGS_CATEGORY_KEY)) || 'advanced';
    } catch {
      return 'advanced';
    }
  });
  const activeCategoryAvailable = categories.some((category) => category.key === activeCategory);
  const currentCategory: SettingsCategory = !activeCategoryAvailable
    ? 'advanced'
    : isConnected || activeCategory === 'app' || activeCategory === 'host'
      ? activeCategory
      : 'advanced';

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
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('keydown', handleTabKey);
    // Focus the close button when drawer opens
    closeButtonRef.current?.focus();
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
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
      {/* Backdrop: the room dims, nothing blurs */}
      <div
        className="fixed inset-0 z-40 animate-fade-in bg-background/60"
        onClick={onClose}
      />

      {/* Drawer */}
      <div
        ref={drawerRef}
        data-night-settings={night || undefined}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        className="nerve-drawer pt-safe pr-safe pb-safe fixed right-0 top-0 z-50 flex h-full w-full flex-col overflow-hidden animate-slide-in-right sm:w-[410px] sm:max-w-[94vw]"
      >
        {/* Header: a nameplate row */}
        <div className="flex min-h-[2.933rem] shrink-0 items-center justify-between gap-3 border-b border-border pl-4 pr-2">
          <h2 id="settings-title" className="nerve-nameplate text-foreground">Settings</h2>
          <button
            ref={closeButtonRef}
            onClick={onClose}
            className="shell-icon-button"
            title="Close (Esc)"
            aria-label="Close settings"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        {/* Categories: the same underline tabs as the workspace column */}
        <div
          className="flex shrink-0 items-stretch overflow-x-auto border-b border-border px-2"
          role="tablist"
          aria-label="Settings categories"
        >
          {categories.map((category) => {
            const isActive = currentCategory === category.key;
            const disabled = !isConnected && category.key !== 'advanced' && category.key !== 'app' && category.key !== 'host';
            return (
              <button
                key={category.key}
                type="button"
                role="tab"
                aria-selected={isActive}
                disabled={disabled}
                onClick={() => setActiveCategory(category.key)}
                data-active={isActive}
                className={`-mb-px flex min-h-[44px] shrink-0 items-center whitespace-nowrap border-b-2 px-3 text-[0.867rem] transition-colors duration-[120ms] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:min-h-[var(--row-unit)] ${
                  isActive
                    ? 'border-foreground text-foreground'
                    : 'border-transparent text-muted-foreground hover:text-foreground'
                } ${disabled ? 'cursor-not-allowed opacity-45 hover:text-muted-foreground' : ''}`}
              >
                {category.label}
              </button>
            );
          })}
        </div>

        {/* Content */}
        <div data-settings-section={currentCategory} className="flex-1 overflow-y-auto px-4 py-3">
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

          {currentCategory === 'appearance' && <AppearanceSettings />}

          {currentCategory === 'app' && (
            <>
              <NotificationsSettings />
              <InstallAppRow />
            </>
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

        {/* Footer: one quiet row, sign out at the left, the version at the right */}
        <div className="flex min-h-[var(--row-unit)] shrink-0 items-center justify-between gap-3 border-t border-border py-1 pl-2 pr-4">
          {onLogout ? (
            <button
              onClick={onLogout}
              className="shell-chip"
            >
              <LogOut size={14} aria-hidden="true" />
              Sign out
            </button>
          ) : <span />}
          <span className="text-[0.8rem] text-muted-foreground">
            OpenClaw Nerve <span className="font-mono tabular">v{__APP_VERSION__}</span>
          </span>
        </div>
      </div>
    </>
  );
}
