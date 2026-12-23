import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { failureNote, failureTitle } from './failureWords';
import { NeedFrame, type BoxAgent } from './NeedFrame';
import type { Press, RunFailure, TaskReview } from './needs';

/** A press that can be refused, with the reason to show. */
function usePress(press: Press | undefined) {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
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

/** The last run failed: which and when, what happens next, and another try. */
export function FailedNeed({ agent, failure }: { agent: BoxAgent; failure: RunFailure }) {
  const now = useMinute();
  const { busy, refused, go } = usePress(failure.again?.press);
  const title = failureTitle(failure, now);
  return (
    <NeedFrame agent={agent} state="error" title={title} aria-label={title} className="is-short">
      <div className="ok-foot">
        <div className="ok-facts">
          <p title={failure.reason}>{failureNote(failure, now)}</p>
          {refused && <p role="alert" className="type-small text-red-text">{refused}</p>}
        </div>
        <div className="ok-buttons">
          {failure.see && <Button onClick={failure.see.press}>{failure.see.label}</Button>}
          {failure.again && <Button variant="main" busy={busy} onClick={go}>{failure.again.label}</Button>}
        </div>
      </div>
    </NeedFrame>
  );
}

/** The result of a task waits for the operator. What to change is written in the field below. */
export function ReviewNeed({ agent, review }: { agent: BoxAgent; review: TaskReview }) {
  const { busy, refused, go } = usePress(review.approve);
  return (
    <NeedFrame agent={agent} state="operator" title="Ready for your review" aria-label="Ready for your review" className="is-short">
      <div className="ok-foot">
        <div className="ok-facts">
          <p>{review.words}</p>
          {refused && <p role="alert" className="type-small text-red-text">{refused}</p>}
        </div>
        <div className="ok-buttons"><Button variant="main" busy={busy} onClick={go}>Approve</Button></div>
      </div>
    </NeedFrame>
  );
}
