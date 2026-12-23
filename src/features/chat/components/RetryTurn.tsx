import { useState } from 'react';
import { Button } from '@/components/ui/button';
import type { useChatState } from '@/contexts/ChatContext';
import { watchPresses } from '@/lib/freshPress';

export type FailedTurn = NonNullable<ReturnType<typeof useChatState>['failedTurn']>;

/**
 * Under a turn that failed: send its message again, with its files, as a new turn. When a file can no
 * longer be had, nothing goes out; the button then says what it sends instead.
 */
export function RetryTurn({ turn }: { turn: FailedTurn }) {
  const [busy, setBusy] = useState(false);
  const [missing, setMissing] = useState<string[] | null>(null);
  const [rest, setRest] = useState(true);
  // Sending takes this button away and a refusal brings a new one, which then says why.
  const [error, setError] = useState<string | null>(turn.refused ?? null);

  const send = async (withoutMissing: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await turn.send(withoutMissing);
      if (result.ok) return;
      if ('missing' in result) {
        setMissing(result.missing);
        setRest(result.rest);
      } else setError(result.error);
    } finally {
      setBusy(false);
    }
  };

  const one = missing?.length === 1;
  return (
    <div ref={watchPresses} data-stands={`again ${missing ? 'without files' : ''}`} className="ml-6 flex flex-wrap items-center gap-2 pb-1 text-[0.8rem] text-muted-foreground">
      {(missing || error) && (
        <p role="status" className="m-0 min-w-0 [overflow-wrap:anywhere]">
          {missing
            ? `Nothing was sent: ${missing.join(', ')} ${one ? 'is' : 'are'} no longer available.${rest ? '' : ` Attach ${one ? 'it' : 'them'} to a new message.`}`
            : `Not sent: ${error}`}
        </p>
      )}
      {(!missing || rest) && (
        <Button type="button" variant="outline" size="small" className="max-sm:h-11" disabled={busy} onClick={() => void send(missing !== null)}>
          {busy ? 'Sending' : missing ? `Send without ${one ? 'it' : 'them'}` : 'Try again'}
        </Button>
      )}
    </div>
  );
}
