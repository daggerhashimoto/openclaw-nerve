import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi, Mock } from 'vitest';
import { AudioSettings } from './AudioSettings';
import * as wakeWordSupport from '@/features/voice/wakeWordSupport';

vi.mock('@/features/voice/wakeWordSupport', () => ({
  getWakeWordSupport: vi.fn(() => ({ supported: true, reason: null })),
  isWakeWordSupportedEnvironment: vi.fn(() => true),
}));

const updateField = vi.fn();

vi.mock('@/features/tts/useTTSConfig', () => ({
  useTTSConfig: () => ({
    config: {
      edge: { voice: 'en-US-AriaNeural' },
      openai: { model: 'tts-1', voice: 'alloy', realtimeVoice: 'marin', instructions: '' },
      qwen: { mode: 'voice_design', language: 'English', speaker: 'Serena', voiceDescription: '', styleInstruction: '' },
      xiaomi: { model: 'mimo-v2-tts', voice: 'mimo_default', style: '' },
    },
    saved: true,
    updateField,
  }),
}));

vi.mock('./VoicePhrasesModal', () => ({
  VoicePhrasesModal: () => null,
}));

type InlineSelectOption = { value: string; label: string };
type InlineSelectMockProps = {
  ariaLabel: string;
  options: InlineSelectOption[];
  value: string;
  onChange: (value: string) => void;
};

vi.mock('@/components/ui/InlineSelect', () => ({
  InlineSelect: ({ ariaLabel, options, value, onChange }: InlineSelectMockProps) => (
    <select aria-label={ariaLabel} value={value} onChange={(e) => onChange(e.target.value)}>
      {options.map((opt) => (
        <option key={opt.value} value={opt.value}>{opt.label}</option>
      ))}
    </select>
  ),
}));

const baseProps = {
  soundEnabled: true,
  onToggleSound: vi.fn(),
  uiSoundVolume: 1,
  onUiSoundVolumeChange: vi.fn(),
  ttsProvider: 'edge' as const,
  ttsModel: 'tts-1',
  onTtsProviderChange: vi.fn(),
  onTtsModelChange: vi.fn(),
  sttProvider: 'local' as const,
  sttInputMode: 'hybrid' as const,
  sttModel: 'base',
  onSttProviderChange: vi.fn(),
  onSttInputModeChange: vi.fn(),
  onSttModelChange: vi.fn(),
  wakeWordEnabled: true,
  onToggleWakeWord: vi.fn(),
  liveTranscriptionPreview: true,
  onToggleLiveTranscriptionPreview: vi.fn(),
  agentName: 'Kim',
  section: 'input' as const,
};

function mockWakeWordSupport(result: { supported: boolean; reason: 'mobile-web' | null }) {
  (wakeWordSupport.getWakeWordSupport as Mock).mockReturnValue(result);
  (wakeWordSupport.isWakeWordSupportedEnvironment as Mock).mockReturnValue(result.supported);
}

type ApiKeyState = { openaiKeySet: boolean; replicateKeySet: boolean; xiaomiKeySet: boolean; hasGpu: boolean };
let apiKeyState: ApiKeyState = {
  openaiKeySet: true,
  replicateKeySet: true,
  xiaomiKeySet: false,
  hasGpu: false,
};

describe('AudioSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockWakeWordSupport({ supported: true, reason: null });
    apiKeyState = {
      openaiKeySet: true,
      replicateKeySet: true,
      xiaomiKeySet: false,
      hasGpu: false,
    };

    globalThis.fetch = vi.fn((input: string | URL) => {
      const url = String(input);

      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(apiKeyState),
        } as Response);
      }

      if (url === '/api/transcribe/config') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ hasGpu: apiKeyState.hasGpu }),
        } as Response);
      }

      if (url === '/api/language') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            language: 'en',
            supported: [{ code: 'en', name: 'English', nativeName: 'English' }],
            providers: { edge: true, qwen3: true, openai: true },
          }),
        } as Response);
      }

      if (url === '/api/language/support') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ languages: [], isMultilingual: false }),
        } as Response);
      }

      if (url === '/api/voice-phrases/status') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({}),
        } as Response);
      }

      if (url.startsWith('/api/voice-phrases?lang=')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ wakePhrases: [] }),
        } as Response);
      }

      if (url === '/api/tts/config') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({}),
        } as Response);
      }

      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) } as Response);
    }) as typeof fetch;
  });

  describe('mobile wake-word gating', () => {
    it('renders the wake word toggle as disabled and visually off on mobile web', async () => {
      mockWakeWordSupport({ supported: false, reason: 'mobile-web' });

      render(<AudioSettings {...baseProps} wakeWordEnabled={true} />);

      const toggle = await screen.findByRole('switch', { name: 'Wake word' });
      expect(toggle).toBeDisabled();
      expect(toggle).toHaveAttribute('aria-checked', 'false');
    });

    it('shows helper copy pointing users to the manual mic trigger', async () => {
      mockWakeWordSupport({ supported: false, reason: 'mobile-web' });

      render(<AudioSettings {...baseProps} wakeWordEnabled={false} />);

      expect(await screen.findByText(/browser cannot listen for it/i)).toBeInTheDocument();
      expect(screen.getByText(/press the microphone instead/i)).toBeInTheDocument();
    });
  });

  describe('Xiaomi Mimo output settings', () => {
    it('renders a Xiaomi Mimo provider button', async () => {
      render(<AudioSettings {...baseProps} section="output" ttsProvider="xiaomi" ttsModel="" />);
      expect(await screen.findByRole('button', { name: 'Xiaomi MiMo' })).toBeInTheDocument();
    });

    it('shows the Xiaomi API key prompt when Xiaomi is selected and the key is missing', async () => {
      apiKeyState.xiaomiKeySet = false;
      render(<AudioSettings {...baseProps} section="output" ttsProvider="xiaomi" ttsModel="" />);

      expect(await screen.findByText('Xiaomi MiMo needs a key: MIMO_API_KEY')).toBeInTheDocument();
    });

    it('renders Xiaomi model and voice selectors', async () => {
      render(<AudioSettings {...baseProps} section="output" ttsProvider="xiaomi" ttsModel="mimo-v2-tts" />);

      expect(await screen.findByLabelText('Voice model')).toHaveValue('mimo-v2-tts');
      expect(screen.getByLabelText('Xiaomi voice')).toHaveValue('mimo_default');
      expect(screen.getByRole('option', { name: 'mimo-v2-tts' })).toBeInTheDocument();
      expect(screen.getByRole('option', { name: 'mimo_default' })).toBeInTheDocument();
      expect(screen.getByRole('option', { name: 'default_zh' })).toBeInTheDocument();
      expect(screen.getByRole('option', { name: 'default_en' })).toBeInTheDocument();
    });

    it('updates Xiaomi voice when the voice selector changes', async () => {
      render(<AudioSettings {...baseProps} section="output" ttsProvider="xiaomi" ttsModel="mimo-v2-tts" />);

      fireEvent.change(await screen.findByLabelText('Xiaomi voice'), { target: { value: 'default_en' } });
      expect(updateField).toHaveBeenCalledWith('xiaomi', 'voice', 'default_en');
    });

    it('updates Xiaomi style when the Style field changes', async () => {
      render(<AudioSettings {...baseProps} section="output" ttsProvider="xiaomi" ttsModel="mimo-v2-tts" />);

      fireEvent.click(await screen.findByText('Happy, whisper, calm, dramatic'));
      fireEvent.change(screen.getByPlaceholderText('Happy, whisper, calm, dramatic'), { target: { value: 'Happy' } });

      expect(updateField).toHaveBeenCalledWith('xiaomi', 'style', 'Happy');
    });
  });

  describe('OpenAI output settings', () => {
    it('keeps legacy models selectable and uses a separate Realtime voice', async () => {
      render(<AudioSettings {...baseProps} section="output" ttsProvider="openai" ttsModel="gpt-realtime-2.1-mini" />);

      expect(await screen.findByRole('option', { name: /GPT-Realtime-2.1 mini, recommended/ })).toBeInTheDocument();
      expect(screen.getByRole('option', { name: /GPT-4o mini TTS, older/ })).toBeInTheDocument();
      expect(screen.getByLabelText('OpenAI voice')).toHaveValue('marin');
      expect(screen.queryByRole('option', { name: /^Nova:/ })).not.toBeInTheDocument();

      fireEvent.change(screen.getByLabelText('OpenAI voice'), { target: { value: 'cedar' } });
      expect(updateField).toHaveBeenCalledWith('openai', 'realtimeVoice', 'cedar');
    });

    it('preserves the legacy voice selection when the legacy model is chosen', async () => {
      render(<AudioSettings {...baseProps} section="output" ttsProvider="openai" ttsModel="gpt-4o-mini-tts" />);

      expect(await screen.findByLabelText('OpenAI voice')).toHaveValue('alloy');
      expect(screen.getByRole('option', { name: /^Nova:/ })).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText('OpenAI voice'), { target: { value: 'nova' } });
      expect(updateField).toHaveBeenCalledWith('openai', 'voice', 'nova');
    });
  });

  describe('English-only model warning', () => {
    function mockFrench() {
      const original = globalThis.fetch;
      globalThis.fetch = vi.fn((input: string | URL) => {
        if (String(input) === '/api/language') {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({
              language: 'fr',
              supported: [{ code: 'fr', name: 'French', nativeName: 'Francais' }],
              providers: { edge: true, qwen3: true, openai: true },
            }),
          } as Response);
        }
        return original(input);
      }) as typeof fetch;
    }

    it('follows the STT model chosen below it, without reopening the tab', async () => {
      mockFrench();
      const { rerender } = render(<AudioSettings {...baseProps} sttModel="base.en" />);

      expect(await screen.findByText(/only knows English/)).toBeInTheDocument();

      rerender(<AudioSettings {...baseProps} sttModel="base" />);
      expect(screen.queryByText(/only knows English/)).not.toBeInTheDocument();

      rerender(<AudioSettings {...baseProps} sttModel="tiny.en" />);
      expect(screen.getByText(/only knows English/)).toBeInTheDocument();
    });
  });

  describe('UI sound volume', () => {
    it('changes UI sound volume independently from the sounds and spoken replies toggle', async () => {
      const onUiSoundVolumeChange = vi.fn();
      const onToggleSound = vi.fn();
      render(
        <AudioSettings
          {...baseProps}
          section="output"
          uiSoundVolume={0.4}
          onUiSoundVolumeChange={onUiSoundVolumeChange}
          onToggleSound={onToggleSound}
        />,
      );

      const slider = await screen.findByRole('slider', { name: 'Volume of sounds' });
      expect(slider).toHaveValue('40');

      fireEvent.change(slider, { target: { value: '25' } });
      expect(onUiSoundVolumeChange).toHaveBeenCalledWith(0.25);
      expect(onToggleSound).not.toHaveBeenCalled();
    });

    it('is a native range in 5% steps with its value shown and announced', async () => {
      render(<AudioSettings {...baseProps} section="output" uiSoundVolume={0.4} />);

      const slider = await screen.findByRole('slider', { name: 'Volume of sounds' });
      expect(slider).toHaveAttribute('type', 'range');
      expect(slider).toHaveAttribute('min', '0');
      expect(slider).toHaveAttribute('max', '100');
      expect(slider).toHaveAttribute('step', '5');
      expect(slider).toHaveAttribute('aria-valuetext', '40%');
      expect(slider).toHaveAccessibleDescription(/the ping when a reply ends/);
      expect(screen.getByText('40%')).toBeInTheDocument();
    });

    it('reads 0% at volume 0', async () => {
      render(<AudioSettings {...baseProps} section="output" uiSoundVolume={0} />);

      const slider = await screen.findByRole('slider', { name: 'Volume of sounds' });
      expect(slider).toHaveValue('0');
      expect(slider).toHaveAttribute('aria-valuetext', '0%');
      expect(screen.getByText('0%')).toBeInTheDocument();
    });

    it('says the sound switch also controls spoken replies', async () => {
      render(<AudioSettings {...baseProps} section="output" />);

      const toggle = await screen.findByRole('switch', { name: 'Sounds and spoken replies' });
      expect(toggle).toBeInTheDocument();
      expect(screen.getByText('Sounds and spoken replies')).toBeInTheDocument();
      expect(screen.getByText('Chimes play and replies are read aloud only while this is on.')).toBeInTheDocument();
      expect(screen.queryByText('Sound effects')).not.toBeInTheDocument();
    });

    it('is not part of the input section', () => {
      render(<AudioSettings {...baseProps} section="input" />);

      expect(screen.queryByRole('slider', { name: 'Volume of sounds' })).not.toBeInTheDocument();
    });
  });

  describe('layout, keyboard access, and API key save errors', () => {
    it('shows who reads replies aloud as chips, with the one in use pressed', async () => {
      const onTtsProviderChange = vi.fn();
      render(<AudioSettings {...baseProps} section="output" ttsProvider="edge" onTtsProviderChange={onTtsProviderChange} />);

      expect(await screen.findByRole('button', { name: 'Edge (free)' })).toHaveAttribute('aria-pressed', 'true');
      fireEvent.click(screen.getByRole('button', { name: 'Replicate' }));
      expect(onTtsProviderChange).toHaveBeenCalledWith('replicate');
    });

    it('renders ExpandableInput collapsed trigger as a focusable button', async () => {
      render(<AudioSettings {...baseProps} section="output" ttsProvider="xiaomi" ttsModel="mimo-v2-tts" />);

      const trigger = await screen.findByRole('button', { name: 'Style' });
      expect(trigger).toHaveAttribute('type', 'button');
      fireEvent.click(trigger);
      expect(screen.getByPlaceholderText('Happy, whisper, calm, dramatic')).toBeInTheDocument();
    });

    it('surfaces an inline error when saving an API key fails', async () => {
      apiKeyState.xiaomiKeySet = false;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn((input: string | URL, init?: RequestInit) => {
        if (String(input) === '/api/keys' && init?.method === 'PUT') {
          return Promise.resolve({
            ok: false,
            status: 500,
            json: () => Promise.resolve({ error: 'Key storage unavailable' }),
          } as Response);
        }
        return originalFetch(input, init);
      }) as typeof fetch;

      render(<AudioSettings {...baseProps} section="output" ttsProvider="xiaomi" ttsModel="" />);

      const input = await screen.findByPlaceholderText('Paste MIMO_API_KEY');
      fireEvent.change(input, { target: { value: 'secret-key' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));

      expect(await screen.findByRole('alert')).toHaveTextContent('Key storage unavailable');
    });
  });
});
