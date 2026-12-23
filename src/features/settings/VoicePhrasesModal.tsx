/**
 * VoicePhrasesModal — configure voice phrases per language.
 *
 * Opened from Settings → Audio for any supported language.
 *
 * Lets the user set:
 * - Wake phrases (activate listening)
 * - Stop phrases (send message)
 * - Cancel phrases (discard message)
 *
 * Pre-populated with language defaults.
 */

import { useState, useEffect, useCallback } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ToolButton } from '@/components/ui/ToolButton';
import { SettingNote, SettingsPart } from './parts';

interface VoicePhrasesModalProps {
  open: boolean;
  onClose: () => void;
  languageCode: string;
  languageName: string;
  languageNativeName: string;
}

interface PhrasesData {
  source: string;
  stopPhrases: string[];
  cancelPhrases: string[];
  wakePhrases?: string[];
}

interface PhraseItem {
  id: string;
  value: string;
}

let phraseIdCounter = 0;
function nextPhraseId(): string {
  return `phrase-${++phraseIdCounter}`;
}

function toPhraseItems(strings: string[]): PhraseItem[] {
  return strings.map((value) => ({ id: nextPhraseId(), value }));
}

function PhraseList({
  phrases,
  onChange,
  onAdd,
  onRemove,
  name,
}: {
  phrases: PhraseItem[];
  onChange: (index: number, value: string) => void;
  onAdd: () => void;
  onRemove: (index: number) => void;
  /** What one of them is called: "Send phrase". */
  name: string;
}) {
  return (
    <div className="flex flex-col items-start gap-[0.5333rem] pt-[0.5333rem]">
      {phrases.map((phrase, i) => (
        <div key={phrase.id} className="flex w-full items-center gap-[0.2667rem]">
          <Input
            type="text"
            value={phrase.value}
            onChange={e => onChange(i, e.target.value)}
            aria-label={`${name} ${i + 1}`}
            placeholder={`${name} ${i + 1}`}
            dir="auto"
          />
          {phrases.length > 1 && (
            <ToolButton
              icon={Trash2}
              onClick={() => onRemove(i)}
              label={`Remove ${name.toLowerCase()} ${i + 1}`}
            />
          )}
        </div>
      ))}
      <Button onClick={onAdd} size="small" aria-label={`Add a ${name.toLowerCase()}`}>
        <Plus aria-hidden="true" />Add
      </Button>
    </div>
  );
}

export function VoicePhrasesModal({
  open,
  onClose,
  languageCode,
  languageName,
  languageNativeName,
}: VoicePhrasesModalProps) {
  const [wakePhrase, setWakePhrase] = useState('');
  const [stopPhrases, setStopPhrases] = useState<PhraseItem[]>([]);
  const [cancelPhrases, setCancelPhrases] = useState<PhraseItem[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  // Save waits for the stored phrases: after a failed read the fields are blank, and saving them
  // would clear the phrases nobody saw.
  const [loaded, setLoaded] = useState(false);

  // Load defaults/existing phrases when modal opens
  useEffect(() => {
    if (!open || !languageCode) return;
    setSaveError(null);
    setLoadError(null);
    setLoaded(false);

    const controller = new AbortController();
    fetch(`/api/voice-phrases/${languageCode}`, { signal: controller.signal })
      .then((r) => {
        if (!r.ok) throw new Error(`Nerve answered with ${r.status}`);
        return r.json();
      })
      .then((data: PhrasesData) => {
        setWakePhrase(data.wakePhrases?.find((phrase) => phrase.trim().length > 0) || '');
        setStopPhrases(toPhraseItems(data.stopPhrases.length > 0 ? data.stopPhrases : ['']));
        setCancelPhrases(toPhraseItems(data.cancelPhrases.length > 0 ? data.cancelPhrases : ['']));
        setLoadError(null);
        setLoaded(true);
      })
      .catch((err) => {
        if ((err as DOMException)?.name === 'AbortError' || controller.signal.aborted) return;
        setWakePhrase('');
        setStopPhrases(toPhraseItems(['']));
        setCancelPhrases(toPhraseItems(['']));
        setLoadError(err instanceof Error && err.message ? err.message : 'Nerve did not answer');
      });

    return () => controller.abort();
  }, [open, languageCode, retryNonce]);

  const updatePhrase = useCallback(
    (type: 'stop' | 'cancel', index: number, value: string) => {
      const setter = type === 'stop' ? setStopPhrases : setCancelPhrases;
      setter((prev) => {
        const next = [...prev];
        next[index] = { ...next[index], value };
        return next;
      });
    },
    [],
  );

  const addPhrase = useCallback((type: 'stop' | 'cancel') => {
    const setter = type === 'stop' ? setStopPhrases : setCancelPhrases;
    setter((prev) => [...prev, { id: nextPhraseId(), value: '' }]);
  }, []);

  const removePhrase = useCallback((type: 'stop' | 'cancel', index: number) => {
    const setter = type === 'stop' ? setStopPhrases : setCancelPhrases;
    setter((prev) => prev.filter((_, i) => i !== index));
  }, []);

  const handleSave = useCallback(async () => {
    setSaving(true);
    setSaveError(null);

    try {
      // An empty wake list is sent on purpose: it clears a saved custom phrase.
      const wake = wakePhrase.trim();
      const body: Record<string, string[]> = {
        stopPhrases: stopPhrases.map(p => p.value).filter(v => v.trim()),
        cancelPhrases: cancelPhrases.map(p => p.value).filter(v => v.trim()),
        wakePhrases: wake ? [wake] : [],
      };
      const resp = await fetch(`/api/voice-phrases/${languageCode}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      if (!resp.ok) {
        const raw = await resp.text().catch(() => '');
        let msg = raw.trim();
        if (msg.startsWith('{')) {
          try {
            const parsed = JSON.parse(msg) as { error?: unknown; message?: unknown };
            if (typeof parsed.error === 'string' && parsed.error.trim()) {
              msg = parsed.error.trim();
            } else if (typeof parsed.message === 'string' && parsed.message.trim()) {
              msg = parsed.message.trim();
            }
          } catch {
            // Fall back to raw response text when not valid JSON.
          }
        }
        setSaveError(msg || 'The phrases were not saved.');
        return;
      }

      onClose();
    } catch {
      setSaveError('The phrases were not saved. Try again.');
    } finally {
      setSaving(false);
    }
  }, [languageCode, wakePhrase, stopPhrases, cancelPhrases, onClose]);

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="flex flex-col gap-0 overflow-hidden p-0 sm:max-w-[34rem]">
        <DialogHeader className="gap-0 px-[1.6rem] pb-[1.0667rem] pt-[1.3333rem] text-left">
          <DialogTitle>Voice phrases in {languageName}</DialogTitle>
          <DialogDescription>
            What you say{languageNativeName && languageNativeName !== languageName ? <> in {languageNativeName}</> : null} to start, send and cancel.
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto border-y border-border [--settings-side:1.6rem] [scrollbar-gutter:auto]!">
          {loadError && (
            <div className="px-[1.6rem] pt-[1.0667rem]">
              <SettingNote state="error" role="alert" action={<Button size="small" onClick={() => setRetryNonce((n) => n + 1)}>Try again</Button>}>
                The phrases did not load: {loadError}. Nothing can be saved until they do, so none are overwritten.
              </SettingNote>
            </div>
          )}
          <SettingsPart name="Wake phrase">
            <p className="type-small">One for each language. Leave it empty for the usual one.</p>
            <Input
              type="text"
              value={wakePhrase}
              onChange={(e) => setWakePhrase(e.target.value)}
              aria-label="Wake phrase"
              placeholder="Wake phrase"
              dir="auto"
              className="mt-[0.5333rem]"
            />
          </SettingsPart>
          <SettingsPart name="Send phrases">
            <p className="type-small">Say one of them at the end to send your message.</p>
            <PhraseList
              phrases={stopPhrases}
              onChange={(i, v) => updatePhrase('stop', i, v)}
              onAdd={() => addPhrase('stop')}
              onRemove={(i) => removePhrase('stop', i)}
              name="Send phrase"
            />
          </SettingsPart>
          <SettingsPart name="Cancel phrases">
            <p className="type-small">Say one of them at the end to drop your message.</p>
            <PhraseList
              phrases={cancelPhrases}
              onChange={(i, v) => updatePhrase('cancel', i, v)}
              onAdd={() => addPhrase('cancel')}
              onRemove={(i) => removePhrase('cancel', i)}
              name="Cancel phrase"
            />
          </SettingsPart>
        </div>

        <DialogFooter className="px-[1.6rem] py-[1.0667rem]">
          {saveError && <p role="alert" className="type-small self-center text-red-text sm:mr-auto">{saveError}</p>}
          <Button onClick={onClose} disabled={saving}>Cancel</Button>
          <Button variant="main" onClick={handleSave} disabled={!loaded} busy={saving}>Save phrases</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
