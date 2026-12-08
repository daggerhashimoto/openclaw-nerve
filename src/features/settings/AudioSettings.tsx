import { useState, useRef, useEffect, useCallback, useMemo, useId } from 'react';
import { Volume2, VolumeX, Mic, MicOff, Download, AlertTriangle, KeyRound, Globe } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { InlineSelect } from '@/components/ui/InlineSelect';
import type { TTSProvider } from '@/features/tts/useTTS';
import type { STTInputMode, STTProvider } from '@/contexts/SettingsContext';
import { useTTSConfig } from '@/features/tts/useTTSConfig';
import { VoicePhrasesModal } from './VoicePhrasesModal';
import { buildPrimaryWakePhrase } from '@/lib/constants';
import { shouldDeferEdgeVoiceAutoSwitch } from './audioSettingsUtils';
import { getWakeWordSupport } from '@/features/voice/wakeWordSupport';

// ─── Language types ──────────────────────────────────────────────────────────

interface LanguageInfo {
  code: string;
  name: string;
  nativeName: string;
}

interface LanguageState {
  language: string;
  supported: LanguageInfo[];
  providers: { edge: boolean; qwen3: boolean; openai: boolean };
}

interface LanguageSupportEntry {
  code: string;
  name: string;
  nativeName: string;
  edgeTtsVoices: { female: string; male: string };
  stt: { local: boolean; openai: boolean };
  tts: { edge: boolean; qwen3: boolean; openai: boolean };
}

interface EdgeVoiceOption {
  value: string;
  label: string;
}

const EDGE_ENGLISH_VOICE_OPTIONS: EdgeVoiceOption[] = [
  { value: 'en-US-AriaNeural', label: 'Aria (US)' },
  { value: 'en-US-JennyNeural', label: 'Jenny (US)' },
  { value: 'en-US-GuyNeural', label: 'Guy (US)' },
  { value: 'en-GB-SoniaNeural', label: 'Sonia (GB)' },
  { value: 'en-GB-RyanNeural', label: 'Ryan (GB)' },
  { value: 'en-AU-NatashaNeural', label: 'Natasha (AU)' },
  { value: 'en-IE-EmilyNeural', label: 'Emily (IE)' },
];

const INLINE_SELECT_TRIGGER_CLASS =
  'min-h-11 w-full justify-between rounded-[3px] border-transparent bg-raised px-2 py-1 text-left text-[0.867rem] font-sans text-foreground sm:min-h-[var(--row-unit)] sm:py-0 sm:text-[0.867rem] sm:w-auto';
const INLINE_SELECT_MENU_CLASS =
  'rounded-[3px] border-border bg-popover py-1 nerve-menu-shadow';

function getEdgeVoiceOptions(
  lang: string,
  support: LanguageSupportEntry[] | null,
  languageName?: string,
): EdgeVoiceOption[] {
  if (lang === 'en') return EDGE_ENGLISH_VOICE_OPTIONS;

  const supportEntry = support?.find((s) => s.code === lang);
  if (supportEntry?.edgeTtsVoices) {
    const { female, male } = supportEntry.edgeTtsVoices;
    const fName = female.replace(/Neural$/, '').split('-').pop() || 'Female';
    const mName = male.replace(/Neural$/, '').split('-').pop() || 'Male';
    return [
      { value: female, label: `${fName} (${languageName || lang})` },
      { value: male, label: `${mName} (${languageName || lang})` },
    ];
  }

  // Safety fallback while support data is loading.
  return EDGE_ENGLISH_VOICE_OPTIONS;
}

/** Hook to manage language preference via the /api/language endpoints. */
function useLanguage() {
  const [state, setState] = useState<LanguageState | null>(null);
  const [support, setSupport] = useState<LanguageSupportEntry[] | null>(null);

  // Fetch current language on mount
  useEffect(() => {
    const langController = new AbortController();
    const supportController = new AbortController();

    fetch('/api/language', { signal: langController.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((langData) => {
        if (!langController.signal.aborted && langData) {
          setState(langData);
        }
      })
      .catch((err) => {
        if ((err as DOMException)?.name !== 'AbortError') {
          console.warn('[settings] failed to fetch /api/language');
        }
      });

    fetch('/api/language/support', { signal: supportController.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((supportData) => {
        if (!supportController.signal.aborted && supportData) {
          setSupport(Array.isArray(supportData.languages) ? supportData.languages : null);
        }
      })
      .catch((err) => {
        if ((err as DOMException)?.name !== 'AbortError') {
          console.warn('[settings] failed to fetch /api/language/support');
        }
      });

    return () => {
      langController.abort();
      supportController.abort();
    };
  }, []);

  const setLanguage = useCallback(async (language: string): Promise<boolean> => {
    try {
      const res = await fetch('/api/language', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language }),
      });
      if (!res.ok) return false;

      const data = await res.json();
      setState((prev) => prev ? { ...prev, language: data.language, providers: data.providers } : prev);
      return true;
    } catch {
      return false;
    }
  }, []);

  return { state, support, setLanguage };
}

/** Single-line input that expands into a textarea on focus, collapses on blur. */
function ExpandableInput({
  value,
  onChange,
  placeholder,
  label,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  label: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const collapse = useCallback(() => {
    // Small delay so click inside textarea doesn't trigger collapse
    setTimeout(() => {
      if (containerRef.current && !containerRef.current.contains(document.activeElement)) {
        setExpanded(false);
      }
    }, 100);
  }, []);

  useEffect(() => {
    if (expanded && textareaRef.current) {
      textareaRef.current.focus();
      // Move cursor to end
      const len = textareaRef.current.value.length;
      textareaRef.current.setSelectionRange(len, len);
    }
  }, [expanded]);

  return (
    <div ref={containerRef} className="settings-row flex-col items-stretch gap-2">
      <span className="cockpit-field-label">{label}</span>
      {expanded ? (
        <textarea
          ref={textareaRef}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={collapse}
          rows={4}
          className="min-h-[96px] w-full resize-none border-none bg-transparent p-0 text-sm text-foreground/82 outline-none transition-all"
          placeholder={placeholder}
        />
      ) : (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className="w-full cursor-text truncate text-left text-sm text-foreground/72 opacity-80 transition-opacity hover:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          title={value || placeholder}
          aria-label={label}
        >
          {value || <span className="text-muted-foreground">{placeholder}</span>}
        </button>
      )}
    </div>
  );
}

type AudioSettingsSection = 'all' | 'input' | 'output';

interface AudioSettingsProps {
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
  agentName?: string;
  section?: AudioSettingsSection;
}

/** STT model selector with download progress and GPU warning. */
function SttModelSelector({ model, onModelChange }: { model: string; onModelChange: (m: string) => void }) {
  const [download, setDownload] = useState<{ model: string; downloading: boolean; percent: number; error?: string } | null>(null);
  const [hasGpu, setHasGpu] = useState<boolean | null>(null);

  // Fetch GPU info once on mount
  useEffect(() => {
    fetch('/api/transcribe/config')
      .then((r) => r.json())
      .then((data) => { if (typeof data.hasGpu === 'boolean') setHasGpu(data.hasGpu); })
      .catch(() => {});
  }, []);

  // Poll for download progress when a download is active
  useEffect(() => {
    if (!download?.downloading) return;
    const interval = setInterval(async () => {
      try {
        const res = await fetch('/api/transcribe/config');
        if (!res.ok) return;
        const data = await res.json();
        if (data.download) {
          setDownload(data.download);
          if (!data.download.downloading) {
            // Download finished — stop polling after a beat
            setTimeout(() => setDownload(null), 2000);
          }
        } else {
          setDownload(null);
        }
      } catch { /* ignore */ }
    }, 500);
    return () => clearInterval(interval);
  }, [download?.downloading]);

  const handleModelChange = useCallback(async (newModel: string) => {
    onModelChange(newModel);
    // Check if server started a download
    try {
      await new Promise((r) => setTimeout(r, 300)); // brief wait for PUT to process
      const res = await fetch('/api/transcribe/config');
      if (res.ok) {
        const data = await res.json();
        if (data.download?.downloading) {
          setDownload(data.download);
        }
      }
    } catch { /* ignore */ }
  }, [onModelChange]);

  return (
    <div className="space-y-3">
      <div className="settings-row items-start justify-between">
        <div className="min-w-0 flex-1">
          <span className="text-[0.867rem] font-medium text-foreground">STT model</span>
          <p className="mt-1 text-[0.8rem] text-muted-foreground">Choose the local Whisper model for browser-backed transcription.</p>
        </div>
        <InlineSelect
          value={model}
          onChange={handleModelChange}
          options={[
            { value: 'tiny',     label: 'tiny (75MB, multilingual)' },
            { value: 'base',     label: 'base (142MB, multilingual)' },
            { value: 'small',    label: 'small (466MB, multilingual)' },
            { value: 'tiny.en',  label: 'tiny.en (75MB, English only)' },
            { value: 'base.en',  label: 'base.en (142MB, English only)' },
            { value: 'small.en', label: 'small.en (466MB, English only)' },
          ]}
          ariaLabel="STT Model"
          triggerClassName={`${INLINE_SELECT_TRIGGER_CLASS} min-w-[188px]`}
          menuClassName={`${INLINE_SELECT_MENU_CLASS} min-w-[250px]`}
          dropUp
        />
      </div>

      {/* Download progress */}
      {download?.downloading && (
        <div className="cockpit-note" data-tone="primary">
          <div className="flex items-center gap-2">
            <Download size={12} className="text-operator-text" />
            <span className="text-[0.8rem] text-operator-text">
              Downloading {download.model}... {download.percent}%
            </span>
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-border/40">
            <div
              className="h-full rounded-full bg-primary transition-all duration-300"
              style={{ width: `${download.percent}%` }}
            />
          </div>
        </div>
      )}

      {download && !download.downloading && download.error && (
        <div className="cockpit-note" data-tone="danger">
          <span className="font-mono text-[0.733rem] text-destructive">Download failed: {download.error}</span>
        </div>
      )}

      {download && !download.downloading && !download.error && (
        <div className="cockpit-note">
          <span className="text-[0.8rem]">Model ready</span>
        </div>
      )}

      {/* No-GPU warning for heavier models */}
      {hasGpu === false && model !== 'tiny' && model !== 'tiny.en' && (
        <div className="cockpit-note" data-tone="primary">
          <div className="flex items-start gap-2">
          <AlertTriangle size={12} className="text-operator-text shrink-0 mt-0.5" />
          <span className="text-[0.8rem]">
            No GPU detected — {model.includes('small') ? `${model} will be very slow on CPU` : `${model} may be slow on CPU`}. Use tiny for faster multilingual transcription.
          </span>
          </div>
        </div>
      )}
    </div>
  );
}

/** Inline API key input shown when a provider needs a key that isn't configured. */
function ApiKeyInput({
  keyName,
  provider,
  fieldName,
  onSaved,
}: {
  keyName: string;
  provider: string;
  fieldName: 'openaiKey' | 'replicateToken' | 'mimoApiKey';
  onSaved: () => void;
}) {
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const handleSave = useCallback(async () => {
    if (!value.trim()) return;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await fetch('/api/keys', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [fieldName]: value.trim() }),
      });
      if (res.ok) {
        setSaved(true);
        onSaved();
        setTimeout(() => setSaved(false), 2000);
      } else {
        const data = await res.json().catch(() => null) as { error?: string } | null;
        setSaveError(data?.error || `Failed to save ${keyName} (${res.status}).`);
      }
    } catch {
      setSaveError(`Failed to save ${keyName}. Check your connection and try again.`);
    }
    setSaving(false);
  }, [value, fieldName, keyName, onSaved]);

  if (saved) {
    return (
      <div className="cockpit-note">
        <span className="text-[0.8rem]">{keyName} saved</span>
      </div>
    );
  }

  return (
    <div className="cockpit-note" data-tone="primary">
      <div className="flex items-center gap-2">
        <KeyRound size={12} className="text-operator-text shrink-0" />
        <span className="text-[0.8rem] text-operator-text">{keyName} required for {provider}</span>
      </div>
      <div className="mt-3 flex gap-2">
        <input
          type="password"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            if (saveError) setSaveError(null);
          }}
          placeholder={`Paste your ${keyName}...`}
          className="cockpit-input cockpit-input-mono h-11 flex-1"
          onKeyDown={(e) => { if (e.key === 'Enter') void handleSave(); }}
        />
        <button
          type="button"
          onClick={() => { void handleSave(); }}
          disabled={saving || !value.trim()}
          className="cockpit-toolbar-button px-4 text-[0.733rem] disabled:cursor-not-allowed disabled:opacity-40"
        >
          {saving ? 'Saving...' : 'Save'}
        </button>
      </div>
      {saveError && (
        <p role="alert" className="mt-2 text-[0.8rem] text-destructive">
          {saveError}
        </p>
      )}
    </div>
  );
}

/** Available models per provider. */
const PROVIDER_MODELS: Record<TTSProvider, { value: string; label: string }[]> = {
  openai: [
    { value: '', label: 'Server default' },
    { value: 'gpt-realtime-2.1-mini', label: 'GPT-Realtime-2.1 mini — recommended' },
    { value: 'gpt-4o-mini-tts', label: 'GPT-4o mini TTS — legacy' },
    { value: 'tts-1', label: 'TTS-1 — legacy' },
    { value: 'tts-1-hd', label: 'TTS-1 HD — legacy' },
  ],
  replicate: [
    { value: '', label: 'qwen-tts (default)' },
  ],
  xiaomi: [
    { value: 'mimo-v2-tts', label: 'mimo-v2-tts' },
  ],
  edge: [],
};

/** Settings section for notification sounds, TTS provider/model, and wake-word toggle. */
export function AudioSettings({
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
  agentName = 'Agent',
  section = 'all',
}: AudioSettingsProps) {
  const showInput = section === 'all' || section === 'input';
  const showOutput = section === 'all' || section === 'output';
  const wakeWordSupport = useMemo(() => getWakeWordSupport(), []);
  const wakeWordSupported = wakeWordSupport.supported;
  const effectiveWakeWordEnabled = wakeWordSupported ? wakeWordEnabled : false;
  const headingLabel = section === 'input' ? 'Input capture' : section === 'output' ? 'Voice output' : 'Language and voice';
  const headingCopy = section === 'input'
    ? 'Tune language detection, wake phrases, and transcription before speech reaches the agent.'
    : section === 'output'
      ? 'Shape the speaking voice, model, and playback behavior for replies and announcements.'
      : '';
  const { config, saved, updateField } = useTTSConfig();
  const uiSoundVolumeId = useId();
  const uiSoundVolumeHintId = `${uiSoundVolumeId}-hint`;
  const uiSoundPercent = Math.round(uiSoundVolume * 100);
  const models = ttsProvider === 'openai'
    ? PROVIDER_MODELS.openai.map((option) => option.value ? option : {
        ...option,
        label: `Server default (${config?.openai.model || 'gpt-realtime-2.1-mini'})`,
      })
    : PROVIDER_MODELS[ttsProvider] || [];
  const effectiveOpenAIModel = ttsModel || config?.openai.model || 'gpt-realtime-2.1-mini';
  const isRealtimeOpenAIModel = ttsProvider === 'openai' && effectiveOpenAIModel === 'gpt-realtime-2.1-mini';
  const { state: langState, support, setLanguage } = useLanguage();

  // Fetch API key status once on mount
  const [apiKeys, setApiKeys] = useState<{ openai: boolean; replicate: boolean; xiaomi: boolean }>({ openai: true, replicate: true, xiaomi: true });
  useEffect(() => {
    fetch('/api/keys')
      .then((r) => r.json())
      .then((data) => {
        setApiKeys({
          openai: !!data.openaiKeySet,
          replicate: !!data.replicateKeySet,
          xiaomi: !!data.xiaomiKeySet,
        });
      })
      .catch(() => {});
  }, []);

  // Voice phrases modal — opens when switching to non-English without configured phrases
  const [phrasesModal, setPhrasesModal] = useState<{
    open: boolean;
    code: string;
    name: string;
    nativeName: string;
  }>({ open: false, code: '', name: '', nativeName: '' });

  // Track which languages have custom phrases
  const [phrasesStatus, setPhrasesStatus] = useState<Record<string, { configured: boolean }>>({});
  const [activeWakePhrase, setActiveWakePhrase] = useState('');
  useEffect(() => {
    fetch('/api/voice-phrases/status')
      .then((r) => {
        if (!r.ok) throw new Error('Failed to fetch phrase status');
        return r.json();
      })
      .then(setPhrasesStatus)
      .catch(() => {});
  }, [phrasesModal.open]); // Refetch after modal closes (might have saved)

  useEffect(() => {
    const lang = langState?.language;
    if (!lang) return;

    let cancelled = false;
    fetch(`/api/voice-phrases?lang=${lang}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled) return;
        const customWake = Array.isArray(data?.wakePhrases)
          ? data.wakePhrases.map((phrase: string) => phrase.trim()).find(Boolean) || ''
          : '';
        setActiveWakePhrase(customWake);
      })
      .catch(() => {
        if (!cancelled) setActiveWakePhrase('');
      });

    return () => {
      cancelled = true;
    };
  }, [langState?.language, phrasesModal.open]);

  // Keep language switches lightweight; phrase editing is explicit via the CTA button.
  const handleLanguageChange = useCallback((code: string) => {
    void setLanguage(code).then((saved) => {
      if (!saved) return;
      // Notify InputBar after language update succeeds
      window.dispatchEvent(new CustomEvent('nerve:language-changed'));
    });
  }, [setLanguage]);

  const currentLangInfo = useMemo(() => {
    if (!langState) return null;
    return langState.supported.find((l) => l.code === langState.language) || null;
  }, [langState]);

  const isNonEnglishLocalStt = Boolean(langState && langState.language !== 'en' && sttProvider === 'local');
  // Same rule the server uses for /api/language/support, read from the model picked below.
  const isMultilingual = !sttModel.endsWith('.en');
  const showEnglishOnlyWarning = isNonEnglishLocalStt && !isMultilingual;
  const showTinyAccuracyWarning = isNonEnglishLocalStt && isMultilingual && sttModel === 'tiny';

  // Realtime and legacy Speech API models have different supported voices.
  const LEGACY_ONLY_VOICES = new Set(['ballad', 'cedar', 'marin', 'verse']);
  const REALTIME_VOICES = new Set(['alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse', 'marin', 'cedar']);
  const isLegacyModel = effectiveOpenAIModel === 'tts-1' || effectiveOpenAIModel === 'tts-1-hd';
  const OPENAI_VOICES = [
    { value: 'alloy', label: 'Alloy — Neutral, balanced' },
    { value: 'ash', label: 'Ash — Warm, conversational' },
    { value: 'ballad', label: 'Ballad — Expressive, storytelling' },
    { value: 'cedar', label: 'Cedar — Calm, steady' },
    { value: 'coral', label: 'Coral — Clear, friendly' },
    { value: 'echo', label: 'Echo — Smooth, calm' },
    { value: 'fable', label: 'Fable — British-accented, narrative' },
    { value: 'marin', label: 'Marin — Warm, approachable' },
    { value: 'nova', label: 'Nova — Energetic, young' },
    { value: 'onyx', label: 'Onyx — Deep, authoritative' },
    { value: 'sage', label: 'Sage — Wise, measured' },
    { value: 'shimmer', label: 'Shimmer — Soft, gentle' },
    { value: 'verse', label: 'Verse — Versatile, dynamic' },
  ].filter(v => isRealtimeOpenAIModel ? REALTIME_VOICES.has(v.value) : !isLegacyModel || !LEGACY_ONLY_VOICES.has(v.value));

  // Build Edge voice options from selected language.
  const edgeVoicesForLang = useMemo(
    () => getEdgeVoiceOptions(langState?.language || 'en', support, currentLangInfo?.name),
    [currentLangInfo?.name, langState?.language, support],
  );

  // Keep Edge voice consistent with language choice.
  // If the currently saved voice is invalid for the selected language,
  // auto-switch to that language's default Edge voice and save immediately.
  useEffect(() => {
    if (!langState?.language || !config) return;

    // For non-English languages, wait until support matrix is loaded.
    // Otherwise we may temporarily see English fallback options and persist
    // an incorrect English voice before language voices arrive.
    if (shouldDeferEdgeVoiceAutoSwitch(langState.language, support)) {
      return;
    }

    const options = getEdgeVoiceOptions(langState.language, support, currentLangInfo?.name);
    const fallbackVoice = options[0]?.value;
    if (!fallbackVoice) return;

    const currentVoice = config.edge.voice;
    const isEnglishOverride = langState.language === 'en' && /^en-/i.test(currentVoice);
    const isValid = isEnglishOverride || options.some((opt) => opt.value === currentVoice);
    if (!isValid && currentVoice !== fallbackVoice) {
      updateField('edge', 'voice', fallbackVoice);
    }
  }, [config, currentLangInfo?.name, langState?.language, support, updateField]);

  const wakePhraseDisplay = useMemo(() => {
    const phrase = buildPrimaryWakePhrase(agentName, langState?.language || 'en', activeWakePhrase ? [activeWakePhrase] : undefined);
    if (!phrase) return `Hey ${agentName}`;
    return phrase.charAt(0).toUpperCase() + phrase.slice(1);
  }, [activeWakePhrase, agentName, langState?.language]);

  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <h3 className="settings-heading">{headingLabel}</h3>
        {headingCopy && <p className="cockpit-copy max-w-[36ch]">{headingCopy}</p>}
      </div>

      {/* Language Preference */}
      {showInput && langState && (
        <div className="space-y-3">
          <div className="settings-row flex-col items-stretch gap-3">
            <div className="flex min-w-0 items-start gap-3">
              <Globe size={14} className="text-muted-foreground" aria-hidden="true" />
              <div className="flex min-w-0 flex-col">
                <span className="text-[0.867rem] font-medium text-foreground">Language</span>
                <span className="text-[0.8rem] text-muted-foreground">Match wake phrases, STT support, and voice options to the language you actually use.</span>
              </div>
            </div>
            <InlineSelect
              value={langState.language}
              onChange={handleLanguageChange}
              options={langState.supported.map((l) => ({
                value: l.code,
                label: `${l.name} — ${l.nativeName}`,
              }))}
              ariaLabel="Voice Language"
              triggerClassName={`${INLINE_SELECT_TRIGGER_CLASS} w-full justify-between`}
              menuClassName={`${INLINE_SELECT_MENU_CLASS} min-w-[220px] max-w-[calc(100vw-2rem)]`}
            />
          </div>

          {/* Compatibility warnings */}
          {showEnglishOnlyWarning && (
            <div className="cockpit-note" data-tone="primary">
              <div className="flex items-start gap-2">
              <AlertTriangle size={12} className="text-operator-text shrink-0 mt-0.5" />
              <span className="text-[0.8rem]">
                Current model is English-only. Switch to a multilingual model below for {currentLangInfo?.name || langState.language} transcription.
              </span>
              </div>
            </div>
          )}

          {showTinyAccuracyWarning && (
            <div className="cockpit-note" data-tone="primary">
              <div className="flex items-start gap-2">
              <AlertTriangle size={12} className="text-operator-text shrink-0 mt-0.5" />
              <div className="flex flex-1 items-start justify-between gap-2">
                <span className="text-[0.8rem]">
                  Tiny is fast, but conversational {currentLangInfo?.name || langState.language} can be less accurate. Use base for better results.
                </span>
                <button
                  onClick={() => onSttModelChange('base')}
                  className="cockpit-toolbar-button shrink-0 px-3"
                >
                  Use base
                </button>
              </div>
              </div>
            </div>
          )}

          {/* Configure Voice Phrases button — available for all languages (including English) */}
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => {
                setPhrasesModal({
                  open: true,
                  code: langState.language,
                  name: currentLangInfo?.name || langState.language,
                  nativeName: currentLangInfo?.nativeName || langState.language,
                });
              }}
              className="settings-row group w-full items-start justify-between rounded-[3px] text-left transition-colors duration-[120ms] hover:bg-raised"
            >
              <div className="flex items-start gap-3">
                <Mic size={14} className="text-muted-foreground" aria-hidden="true" />
                <div className="flex flex-col">
                  <span className="text-[0.867rem] font-medium text-foreground">Voice phrases</span>
                  <span className="text-[0.8rem] text-muted-foreground">Customize wake, send, and cancel phrases for {currentLangInfo?.name || langState.language}.</span>
                </div>
              </div>
              <span className="cockpit-badge" data-tone={phrasesStatus[langState.language]?.configured ? 'primary' : undefined}>
                {phrasesStatus[langState.language]?.configured ? 'Edit' : 'Configure'}
              </span>
            </button>
            {!phrasesStatus[langState.language]?.configured && (
              <span className="cockpit-field-hint px-1">
                Optional: customize wake/send/cancel phrases for {currentLangInfo?.name || langState.language}.
              </span>
            )}
          </div>

        </div>
      )}

      {/* Sounds and spoken replies: one switch (oc-sound), off by default */}
      {showOutput && (
        <div className="settings-row items-start justify-between">
          <div className="flex items-center gap-3">
            {soundEnabled ? (
              <Volume2 size={14} className="text-muted-foreground" aria-hidden="true" />
            ) : (
              <VolumeX size={14} className="text-muted-foreground" aria-hidden="true" />
            )}
            <div className="flex flex-col">
              <span className="text-[0.867rem] font-medium text-foreground" id="sound-label">Sounds and spoken replies</span>
              <span className="text-[0.8rem] text-muted-foreground">Chimes play and replies are read aloud only while this is on.</span>
            </div>
          </div>
          <Switch
            checked={soundEnabled}
            onCheckedChange={onToggleSound}
            aria-label="Toggle sounds and spoken replies"
          />
        </div>
      )}

      {/* UI sound volume: scales every UI sound, never TTS */}
      {showOutput && (
        <div className="settings-row items-start justify-between">
          <div className="flex min-w-0 items-center gap-3">
            {uiSoundPercent > 0 ? (
              <Volume2 size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            ) : (
              <VolumeX size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            )}
            <div className="flex min-w-0 flex-col">
              <label htmlFor={uiSoundVolumeId} className="text-[0.867rem] font-medium text-foreground">UI sound volume</label>
              <span id={uiSoundVolumeHintId} className="text-[0.8rem] text-muted-foreground">Wake, send, and cancel chimes and the completion ping. TTS is unaffected.</span>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <input
              id={uiSoundVolumeId}
              type="range"
              min={0}
              max={100}
              step={5}
              value={uiSoundPercent}
              aria-valuetext={`${uiSoundPercent}%`}
              aria-describedby={uiSoundVolumeHintId}
              data-off={uiSoundPercent === 0 || undefined}
              onChange={(event) => onUiSoundVolumeChange(Number(event.target.value) / 100)}
              className="settings-range"
            />
            <span aria-hidden="true" className="w-[4ch] text-right font-mono tabular text-[0.8rem] text-muted-foreground">
              {uiSoundPercent}%
            </span>
          </div>
        </div>
      )}

      {/* TTS Provider */}
      {showOutput && (
        <div className="space-y-2">
          <span className="cockpit-field-label">TTS provider</span>
          <div className="seg-track grid w-full grid-cols-2 sm:flex sm:flex-wrap">
            <button
              type="button"
              onClick={() => onTtsProviderChange('openai')}
              data-active={ttsProvider === 'openai'}
              className="shell-chip min-h-[44px] min-w-fit flex-1 justify-center whitespace-nowrap px-2 sm:min-h-[var(--row-unit)]"
            >
              OpenAI
            </button>
            <button
              type="button"
              onClick={() => onTtsProviderChange('replicate')}
              data-active={ttsProvider === 'replicate'}
              className="shell-chip min-h-[44px] min-w-fit flex-1 justify-center whitespace-nowrap px-2 sm:min-h-[var(--row-unit)]"
            >
              Replicate
            </button>
            <button
              type="button"
              onClick={() => onTtsProviderChange('edge')}
              data-active={ttsProvider === 'edge'}
              className="shell-chip min-h-[44px] min-w-fit flex-1 justify-center whitespace-nowrap px-2 sm:min-h-[var(--row-unit)]"
            >
              Edge (Free)
            </button>
            <button
              type="button"
              onClick={() => onTtsProviderChange('xiaomi')}
              data-active={ttsProvider === 'xiaomi'}
              className="shell-chip min-h-[44px] min-w-fit flex-1 justify-center whitespace-nowrap px-2 sm:min-h-[var(--row-unit)]"
            >
              Xiaomi Mimo
            </button>
          </div>
          <p className="cockpit-field-hint px-1">Choose the voice engine first, then tune the model and speaking style below.</p>

          {langState?.language && langState.language !== 'en' && ttsProvider === 'replicate' && !langState.providers.qwen3 && (
            <div className="cockpit-note" data-tone="primary">
              <div className="flex items-start gap-2">
              <AlertTriangle size={12} className="text-operator-text shrink-0 mt-0.5" />
              <span className="text-[0.8rem]">
                Qwen3 doesn't support {langState.supported.find((l) => l.code === langState.language)?.name || langState.language}. Voice output will use English.
              </span>
              </div>
            </div>
          )}

        </div>
      )}

      {/* TTS API key input */}
      {showOutput && ttsProvider === 'openai' && !apiKeys.openai && (
        <ApiKeyInput keyName="OPENAI_API_KEY" provider="OpenAI TTS" fieldName="openaiKey" onSaved={() => setApiKeys(k => ({ ...k, openai: true }))} />
      )}
      {showOutput && ttsProvider === 'replicate' && !apiKeys.replicate && (
        <ApiKeyInput keyName="REPLICATE_API_TOKEN" provider="Replicate TTS" fieldName="replicateToken" onSaved={() => setApiKeys(k => ({ ...k, replicate: true }))} />
      )}
      {showOutput && ttsProvider === 'xiaomi' && !apiKeys.xiaomi && (
        <ApiKeyInput keyName="MIMO_API_KEY" provider="Xiaomi Mimo" fieldName="mimoApiKey" onSaved={() => setApiKeys(k => ({ ...k, xiaomi: true }))} />
      )}

      {/* TTS Model (shown when provider has multiple models) */}
      {showOutput && models.length > 0 && (
        <div className="settings-row items-start justify-between">
          <div className="min-w-0 flex-1">
            <span className="text-[0.867rem] font-medium text-foreground">TTS model</span>
            <p className="mt-1 text-[0.8rem] text-muted-foreground">Select the synthesis model exposed by the active provider.</p>
          </div>
          <InlineSelect
            value={ttsProvider === 'xiaomi' ? (ttsModel || config?.xiaomi.model || '') : ttsModel}
            onChange={(value) => {
              onTtsModelChange(value);
              if (ttsProvider === 'xiaomi') updateField('xiaomi', 'model', value);
            }}
            options={models}
            ariaLabel="TTS Model"
            triggerClassName={`${INLINE_SELECT_TRIGGER_CLASS} min-w-[188px]`}
            menuClassName={`${INLINE_SELECT_MENU_CLASS} min-w-[200px]`}
          />
        </div>
      )}

      {/* Voice Config */}
      {showOutput && config && (
        <div className="space-y-3">
          {saved && (
            <div className="cockpit-note">
              <span className="text-[0.8rem]">Saved</span>
            </div>
          )}

          {ttsProvider === 'openai' && (
            <>
              <div className="settings-row items-start justify-between">
                <div className="min-w-0 flex-1">
                  <span className="text-[0.867rem] font-medium text-foreground">Voice</span>
                  <p className="mt-1 text-[0.8rem] text-muted-foreground">Pick the OpenAI voice profile used for reply playback.</p>
                </div>
                <InlineSelect
                  value={isRealtimeOpenAIModel ? config.openai.realtimeVoice : config.openai.voice}
                  onChange={(v) => updateField('openai', isRealtimeOpenAIModel ? 'realtimeVoice' : 'voice', v)}
                  options={OPENAI_VOICES}
                  ariaLabel="OpenAI Voice"
                  triggerClassName={`${INLINE_SELECT_TRIGGER_CLASS} min-w-[220px]`}
                  menuClassName={`${INLINE_SELECT_MENU_CLASS} min-w-[260px]`}
                />
              </div>
              <ExpandableInput
                label="Voice Instructions"
                value={config.openai.instructions}
                onChange={(v) => updateField('openai', 'instructions', v)}
                placeholder="Describe how the voice should sound..."
              />
            </>
          )}

          {ttsProvider === 'edge' && (
            <div className="settings-row items-start justify-between">
              <div className="min-w-0 flex-1">
                <span className="text-[0.867rem] font-medium text-foreground">Voice</span>
                <p className="mt-1 text-[0.8rem] text-muted-foreground">Use a language-matched Edge voice for free local playback.</p>
              </div>
              <InlineSelect
                value={config.edge.voice}
                onChange={(v) => updateField('edge', 'voice', v)}
                options={edgeVoicesForLang}
                ariaLabel="Edge Voice"
                triggerClassName={`${INLINE_SELECT_TRIGGER_CLASS} min-w-[188px]`}
                menuClassName={`${INLINE_SELECT_MENU_CLASS} min-w-[180px]`}
              />
            </div>
          )}

          {ttsProvider === 'replicate' && (
            <>
              <ExpandableInput
                label="Voice Description"
                value={config.qwen.voiceDescription}
                onChange={(v) => updateField('qwen', 'voiceDescription', v)}
                placeholder="Describe the voice character..."
              />
              <ExpandableInput
                label="Style Instruction"
                value={config.qwen.styleInstruction}
                onChange={(v) => updateField('qwen', 'styleInstruction', v)}
                placeholder="Emotion and style guidance..."
              />
            </>
          )}

          {ttsProvider === 'xiaomi' && (
            <>
              <div className="settings-row items-start justify-between">
                <div className="min-w-0 flex-1">
                  <span className="text-[0.867rem] font-medium text-foreground">Voice</span>
                  <p className="mt-1 text-[0.8rem] text-muted-foreground">Choose one of Xiaomi's built-in MiMo voices.</p>
                </div>
                <InlineSelect
                  value={config.xiaomi.voice}
                  onChange={(v) => updateField('xiaomi', 'voice', v)}
                  options={[
                    { value: 'mimo_default', label: 'mimo_default' },
                    { value: 'default_zh', label: 'default_zh' },
                    { value: 'default_en', label: 'default_en' },
                  ]}
                  ariaLabel="Xiaomi Voice"
                  triggerClassName={`${INLINE_SELECT_TRIGGER_CLASS} min-w-[188px]`}
                  menuClassName={`${INLINE_SELECT_MENU_CLASS} min-w-[188px]`}
                />
              </div>
              <ExpandableInput
                label="Style"
                value={config.xiaomi.style}
                onChange={(v) => updateField('xiaomi', 'style', v)}
                placeholder="Happy, whisper, calm, dramatic..."
              />
            </>
          )}
        </div>
      )}

      {/* Wake Word */}
      {showInput && (
        <div className="settings-row items-start justify-between">
          <div className="flex items-center gap-3">
            {effectiveWakeWordEnabled ? (
              <Mic size={14} className="text-muted-foreground" aria-hidden="true" />
            ) : (
              <MicOff size={14} className="text-muted-foreground" aria-hidden="true" />
            )}
            <div className="flex flex-col">
              <span className="text-[0.867rem] font-medium text-foreground" id="wake-word-label">Wake word</span>
              {wakeWordSupported ? (
                <span className="text-[0.8rem] text-muted-foreground">Say "{wakePhraseDisplay}" to activate.</span>
              ) : (
                <>
                  <span className="text-[0.8rem] text-muted-foreground">Wake word isn't supported on mobile web.</span>
                  <span className="text-[0.8rem] text-muted-foreground">Use the manual mic trigger instead.</span>
                </>
              )}
            </div>
          </div>
          <Switch
            checked={effectiveWakeWordEnabled}
            onCheckedChange={onToggleWakeWord}
            disabled={!wakeWordSupported}
            aria-label="Toggle wake word detection"
          />
        </div>
      )}

      {/* Speech-to-Text */}
      {showInput && (
        <div className="space-y-1.5 pt-2">
          <h3 className="settings-heading">Speech to text</h3>
        </div>
      )}

      {showInput && (
        <div className="space-y-2">
          <span className="cockpit-field-label">STT provider</span>
          <div className="seg-track flex w-full">
            <button
              type="button"
              onClick={() => onSttProviderChange('local')}
              data-active={sttProvider === 'local'}
              className="shell-chip min-h-11 flex-1 justify-center whitespace-nowrap px-2 sm:min-h-[var(--row-unit)]"
            >
              Local (Free)
            </button>
            <button
              type="button"
              onClick={() => onSttProviderChange('openai')}
              data-active={sttProvider === 'openai'}
              className="shell-chip min-h-11 flex-1 justify-center whitespace-nowrap px-2 sm:min-h-[var(--row-unit)]"
            >
              OpenAI
            </button>
          </div>
          <span className="cockpit-field-hint px-1">
            {sttProvider === 'local'
              ? 'Using built-in Whisper model — no API key needed'
              : apiKeys.openai
                ? 'Using OpenAI Whisper API'
                : 'OpenAI Whisper API — enter your API key below'}
          </span>
        </div>
      )}

      {/* STT Model selector (only for local provider) */}
      {showInput && sttProvider === 'local' && (
        <SttModelSelector model={sttModel} onModelChange={onSttModelChange} />
      )}

      {showInput && sttProvider === 'local' && (
        <div className="space-y-2">
          <div className="settings-row items-start justify-between">
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="text-[0.867rem] font-medium text-foreground">Input mode</span>
              <span className="text-[0.8rem] text-muted-foreground">Choose whether final text comes from the browser, the backend, or browser-first fallback.</span>
            </div>
            <InlineSelect
              value={sttInputMode}
              onChange={(value) => onSttInputModeChange(value as STTInputMode)}
              options={[
                { value: 'hybrid', label: 'Hybrid' },
                { value: 'browser', label: 'Browser' },
                { value: 'local', label: 'Local' },
              ]}
              ariaLabel="STT Input Mode"
              triggerClassName={`${INLINE_SELECT_TRIGGER_CLASS} w-full shrink-0 sm:w-[132px]`}
              menuClassName={`${INLINE_SELECT_MENU_CLASS} min-w-[140px]`}
            />
          </div>
          <span className="cockpit-field-hint px-1">
            {sttInputMode === 'browser'
              ? 'Use browser speech recognition for the final message. Backend transcription is only used if browser recognition is unavailable.'
              : sttInputMode === 'local'
                ? 'Always finalize from /api/transcribe, even if the browser preview looks better.'
                : 'Use the browser transcript when it hears the whole recording; fall back to /api/transcribe when it does not.'}
          </span>
        </div>
      )}

      {showInput && (
        <div className="settings-row items-start justify-between">
          <div className="flex items-center gap-3">
            <Mic size={14} className={liveTranscriptionPreview ? 'text-muted-foreground' : 'text-muted-foreground'} aria-hidden="true" />
            <div className="flex flex-col">
              <span className="text-[0.867rem] font-medium text-foreground" id="live-transcription-label">Live transcription preview</span>
              <span className="text-[0.8rem] text-muted-foreground">Show a browser preview while speaking; the committed transcript may still differ by provider.</span>
            </div>
          </div>
          <Switch
            checked={liveTranscriptionPreview}
            onCheckedChange={onToggleLiveTranscriptionPreview}
            aria-label="Toggle live transcription preview"
          />
        </div>
      )}

      {/* STT API key input */}
      {showInput && sttProvider === 'openai' && !apiKeys.openai && (
        <ApiKeyInput keyName="OPENAI_API_KEY" provider="OpenAI Whisper" fieldName="openaiKey" onSaved={() => setApiKeys(k => ({ ...k, openai: true }))} />
      )}

      {/* Voice Phrases Modal — shown when switching to non-English language */}
      <VoicePhrasesModal
        open={phrasesModal.open}
        onClose={() => {
          setPhrasesModal(prev => ({ ...prev, open: false }));
          // Phrases may have changed — notify voice input to refetch phrase config.
          window.dispatchEvent(new CustomEvent('nerve:voice-phrases-changed'));
        }}
        languageCode={phrasesModal.code}
        languageName={phrasesModal.name}
        languageNativeName={phrasesModal.nativeName}
      />
    </div>
  );
}
