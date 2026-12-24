import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { TextBox } from '@/components/ui/input';
import { PanelPart, useChanges } from '@/features/workspace/panel';

const LONGEST_NOTE = 5000;

interface YourCallProps {
  /** Who gets the note, when an agent does. */
  agentName: string | null;
  /** One of its buttons is the blue one. */
  main: boolean;
  note: string;
  onNote: (note: string) => void;
  onApprove: () => void;
  onSendBack: (note: string) => void;
}

/** Approve the result, or send it back with what to change. The one you are about to press is blue. */
export function YourCall({ agentName, main, note, onNote, onApprove, onSendBack }: YourCallProps) {
  const changes = useChanges();
  const [asked, setAsked] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const written = note.trim().length > 0;
  const missing = asked && !written;
  const hint = agentName ? `Tell ${agentName} what to change` : 'Say what to change';
  return (
    <PanelPart name="Your call" data-stands="review">
      <TextBox
        ref={box}
        rows={2}
        className="your-call"
        aria-label={hint}
        aria-describedby={missing ? 'your-call-missing' : undefined}
        placeholder={hint}
        invalid={missing}
        maxLength={LONGEST_NOTE}
        value={note}
        onChange={(event) => onNote(event.target.value)}
      />
      {missing && <p id="your-call-missing" role="alert" className="type-text mt-[0.5333rem] text-red-text">Say what to change first.</p>}
      <div className="mt-[0.8rem] flex gap-[0.5333rem]">
        <Button {...changes} variant={main && !written ? 'main' : 'outline'} onClick={onApprove}>Approve</Button>
        <Button
          {...changes}
          variant={main && written ? 'main' : 'outline'}
          onClick={() => {
            if (written) return onSendBack(note.trim());
            setAsked(true);
            box.current?.focus();
          }}
        >
          Send back
        </Button>
      </div>
    </PanelPart>
  );
}
