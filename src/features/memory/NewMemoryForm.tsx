/** A new memory, at the top of the page: the text first, then the section it goes under or the name of a new one. */

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ChipButton } from '@/components/ui/Chip';
import { TextBox } from '@/components/ui/input';
import { SentenceSetting } from '@/components/ui/SentenceSetting';
import { ToolButton } from '@/components/ui/ToolButton';
import { useChanges } from '@/features/workspace/panel';
import { isComposing } from '@/lib/isComposing';
import { newMemories, useNewMemory } from './memoryDrafts';
import { MAX_SECTION_NAME } from './newMemory';
import { oneLine, type SectionAddress } from './notesEdit';

export interface SectionChoice {
  address: SectionAddress;
  /** Its name, with a number where two have the same. */
  label: string;
}

interface NewMemoryFormProps {
  agentId: string;
  agentName: string;
  sections: readonly SectionChoice[];
  trouble: ReactNode;
  saving: boolean;
  /** Whether somebody just opened it. One that comes back with its text leaves the focus where it is. */
  takesFocus: () => boolean;
  onSave: (event: { detail: number }) => void;
  onCancel: () => void;
}

const same = (a: SectionAddress | null, b: SectionAddress) => a !== null && a.title === b.title && a.occurrence === b.occurrence;

export function NewMemoryForm({ agentId, agentName, sections, trouble, saving, takesFocus, onSave, onCancel }: NewMemoryFormProps) {
  const changes = useChanges();
  const draft = useNewMemory(agentId);
  const [tried, setTried] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const save = useRef<HTMLButtonElement>(null);
  const missing = useId();

  useEffect(() => {
    const element = field.current;
    if (!element || !takesFocus()) return;
    element.focus({ preventScroll: true });
    element.setSelectionRange(element.value.length, element.value.length);
  }, [takesFocus]);

  if (!draft) return null;
  const change = (part: Partial<typeof draft>) => newMemories.set(agentId, { ...draft, ...part });
  // A section that went away in the meantime leaves a new one of its name
  const under = sections.find(({ address }) => same(draft.under, address))?.address ?? null;
  const isNew = under === null;
  const noText = oneLine(draft.text) === '';
  const noName = isNew && oneLine(draft.name) === '';
  const nameField = () => root.current?.querySelector<HTMLInputElement>('.memory-new-name input');

  const send = (event: { detail: number }) => {
    if (noText || noName) {
      setTried(true);
      (noText ? field.current : nameField())?.focus();
      return;
    }
    onSave(event);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (isComposing(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    } else if (event.key === 'Enter' && !event.shiftKey && (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement)) {
      event.preventDefault();
      if (!event.repeat) save.current?.click();
    }
  };

  const hint = `What should ${agentName} remember?`;
  return (
    <div ref={root} className="memory-new" role="group" aria-label="A new memory" data-owns-escape="" onKeyDown={onKeyDown}>
      <TextBox
        ref={field}
        className="memory-new-text"
        rows={2}
        aria-label={hint}
        placeholder={hint}
        value={draft.text}
        invalid={tried && noText}
        aria-describedby={tried && noText ? missing : undefined}
        onChange={(event) => change({ text: event.target.value })}
      />
      <div className="memory-under-list" role="group" aria-label="Section">
        <span className="type-small">Under</span>
        {sections.map(({ address, label }) => (
          <ChipButton key={JSON.stringify(address)} picked={same(under, address)} onClick={() => change({ under: address })}>{label}</ChipButton>
        ))}
        <ChipButton
          dashed={!isNew}
          picked={isNew}
          onClick={() => {
            change({ under: null });
            requestAnimationFrame(() => nameField()?.focus());
          }}
        >
          <Plus aria-hidden="true" />New section
        </ChipButton>
      </div>
      {isNew && (
        <p className="memory-new-name type-title">
          A new section, called{' '}
          <SentenceSetting
            typed
            label="Name of the new section"
            placeholder="People"
            value={draft.name}
            invalid={tried && noName}
            describedBy={tried && noName ? missing : undefined}
            onChange={(name) => change({ name: name.slice(0, MAX_SECTION_NAME) })}
          />
        </p>
      )}
      {tried && (noText || noName) ? (
        <p id={missing} className="memory-trouble type-small text-red-text" role="alert">{noText ? 'There is nothing to remember yet.' : 'The new section needs a name.'}</p>
      ) : trouble && <p className="memory-trouble type-small text-red-text" role="alert">{trouble}</p>}
      <div className="memory-new-bar">
        <Button ref={save} variant="main" size="row" keycap="↵" busy={saving} {...changes} onClick={send}>Remember this</Button>
        <ToolButton label="Cancel" word onClick={onCancel} />
      </div>
    </div>
  );
}
