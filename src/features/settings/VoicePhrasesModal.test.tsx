import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoicePhrasesModal } from './VoicePhrasesModal';

type PutCall = { url: string; body: Record<string, string[]> };

function mockPhrasesApi(stored: { wakePhrases?: string[]; stopPhrases: string[]; cancelPhrases: string[] }) {
  const puts: PutCall[] = [];
  globalThis.fetch = vi.fn((input: string | URL, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      puts.push({ url: String(input), body: JSON.parse(String(init.body)) });
      return Promise.resolve({ ok: true, text: () => Promise.resolve('') } as Response);
    }
    return Promise.resolve({
      ok: true,
      json: () => Promise.resolve({ source: 'custom', ...stored }),
    } as Response);
  }) as typeof fetch;
  return puts;
}

function renderModal(languageCode = 'fr', onClose = vi.fn()) {
  render(
    <VoicePhrasesModal
      open
      onClose={onClose}
      languageCode={languageCode}
      languageName="French"
      languageNativeName="Francais"
    />,
  );
  return onClose;
}

describe('VoicePhrasesModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends an empty wake list when the wake phrase is cleared, so the default comes back', async () => {
    const puts = mockPhrasesApi({ wakePhrases: ['salut robot'], stopPhrases: ['envoie'], cancelPhrases: ['annule'] });
    const onClose = renderModal();

    const wakeInput = await screen.findByPlaceholderText('Wake phrase');
    await waitFor(() => expect(wakeInput).toHaveValue('salut robot'));

    fireEvent.change(wakeInput, { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save phrases' }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(puts).toHaveLength(1);
    expect(puts[0].url).toBe('/api/voice-phrases/fr');
    expect(puts[0].body.wakePhrases).toEqual([]);
  });

  it('keeps Save off when the stored phrases could not be read, so blank fields never overwrite them', async () => {
    const puts: PutCall[] = [];
    globalThis.fetch = vi.fn((input: string | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        puts.push({ url: String(input), body: JSON.parse(String(init.body)) });
        return Promise.resolve({ ok: true, text: () => Promise.resolve('') } as Response);
      }
      return Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) } as Response);
    }) as typeof fetch;
    renderModal();

    const save = screen.getByRole('button', { name: 'Save phrases' });
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    await screen.findByPlaceholderText('Send phrase 1');
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(puts).toHaveLength(0);
  });

  it('sends the typed wake phrase trimmed', async () => {
    const puts = mockPhrasesApi({ wakePhrases: [], stopPhrases: ['envoie'], cancelPhrases: ['annule'] });
    const onClose = renderModal();

    const wakeInput = await screen.findByPlaceholderText('Wake phrase');
    await screen.findByPlaceholderText('Send phrase 1');

    fireEvent.change(wakeInput, { target: { value: '  salut robot ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save phrases' }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(puts[0].body.wakePhrases).toEqual(['salut robot']);
  });

  it('does not promise an English fallback for send and cancel in another language', async () => {
    mockPhrasesApi({ stopPhrases: ['envoie'], cancelPhrases: ['annule'] });
    renderModal('fr');

    await screen.findByPlaceholderText('Send phrase 1');
    expect(screen.getByText(/in Francais to start, send and cancel/)).toBeInTheDocument();
    expect(screen.queryByText(/English phrases always work/i)).not.toBeInTheDocument();
  });

  it('surfaces load failure with a Retry button that reloads phrases and enables Save', async () => {
    let attempt = 0;
    globalThis.fetch = vi.fn(() => {
      attempt += 1;
      if (attempt === 1) {
        return Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) } as Response);
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ source: 'custom', wakePhrases: ['hey nerve'], stopPhrases: ['envoie'], cancelPhrases: ['annule'] }),
      } as Response);
    }) as typeof fetch;

    renderModal('fr');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/The phrases did not load: Nerve answered with 503\./);
    expect(screen.getByRole('button', { name: 'Save phrases' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(screen.getByPlaceholderText('Wake phrase')).toHaveValue('hey nerve'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save phrases' })).toBeEnabled();
  });

  it('extracts JSON error messages instead of showing raw JSON when save fails', async () => {
    globalThis.fetch = vi.fn((_input: string | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        return Promise.resolve({
          ok: false,
          status: 429,
          text: () => Promise.resolve(JSON.stringify({ error: 'Too many requests' })),
        } as Response);
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ source: 'custom', stopPhrases: ['envoie'], cancelPhrases: ['annule'] }),
      } as Response);
    }) as typeof fetch;

    renderModal('fr');
    await screen.findByPlaceholderText('Send phrase 1');
    fireEvent.click(screen.getByRole('button', { name: 'Save phrases' }));

    expect(await screen.findByText('Too many requests')).toBeInTheDocument();
  });
});
