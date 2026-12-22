/* eslint-disable react-refresh/only-export-components -- hook intentionally co-located with provider */
import { createContext, useContext, useCallback, useRef, useState, useEffect, useLayoutEffect, useMemo, type ReactNode } from 'react';
import { useTTS, migrateTTSProvider, type TTSProvider } from '@/features/tts/useTTS';
import { normalizeUiSoundVolume, setUiSoundVolume as applyUiSoundVolume } from '@/features/voice/audio-feedback';
import { getWakeWordSupport } from '@/features/voice/wakeWordSupport';
import { type ThemeName, applyTheme, loadStoredTheme } from '@/lib/themes';
import { type FontName, applyFont, fontNames, DEFAULT_FONT } from '@/lib/fonts';
import { PERFORMANCE_MODE_STORAGE_KEY, isPerformanceModePreferenceEnabled } from '@/lib/performanceMode';
import { SYSTEM_RESOURCES_STORAGE_KEY, isSystemResourcesPreferenceEnabled } from '@/lib/systemResourcesPreference';

export type STTProvider = 'local' | 'openai';
export type STTInputMode = 'browser' | 'local' | 'hybrid';

export interface Appearance {
  theme: ThemeName;
  font: FontName;
  fontSize: number;
}

interface SettingsContextValue {
  soundEnabled: boolean;
  toggleSound: () => void;
  /** Volume of every UI sound (voice input chimes, completion ping), 0 silent to 1 full. TTS is separate. */
  uiSoundVolume: number;
  setUiSoundVolume: (volume: number) => void;
  ttsProvider: TTSProvider;
  ttsModel: string;
  setTtsProvider: (provider: TTSProvider) => void;
  setTtsModel: (model: string) => void;
  sttProvider: STTProvider;
  setSttProvider: (provider: STTProvider) => void;
  sttInputMode: STTInputMode;
  setSttInputMode: (mode: STTInputMode) => void;
  sttModel: string;
  setSttModel: (model: string) => void;
  wakeWordEnabled: boolean;
  setWakeWordEnabled: (enabled: boolean) => void;
  handleToggleWakeWord: () => void;
  handleWakeWordState: (enabled: boolean, toggle: () => void) => void;
  liveTranscriptionPreview: boolean;
  toggleLiveTranscriptionPreview: () => void;
  speak: (text: string) => Promise<void>;
  panelRatio: number;
  setPanelRatio: (ratio: number) => void;
  telemetryVisible: boolean;
  toggleTelemetry: () => void;
  showHiddenWorkspaceEntries: boolean;
  toggleShowHiddenWorkspaceEntries: () => void;
  commandPaletteButtonVisible: boolean;
  toggleCommandPaletteButtonVisible: () => void;
  theme: ThemeName;
  setTheme: (theme: ThemeName) => void;
  applyAppearance: (next: Appearance) => boolean;
  font: FontName;
  setFont: (font: FontName) => void;
  fontSize: number;
  setFontSize: (size: number) => void;
  editorFontSize: number;
  setEditorFontSize: (size: number) => void;
  kanbanVisible: boolean;
  toggleKanbanVisible: () => void;
  /** Offer the Models view and the ways into it. */
  modelsVisible: boolean;
  toggleModelsVisible: () => void;
  performanceMode: boolean;
  togglePerformanceMode: () => void;
  /** Show the host's CPU, memory and disk in the status bar (off by default). */
  showSystemResources: boolean;
  toggleShowSystemResources: () => void;
}

const SettingsContext = createContext<SettingsContextValue | null>(null);
const FONT_REFRESH_STORAGE_KEY = 'nerve:font-refresh-20261031';
const KANBAN_VISIBILITY_STORAGE_KEY = 'nerve:workspace:kanban-visible';
const MODELS_VISIBILITY_STORAGE_KEY = 'nerve:models-visible';
const COMMAND_PALETTE_BUTTON_STORAGE_KEY = 'nerve:showChatboxCommandPaletteButton';
const LEGACY_TOPBAR_COMMAND_PALETTE_BUTTON_STORAGE_KEY = 'nerve:showTopBarCommandPaletteButton';
const LEGACY_COMPACT_COMMAND_PALETTE_BUTTON_STORAGE_KEY = 'nerve:showFloatingCommandPaletteButton';
const UI_SOUND_VOLUME_STORAGE_KEY = 'nerve:uiSoundVolume';
const WAKE_WORD_STORAGE_KEY = 'nerve:wakeWordEnabled';
const DEFAULT_PANEL_RATIO = 75;
const MIN_PANEL_RATIO = 30;
const MAX_PANEL_RATIO = 85;

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors (private browsing, blocked storage, quota exceeded)
  }
}

function normalizePanelRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_PANEL_RATIO;
  return Math.max(MIN_PANEL_RATIO, Math.min(MAX_PANEL_RATIO, ratio));
}

const ALLOWED_FONT_SIZES = new Set([10, 11, 12, 13, 14, 15, 16, 17, 18, 20, 22, 24]);
const ALLOWED_EDITOR_FONT_SIZES = new Set([10, 11, 12, 13, 14, 15, 16, 17, 18, 20, 22, 24]);

function normalizeFontSize(size: number): number {
  return Number.isFinite(size) && ALLOWED_FONT_SIZES.has(size) ? size : 15;
}

function normalizeEditorFontSize(size: number): number {
  return Number.isFinite(size) && ALLOWED_EDITOR_FONT_SIZES.has(size) ? size : 13;
}

/**
 * The stored UI sound volume (0 to 1). Nothing stored means full volume, which is how UI sounds
 * played before the setting existed; the sound toggle (oc-sound) is deliberately not consulted,
 * because it never governed the voice input chimes.
 */
function resolveInitialUiSoundVolume(): number {
  const saved = readStorage(UI_SOUND_VOLUME_STORAGE_KEY);
  return saved === null || saved.trim() === '' ? 1 : normalizeUiSoundVolume(Number(saved));
}

function resolveInitialCommandPaletteButtonVisible(): boolean {
  const saved = readStorage(COMMAND_PALETTE_BUTTON_STORAGE_KEY);
  if (saved !== null) return saved !== 'false';

  const legacyCompactSaved = readStorage(LEGACY_COMPACT_COMMAND_PALETTE_BUTTON_STORAGE_KEY);
  if (legacyCompactSaved !== null) return legacyCompactSaved !== 'false';

  const legacyTopbarSaved = readStorage(LEGACY_TOPBAR_COMMAND_PALETTE_BUTTON_STORAGE_KEY);
  if (legacyTopbarSaved !== null) return legacyTopbarSaved !== 'false';

  return true;
}

function resolveInitialFont(): FontName {
  const saved = readStorage('oc-font');
  const hasRefreshedFont = readStorage(FONT_REFRESH_STORAGE_KEY) === 'true';

  if (!hasRefreshedFont) {
    // One-time move to the redesign's face. Previous defaults (and the legacy
    // values they replaced) adopt it; explicit picks of other faces are kept.
    const shouldAdoptDefault =
      saved === null ||
      saved === 'inter' ||
      saved === 'system' ||
      saved === 'instrument-sans';

    writeStorage(FONT_REFRESH_STORAGE_KEY, 'true');

    if (shouldAdoptDefault) {
      writeStorage('oc-font', DEFAULT_FONT);
      return DEFAULT_FONT;
    }
  }

  return saved && fontNames.includes(saved as FontName) ? saved as FontName : DEFAULT_FONT;
}

function resolveInitialTheme(): ThemeName {
  return loadStoredTheme();
}

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [soundEnabled, setSoundEnabled] = useState(() => readStorage('oc-sound') === 'true');
  const [uiSoundVolume, setUiSoundVolumeState] = useState(resolveInitialUiSoundVolume);
  const [ttsProvider, setTtsProvider] = useState<TTSProvider>(() => migrateTTSProvider(readStorage('oc-tts-provider') || 'edge'));
  const [ttsModel, setTtsModelState] = useState(() => readStorage('oc-tts-model') || '');
  const [sttProvider, setSttProviderState] = useState<STTProvider>(() => {
    const saved = readStorage('oc-stt-provider') as STTProvider | null;
    return saved === 'openai' ? 'openai' : 'local';
  });
  const [sttInputMode, setSttInputModeState] = useState<STTInputMode>(() => {
    const saved = readStorage('nerve:sttInputMode') as STTInputMode | null;
    return saved === 'browser' || saved === 'local' || saved === 'hybrid' ? saved : 'hybrid';
  });
  const [sttModel, setSttModelState] = useState(() => readStorage('oc-stt-model') || 'base');
  const [wakeWordEnabled, setWakeWordEnabled] = useState(() => (
    getWakeWordSupport().supported && readStorage(WAKE_WORD_STORAGE_KEY) === 'true'
  ));
  const [liveTranscriptionPreview, setLiveTranscriptionPreview] = useState(() => {
    const saved = readStorage('nerve:liveTranscriptionPreview');
    return saved === 'true';
  });
  const [panelRatio, setPanelRatioState] = useState(() => {
    const saved = readStorage('oc-panel-ratio');
    return saved !== null && saved.trim() !== '' ? normalizePanelRatio(Number(saved)) : DEFAULT_PANEL_RATIO;
  });
  const [telemetryVisible, setTelemetryVisible] = useState(() => {
    const saved = readStorage('oc-telemetry-visible');
    return saved !== 'false';
  });
  const [showHiddenWorkspaceEntries, setShowHiddenWorkspaceEntries] = useState(() => {
    return readStorage('nerve:showHiddenWorkspaceEntries') === 'true';
  });
  const [commandPaletteButtonVisible, setCommandPaletteButtonVisible] = useState(resolveInitialCommandPaletteButtonVisible);
  const [theme, setThemeState] = useState<ThemeName>(resolveInitialTheme);
  const [font, setFontState] = useState<FontName>(resolveInitialFont);
  const [fontSize, setFontSizeState] = useState<number>(() => {
    const saved = readStorage('nerve:font-size');
    const parsed = saved ? parseInt(saved, 10) : NaN;
    return normalizeFontSize(parsed);
  });
  const [editorFontSize, setEditorFontSizeState] = useState<number>(() => {
    const saved = readStorage('nerve:editor-font-size');
    const parsed = saved ? parseInt(saved, 10) : NaN;
    return normalizeEditorFontSize(parsed);
  });
  const [kanbanVisible, setKanbanVisible] = useState(() => {
    const saved = readStorage(KANBAN_VISIBILITY_STORAGE_KEY);
    return saved !== 'false';
  });
  const [modelsVisible, setModelsVisible] = useState(() => readStorage(MODELS_VISIBILITY_STORAGE_KEY) !== 'false');
  const [performanceMode, setPerformanceMode] = useState(isPerformanceModePreferenceEnabled);
  const [showSystemResources, setShowSystemResources] = useState(isSystemResourcesPreferenceEnabled);
  const { speak } = useTTS(soundEnabled, ttsProvider, ttsModel || undefined);
  const wakeWordToggleRef = useRef<(() => void) | null>(null);

  // Apply theme on mount and when it changes
  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  // Apply font on mount and when it changes
  useEffect(() => {
    applyFont(font);
  }, [font]);

  // Apply mute before the app's passive effect can start the sound downloads.
  useLayoutEffect(() => {
    applyUiSoundVolume(uiSoundVolume);
  }, [uiSoundVolume]);

  // Apply font size on mount and when it changes
  useEffect(() => {
    document.documentElement.style.setProperty('--font-size-base', `${fontSize}px`);
  }, [fontSize]);

  // Apply editor font size on mount and when it changes
  useEffect(() => {
    document.documentElement.style.setProperty('--editor-font-size', `${editorFontSize}px`);
  }, [editorFontSize]);

  // Performance mode reaches stylesheets as a root attribute, so still shapes and no blur can follow it
  useEffect(() => {
    const root = document.documentElement;
    if (performanceMode) root.setAttribute('data-performance', 'on');
    else root.removeAttribute('data-performance');
  }, [performanceMode]);

  // Keep performance mode in sync with changes made by other tabs (key is null when storage is cleared)
  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== PERFORMANCE_MODE_STORAGE_KEY) return;
      setPerformanceMode(isPerformanceModePreferenceEnabled());
    };
    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
  }, []);

  // The status bar readout follows the other tabs the same way
  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== SYSTEM_RESOURCES_STORAGE_KEY) return;
      setShowSystemResources(isSystemResourcesPreferenceEnabled());
    };
    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
  }, []);

  const toggleSound = useCallback(() => {
    setSoundEnabled(prev => {
      const next = !prev;
      writeStorage('oc-sound', String(next));
      return next;
    });
  }, []);

  const setUiSoundVolume = useCallback((volume: number) => {
    const normalized = normalizeUiSoundVolume(volume);
    setUiSoundVolumeState(normalized);
    writeStorage(UI_SOUND_VOLUME_STORAGE_KEY, String(normalized));
  }, []);

  const toggleLiveTranscriptionPreview = useCallback(() => {
    setLiveTranscriptionPreview(prev => {
      const next = !prev;
      writeStorage('nerve:liveTranscriptionPreview', String(next));
      return next;
    });
  }, []);

  const changeTtsProvider = useCallback((provider: TTSProvider) => {
    setTtsProvider(provider);
    writeStorage('oc-tts-provider', provider);
    // Reset model when switching providers because models are provider-specific
    setTtsModelState('');
    writeStorage('oc-tts-model', '');
  }, []);

  const changeTtsModel = useCallback((model: string) => {
    setTtsModelState(model);
    writeStorage('oc-tts-model', model);
  }, []);

  // Read STT settings from the server on mount. The server holds one provider
  // and model for every browser (STT_PROVIDER / WHISPER_MODEL in .env, or the
  // last change made in Settings), so the browser adopts them instead of
  // pushing its own stored or default values. Only an explicit change in
  // Settings (changeSttProvider / changeSttModel) sets the server.
  useEffect(() => {
    fetch('/api/transcribe/config')
      .then(resp => resp.ok ? resp.json() : null)
      .then(data => {
        const serverProvider = data?.provider === 'local' || data?.provider === 'openai'
          ? data.provider as STTProvider
          : null;
        const serverModel = typeof data?.model === 'string' ? data.model : '';

        // Model: trust server on startup to avoid stale localStorage mismatches
        // (e.g. UI says tiny.en while server is actually tiny).
        if (serverModel && serverModel !== sttModel) {
          setSttModelState(serverModel);
          writeStorage('oc-stt-model', serverModel);
        }

        // Provider: trust server too, so a fresh browser does not switch an
        // install set to STT_PROVIDER=openai back to local Whisper, and two
        // browsers with different stored choices do not flip it on each load.
        if (serverProvider && serverProvider !== sttProvider) {
          setSttProviderState(serverProvider);
          writeStorage('oc-stt-provider', serverProvider);
        }
      })
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const changeSttProvider = useCallback((provider: STTProvider) => {
    setSttProviderState(provider);
    writeStorage('oc-stt-provider', provider);
    // Notify server to switch provider
    fetch('/api/transcribe/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider }),
    }).catch(() => {});
  }, []);

  const changeSttInputMode = useCallback((mode: STTInputMode) => {
    setSttInputModeState(mode);
    writeStorage('nerve:sttInputMode', mode);
  }, []);

  const changeSttModel = useCallback((model: string) => {
    setSttModelState(model);
    writeStorage('oc-stt-model', model);
    // Notify server to switch model
    fetch('/api/transcribe/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }),
    }).catch(() => {});
  }, []);

  const handleWakeWordState = useCallback((enabled: boolean, toggle: () => void) => {
    setWakeWordEnabled(enabled);
    wakeWordToggleRef.current = toggle;
  }, []);

  const handleToggleWakeWord = useCallback(() => {
    if (wakeWordToggleRef.current) {
      wakeWordToggleRef.current();
      return;
    }
    if (!getWakeWordSupport().supported) return;
    setWakeWordEnabled(prev => {
      const next = !prev;
      writeStorage(WAKE_WORD_STORAGE_KEY, String(next));
      return next;
    });
  }, []);

  const setPanelRatio = useCallback((ratio: number) => {
    if (!Number.isFinite(ratio)) return;
    const normalized = normalizePanelRatio(ratio);
    setPanelRatioState(normalized);
    writeStorage('oc-panel-ratio', String(normalized));
  }, []);

  const toggleTelemetry = useCallback(() => {
    setTelemetryVisible(prev => {
      const next = !prev;
      writeStorage('oc-telemetry-visible', String(next));
      return next;
    });
  }, []);

  const toggleShowHiddenWorkspaceEntries = useCallback(() => {
    setShowHiddenWorkspaceEntries(prev => {
      const next = !prev;
      writeStorage('nerve:showHiddenWorkspaceEntries', String(next));
      return next;
    });
  }, []);

  const toggleCommandPaletteButtonVisible = useCallback(() => {
    setCommandPaletteButtonVisible(prev => {
      const next = !prev;
      writeStorage(COMMAND_PALETTE_BUTTON_STORAGE_KEY, String(next));
      return next;
    });
  }, []);

  const applyAppearance = useCallback((next: Appearance) => {
    const size = normalizeFontSize(next.fontSize);
    const entries = [['oc-font', next.font], ['nerve:font-size', String(size)], ['oc-theme', next.theme]];
    const written: Array<[string, string | null]> = [];
    try {
      for (const [key, value] of entries) {
        const previous = localStorage.getItem(key);
        if (previous === value) continue;
        localStorage.setItem(key, value);
        written.push([key, previous]);
        if (localStorage.getItem(key) !== value) throw new Error('Preference was not saved');
      }
    } catch {
      // Leave the app alone and undo any partial write if a preference hit the quota.
      for (const [key, previous] of written.reverse()) {
        try {
          if (previous === null) localStorage.removeItem(key);
          else localStorage.setItem(key, previous);
        } catch {
          /* Storage may have been revoked altogether. Keep the draft available. */
        }
      }
      return false;
    }
    setFontState(next.font);
    setFontSizeState(size);
    setThemeState(next.theme);
    return true;
  }, []);

  const setTheme = useCallback((newTheme: ThemeName) => {
    setThemeState(newTheme);
    writeStorage('oc-theme', newTheme);
  }, []);

  const setFont = useCallback((newFont: FontName) => {
    setFontState(newFont);
    writeStorage('oc-font', newFont);
  }, []);

  const setFontSize = useCallback((size: number) => {
    const normalized = normalizeFontSize(size);
    setFontSizeState(normalized);
    writeStorage('nerve:font-size', String(normalized));
  }, []);

  const setEditorFontSize = useCallback((size: number) => {
    const normalized = normalizeEditorFontSize(size);
    setEditorFontSizeState(normalized);
    writeStorage('nerve:editor-font-size', String(normalized));
  }, []);

  const toggleKanbanVisible = useCallback(() => {
    setKanbanVisible(prev => {
      const next = !prev;
      writeStorage(KANBAN_VISIBILITY_STORAGE_KEY, String(next));
      return next;
    });
  }, []);

  const toggleModelsVisible = useCallback(() => {
    setModelsVisible(prev => {
      const next = !prev;
      writeStorage(MODELS_VISIBILITY_STORAGE_KEY, String(next));
      return next;
    });
  }, []);

  const togglePerformanceMode = useCallback(() => {
    const next = !performanceMode;
    try {
      localStorage.setItem(PERFORMANCE_MODE_STORAGE_KEY, String(next));
    } catch {
      // GatewayContext reads this key directly, so keep state in sync with storage when the write fails.
      return;
    }
    setPerformanceMode(next);
  }, [performanceMode]);

  const toggleShowSystemResources = useCallback(() => {
    const next = !showSystemResources;
    try {
      localStorage.setItem(SYSTEM_RESOURCES_STORAGE_KEY, String(next));
    } catch {
      // Without storage the choice could not outlive this tab or reach the others, so keep the toggle where it was.
      return;
    }
    setShowSystemResources(next);
  }, [showSystemResources]);

  const value = useMemo<SettingsContextValue>(() => ({
    soundEnabled,
    toggleSound,
    uiSoundVolume,
    setUiSoundVolume,
    ttsProvider,
    ttsModel,
    setTtsProvider: changeTtsProvider,
    setTtsModel: changeTtsModel,
    sttProvider,
    setSttProvider: changeSttProvider,
    sttInputMode,
    setSttInputMode: changeSttInputMode,
    sttModel,
    setSttModel: changeSttModel,
    wakeWordEnabled,
    setWakeWordEnabled,
    handleToggleWakeWord,
    handleWakeWordState,
    liveTranscriptionPreview,
    toggleLiveTranscriptionPreview,
    speak,
    panelRatio,
    setPanelRatio,
    telemetryVisible,
    toggleTelemetry,
    showHiddenWorkspaceEntries,
    toggleShowHiddenWorkspaceEntries,
    commandPaletteButtonVisible,
    toggleCommandPaletteButtonVisible,
    theme,
    setTheme,
    applyAppearance,
    font,
    setFont,
    fontSize,
    setFontSize,
    editorFontSize,
    setEditorFontSize,
    kanbanVisible,
    toggleKanbanVisible,
    modelsVisible,
    toggleModelsVisible,
    performanceMode,
    togglePerformanceMode,
    showSystemResources,
    toggleShowSystemResources,
  }), [
    soundEnabled, toggleSound, uiSoundVolume, setUiSoundVolume,
    ttsProvider, ttsModel, changeTtsProvider, changeTtsModel,
    sttProvider, changeSttProvider, sttInputMode, changeSttInputMode, sttModel, changeSttModel,
    wakeWordEnabled, handleToggleWakeWord, handleWakeWordState,
    liveTranscriptionPreview, toggleLiveTranscriptionPreview,
    speak, panelRatio, setPanelRatio, telemetryVisible, toggleTelemetry,
    showHiddenWorkspaceEntries, toggleShowHiddenWorkspaceEntries,
    commandPaletteButtonVisible, toggleCommandPaletteButtonVisible,
    theme, setTheme, applyAppearance, font, setFont,
    fontSize, setFontSize, editorFontSize, setEditorFontSize, kanbanVisible, toggleKanbanVisible,
    modelsVisible, toggleModelsVisible,
    performanceMode, togglePerformanceMode, showSystemResources, toggleShowSystemResources,
  ]);

  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}

export function useSettings() {
  const ctx = useContext(SettingsContext);
  if (!ctx) throw new Error('useSettings must be used within SettingsProvider');
  return ctx;
}
