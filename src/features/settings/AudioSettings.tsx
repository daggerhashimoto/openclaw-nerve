import { useState, useRef, useEffect, useCallback, useMemo, useId } from 'react';
import { Button } from '@/components/ui/button';
import { ChipButton } from '@/components/ui/Chip';
import { Choice } from '@/components/ui/Choice';
import { Input, TextBox } from '@/components/ui/input';
import { InlineSelect } from '@/components/ui/InlineSelect';
import { Meter } from '@/components/ui/Meter';
import type { TTSProvider } from '@/features/tts/useTTS';
import type { STTInputMode, STTProvider } from '@/contexts/SettingsContext';
import { useTTSConfig } from '@/features/tts/useTTSConfig';
import { SettingNote, SettingRow, SettingsPart, SwitchRow } from './parts';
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

/** One line that opens into a box to write in when it is pressed, and closes when the focus leaves. */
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

  useEffect(() => {
    if (expanded && textareaRef.current) {
      textareaRef.current.focus();
      // Move cursor to end
      const len = textareaRef.current.value.length;
      textareaRef.current.setSelectionRange(len, len);
    }
  }, [expanded]);

  return (
    <SettingRow stacked label={label}>
      {expanded ? (
        <TextBox
          ref={textareaRef}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={() => setExpanded(false)}
          rows={4}
          aria-label={label}
          placeholder={placeholder}
        />
      ) : (
        <button type="button" onClick={() => setExpanded(true)} className="field cursor-text text-left" title={value || placeholder} aria-label={label}>
          <span className={value ? 'truncate' : 'truncate text-muted-foreground'}>{value || placeholder}</span>
        </button>
      )}
    </SettingRow>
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
      } catch {
        /* ignore */
      }
    }, 500);
    return () => clearInterval(interval);
  }, [download?.downloading]);

  const handleModelChange = useCallback(async (newModel: string) => {
    onModelChange(newModel);
    // Check if server started a download
    try {
      await new Promise((r) => setTimeout(r, 300));
      const res = await fetch('/api/transcribe/config');
      if (res.ok) {
        const data = await res.json();
        if (data.download?.downloading) {
          setDownload(data.download);
        }
      }
    } catch {
      /* ignore */
    }
  }, [onModelChange]);

  const isSlow = hasGpu === false && model !== 'tiny' && model !== 'tiny.en';
  return (
    <>
      <SettingRow stacked label="Model" hint="Whisper, on the machine Nerve runs on. A larger one hears better and takes longer.">
        <InlineSelect
          value={model}
          onChange={handleModelChange}
          options={[
            { value: 'tiny', label: 'tiny, 75 MB, multilingual' },
            { value: 'base', label: 'base, 142 MB, multilingual' },
            { value: 'small', label: 'small, 466 MB, multilingual' },
            { value: 'tiny.en', label: 'tiny.en, 75 MB, English only' },
            { value: 'base.en', label: 'base.en, 142 MB, English only' },
            { value: 'small.en', label: 'small.en, 466 MB, English only' },
          ]}
          ariaLabel="Transcription model"
          triggerClassName="w-full"
          dropUp
        />
      </SettingRow>
      {download?.downloading && (
        <SettingNote state="live">
          Downloading {download.model}, {download.percent}%
          <Meter percent={download.percent} className="mt-[0.5333rem]" />
        </SettingNote>
      )}
      {download && !download.downloading && (
        download.error
          ? <SettingNote state="error" role="alert">The download failed: {download.error}</SettingNote>
          : <SettingNote state="ran" role="status">The model is ready.</SettingNote>
      )}
      {isSlow && (
        <SettingNote state="operator">
          Nerve found no GPU, so {model} {model.includes('small') ? 'will be very slow' : 'may be slow'}. tiny is faster, and multilingual.
        </SettingNote>
      )}
    </>
  );
}

/** The way to give a provider the key it lacks. */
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
        setSaveError(data?.error || `Could not save ${keyName}. Nerve answered with ${res.status}.`);
      }
    } catch {
      setSaveError(`Could not save ${keyName}. Check your connection and try again.`);
    }
    setSaving(false);
  }, [value, fieldName, keyName, onSaved]);

  if (saved) return <SettingNote state="ran" role="status">{keyName} is saved.</SettingNote>;

  return (
    <>
      <SettingNote state="operator">{provider} needs a key: {keyName}</SettingNote>
      <div className="flex gap-[0.5333rem] pb-[0.8rem]">
        <Input
          mono
          type="password"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            if (saveError) setSaveError(null);
          }}
          aria-label={keyName}
          placeholder={`Paste ${keyName}`}
          autoComplete="off"
          onKeyDown={(e) => { if (e.key === 'Enter') void handleSave(); }}
        />
        <Button size="row" busy={saving} disabled={!value.trim()} onClick={() => { void handleSave(); }}>Save</Button>
      </div>
      {saveError && <SettingNote state="error" role="alert">{saveError}</SettingNote>}
    </>
  );
}

/** Available models per provider. */
const PROVIDER_MODELS: Record<TTSProvider, { value: string; label: string }[]> = {
  openai: [
    { value: '', label: 'Server default' },
    { value: 'gpt-realtime-2.1-mini', label: 'GPT-Realtime-2.1 mini, recommended' },
    { value: 'gpt-4o-mini-tts', label: 'GPT-4o mini TTS, older' },
    { value: 'tts-1', label: 'TTS-1, older' },
    { value: 'tts-1-hd', label: 'TTS-1 HD, older' },
  ],
  replicate: [
    { value: '', label: 'qwen-tts, the default' },
  ],
  xiaomi: [
    { value: 'mimo-v2-tts', label: 'mimo-v2-tts' },
  ],
  edge: [],
};

const TTS_PROVIDERS = [
  { value: 'openai', label: 'OpenAI' },
  { value: 'replicate', label: 'Replicate' },
  { value: 'edge', label: 'Edge (free)' },
  { value: 'xiaomi', label: 'Xiaomi MiMo' },
] as const satisfies ReadonlyArray<{ value: TTSProvider; label: string }>;

const INPUT_MODES: Record<STTInputMode, { label: string; hint: string }> = {
  hybrid: { label: 'The browser, else Nerve', hint: 'The browser writes it down when it heard the whole recording. When it did not, Nerve does.' },
  browser: { label: 'The browser', hint: 'The browser writes down what you say. Nerve does it only when the browser cannot.' },
  local: { label: 'Nerve', hint: 'Nerve always writes the final text, also when the preview of the browser reads better.' },
};

/** Settings > Audio: the language, sounds, the voice that reads replies aloud, and speech to text. */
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
  }, [phrasesModal.open]);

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
    { value: 'alloy', label: 'Alloy: neutral, balanced' },
    { value: 'ash', label: 'Ash: warm, conversational' },
    { value: 'ballad', label: 'Ballad: expressive, storytelling' },
    { value: 'cedar', label: 'Cedar: calm, steady' },
    { value: 'coral', label: 'Coral: clear, friendly' },
    { value: 'echo', label: 'Echo: smooth, calm' },
    { value: 'fable', label: 'Fable: British-accented, narrative' },
    { value: 'marin', label: 'Marin: warm, approachable' },
    { value: 'nova', label: 'Nova: energetic, young' },
    { value: 'onyx', label: 'Onyx: deep, authoritative' },
    { value: 'sage', label: 'Sage: wise, measured' },
    { value: 'shimmer', label: 'Shimmer: soft, gentle' },
    { value: 'verse', label: 'Verse: versatile, dynamic' },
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

  const languageName = currentLangInfo?.name || langState?.language || '';
  const phrasesSet = Boolean(langState && phrasesStatus[langState.language]?.configured);

  return (
    <>
      {showInput && (
        <SettingsPart name="Language">
          {langState && (
            <>
              <SettingRow stacked label="You speak" hint="Phrases, transcription and voices follow it.">
                <InlineSelect
                  value={langState.language}
                  onChange={handleLanguageChange}
                  options={langState.supported.map((l) => ({
                    value: l.code,
                    label: l.name === l.nativeName ? l.name : `${l.name}, ${l.nativeName}`,
                  }))}
                  ariaLabel="Language"
                  triggerClassName="w-full"
                />
              </SettingRow>
              {showEnglishOnlyWarning && (
                <SettingNote state="operator">
                  {sttModel} only knows English. Pick a multilingual model below to transcribe {languageName}.
                </SettingNote>
              )}
              {showTinyAccuracyWarning && (
                <SettingNote state="operator" action={<Button size="small" onClick={() => onSttModelChange('base')}>Use base</Button>}>
                  tiny is fast, but spoken {languageName} can come out less accurate. base hears it better.
                </SettingNote>
              )}
              <SettingRow
                label="Voice phrases"
                hint={`What you say in ${languageName} to start, send and cancel.${phrasesSet ? '' : ' Setting them up is optional.'}`}
              >
                <Button
                  size="row"
                  aria-label={phrasesSet ? 'Edit voice phrases' : 'Set up voice phrases'}
                  onClick={() => {
                    setPhrasesModal({
                      open: true,
                      code: langState.language,
                      name: languageName,
                      nativeName: currentLangInfo?.nativeName || langState.language,
                    });
                  }}
                >
                  {phrasesSet ? 'Edit' : 'Set up'}
                </Button>
              </SettingRow>
            </>
          )}
          <SwitchRow
            label="Wake word"
            hint={wakeWordSupported
              ? `Say “${wakePhraseDisplay}” to start.`
              : 'A phone\'s browser cannot listen for it. Press the microphone instead.'}
            checked={effectiveWakeWordEnabled}
            onChange={onToggleWakeWord}
            disabled={!wakeWordSupported}
          />
        </SettingsPart>
      )}

      {/* One switch for sounds and spoken replies (oc-sound), off by default */}
      {showOutput && (
        <SettingsPart name="Sound">
          <SwitchRow
            label="Sounds and spoken replies"
            hint="Chimes play and replies are read aloud only while this is on."
            checked={soundEnabled}
            onChange={onToggleSound}
          />
          {/* It scales every sound of the app, never a spoken reply */}
          <div className="setting-row">
            <div className="min-w-0">
              <label htmlFor={uiSoundVolumeId} className="type-text block text-heading">Volume of sounds</label>
              <p id={uiSoundVolumeHintId} className="type-small">For the chimes and the ping when a reply ends. Spoken replies keep theirs.</p>
            </div>
            <div className="flex items-center gap-[0.8rem]">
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
                className="range"
              />
              <span aria-hidden="true" className="type-mono w-[4ch] text-right">{uiSoundPercent}%</span>
            </div>
          </div>
        </SettingsPart>
      )}

      {showOutput && (
        <SettingsPart name="Voice" side={<span role="status" className="type-small">{saved ? 'Saved' : ''}</span>}>
          <SettingRow stacked label="Read by" hint="Pick who reads replies aloud, then the model and the voice.">
            <div role="group" aria-label="Who reads replies aloud" className="flex flex-wrap gap-[0.4rem]">
              {TTS_PROVIDERS.map(({ value, label }) => (
                <ChipButton key={value} picked={ttsProvider === value} onClick={() => onTtsProviderChange(value)}>{label}</ChipButton>
              ))}
            </div>
          </SettingRow>
          {langState?.language && langState.language !== 'en' && ttsProvider === 'replicate' && !langState.providers.qwen3 && (
            <SettingNote state="operator">Qwen3 does not speak {languageName}, so replies are read in English.</SettingNote>
          )}
          {ttsProvider === 'openai' && !apiKeys.openai && (
            <ApiKeyInput keyName="OPENAI_API_KEY" provider="OpenAI" fieldName="openaiKey" onSaved={() => setApiKeys(k => ({ ...k, openai: true }))} />
          )}
          {ttsProvider === 'replicate' && !apiKeys.replicate && (
            <ApiKeyInput keyName="REPLICATE_API_TOKEN" provider="Replicate" fieldName="replicateToken" onSaved={() => setApiKeys(k => ({ ...k, replicate: true }))} />
          )}
          {ttsProvider === 'xiaomi' && !apiKeys.xiaomi && (
            <ApiKeyInput keyName="MIMO_API_KEY" provider="Xiaomi MiMo" fieldName="mimoApiKey" onSaved={() => setApiKeys(k => ({ ...k, xiaomi: true }))} />
          )}

          {models.length > 0 && (
            <SettingRow stacked label="Model">
              <InlineSelect
                value={ttsProvider === 'xiaomi' ? (ttsModel || config?.xiaomi.model || '') : ttsModel}
                onChange={(value) => {
                  onTtsModelChange(value);
                  if (ttsProvider === 'xiaomi') updateField('xiaomi', 'model', value);
                }}
                options={models}
                ariaLabel="Voice model"
                triggerClassName="w-full"
              />
            </SettingRow>
          )}

          {config && ttsProvider === 'openai' && (
            <>
              <SettingRow stacked label="Voice">
                <InlineSelect
                  value={isRealtimeOpenAIModel ? config.openai.realtimeVoice : config.openai.voice}
                  onChange={(v) => updateField('openai', isRealtimeOpenAIModel ? 'realtimeVoice' : 'voice', v)}
                  options={OPENAI_VOICES}
                  ariaLabel="OpenAI voice"
                  triggerClassName="w-full"
                />
              </SettingRow>
              <ExpandableInput
                label="How it sounds"
                value={config.openai.instructions}
                onChange={(v) => updateField('openai', 'instructions', v)}
                placeholder="Describe how the voice should sound"
              />
            </>
          )}

          {config && ttsProvider === 'edge' && (
            <SettingRow stacked label="Voice" hint="The voices that go with your language. They are free.">
              <InlineSelect
                value={config.edge.voice}
                onChange={(v) => updateField('edge', 'voice', v)}
                options={edgeVoicesForLang}
                ariaLabel="Edge voice"
                triggerClassName="w-full"
              />
            </SettingRow>
          )}

          {config && ttsProvider === 'replicate' && (
            <>
              <ExpandableInput
                label="Voice"
                value={config.qwen.voiceDescription}
                onChange={(v) => updateField('qwen', 'voiceDescription', v)}
                placeholder="Describe the character of the voice"
              />
              <ExpandableInput
                label="Style"
                value={config.qwen.styleInstruction}
                onChange={(v) => updateField('qwen', 'styleInstruction', v)}
                placeholder="Say what mood and style it should have"
              />
            </>
          )}

          {config && ttsProvider === 'xiaomi' && (
            <>
              <SettingRow stacked label="Voice" hint="The voices that come with MiMo.">
                <InlineSelect
                  value={config.xiaomi.voice}
                  onChange={(v) => updateField('xiaomi', 'voice', v)}
                  options={[
                    { value: 'mimo_default', label: 'mimo_default' },
                    { value: 'default_zh', label: 'default_zh' },
                    { value: 'default_en', label: 'default_en' },
                  ]}
                  ariaLabel="Xiaomi voice"
                  triggerClassName="w-full"
                />
              </SettingRow>
              <ExpandableInput
                label="Style"
                value={config.xiaomi.style}
                onChange={(v) => updateField('xiaomi', 'style', v)}
                placeholder="Happy, whisper, calm, dramatic"
              />
            </>
          )}
        </SettingsPart>
      )}

      {showInput && (
        <SettingsPart name="Speech to text">
          <SettingRow
            stacked
            label="Transcribed by"
            hint={sttProvider === 'local'
              ? 'Whisper runs on the machine Nerve runs on. It needs no key.'
              : apiKeys.openai
                ? 'Recordings go to the Whisper API of OpenAI.'
                : 'Recordings go to the Whisper API of OpenAI. Enter your key below.'}
          >
            <Choice
              label="Who transcribes"
              value={sttProvider}
              onChange={onSttProviderChange}
              options={[{ value: 'local', label: 'Local (free)' }, { value: 'openai', label: 'OpenAI' }]}
              className="justify-self-start"
            />
          </SettingRow>
          {sttProvider === 'openai' && !apiKeys.openai && (
            <ApiKeyInput keyName="OPENAI_API_KEY" provider="OpenAI" fieldName="openaiKey" onSaved={() => setApiKeys(k => ({ ...k, openai: true }))} />
          )}
          {sttProvider === 'local' && (
            <>
              <SttModelSelector model={sttModel} onModelChange={onSttModelChange} />
              <SettingRow stacked label="The final text is from" hint={INPUT_MODES[sttInputMode].hint}>
                <InlineSelect
                  value={sttInputMode}
                  onChange={(value) => onSttInputModeChange(value as STTInputMode)}
                  options={Object.entries(INPUT_MODES).map(([value, { label }]) => ({ value, label }))}
                  ariaLabel="Who writes the final text"
                  triggerClassName="w-full"
                />
              </SettingRow>
            </>
          )}
          <SwitchRow
            label="Live preview"
            hint="Shows the words while you speak. The final text can differ."
            checked={liveTranscriptionPreview}
            onChange={onToggleLiveTranscriptionPreview}
          />
        </SettingsPart>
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
    </>
  );
}
