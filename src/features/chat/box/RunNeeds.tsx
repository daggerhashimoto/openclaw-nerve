import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ToolButton } from '@/components/ui/ToolButton';
import { useLeave } from '@/hooks/useLeave';
import { failureNote, failureTitle } from './failureWords';
import { NeedFrame } from './NeedFrame';
import type { Press, RunFailure, TaskReview } from './needs';

/** A press that can be refused, with the reason to show. */
function usePress(press: Press | undefined, previous?: string) {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(previous ? `Not sent: ${previous}` : null);
  const go = async () => {
    if (!press || busy) return;
    setBusy(true);
    setRefused(null);
    try {
      setRefused(await press());
    } finally {
      setBusy(false);
    }
  };
  return { busy, refused, go: () => { void go(); } };
}

function useMinute(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 20_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** The last run failed: which and when, what happens next, another try, and a way to be done with it. */
export function FailedNeed({ failure, disconnected = false, onLeave }: { failure: RunFailure; disconnected?: boolean; onLeave: () => void }) {
  const now = useMinute();
  const { retry } = failure;
  const press: Press | undefined = retry ? async () => {
    const result = await retry.send();
    if (result.ok) return null;
    if ('missing' in result) {
      return `Nothing was sent: ${result.missing.join(', ')} ${result.missing.length === 1 ? 'is' : 'are'} no longer available. Reattach the missing files in a new message.`;
    }
    return `Not sent: ${result.error}`;
  } : failure.again?.press;
  const { busy, refused, go } = usePress(disconnected ? undefined : press, retry?.refused);
  const unavailable = disconnected ? 'Reconnect to retry.' : !retry ? 'This tab can’t verify the original message for this run.' : undefined;
  const title = failureTitle(failure, now);
  const note = failureNote(failure, now);
  const root = useRef<HTMLElement>(null);
  useLeave(root, onLeave);
  return (
    <NeedFrame
      ref={root}
      state="error"
      title={title}
      aria-label={title}
      data-stands={`failed ${failure.key ?? `${failure.what} ${failure.at}`} ${disconnected ? 'offline' : ''}`}
      className="is-short"
      aside={retry !== undefined && (
        <Button
          size="small" variant={unavailable ? 'outline' : 'main'} disabled={Boolean(unavailable)} busy={busy}
          title={unavailable ?? 'Send the original message again, with its files. Your draft stays here.'}
          aria-description={unavailable} onClick={go}
        >Retry</Button>
      )}
      beside={failure.dismiss && <ToolButton icon={X} label="Dismiss" title="Dismiss: this failure was seen" onClick={failure.dismiss} />}
    >
      {(note || refused || failure.see || failure.again) && (
        <div className="ok-foot">
          <div className="ok-facts">
            {note && <p title={failure.reason}>{note}</p>}
            {refused && <p role="alert" className="type-small text-red-text">{refused}</p>}
          </div>
          <div className="ok-buttons">
            {failure.see && <Button onClick={failure.see.press}>{failure.see.label}</Button>}
            {failure.again && <Button variant={disconnected ? 'outline' : 'main'} disabled={disconnected} aria-label="Run now" busy={busy} onClick={go}>{failure.again.label}</Button>}
          </div>
        </div>
      )}
    </NeedFrame>
  );
}

/** The result of a task waits for the operator. What to change is written in the field below. */
export function ReviewNeed({ review }: { review: TaskReview }) {
  return (
    <NeedFrame state="operator" title="Ready for your review" aria-label="Ready for your review" data-stands={`review ${review.id}`} className="is-short">
      <div className="ok-foot">
        <div className="ok-facts"><p>{review.words}</p></div>
        <div className="ok-buttons"><Button variant="main" onClick={review.approve}>Approve</Button></div>
      </div>
    </NeedFrame>
  );
}
