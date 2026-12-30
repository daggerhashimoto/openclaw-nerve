import { useEffect, useRef, useState } from 'react';
import { canonicalTool, explainToolUse } from '@/utils/explainToolUse';
import { subjectOf, type WorkStep } from './steps';

/** The least time one text stays up, so a burst of quick calls can still be read. */
const HOLD_MS = 700;
/** A script can run to pages; the tooltip shows its start. */
const TOOLTIP_LIMIT = 300;

/** The call whose words are up. Each stays for HOLD_MS, and a burst skips to its latest call. */
function useSteadyCall(due: WorkStep | undefined): WorkStep | undefined {
  const [shown, setShown] = useState(due);
  const shownAt = useRef(0);
  const latest = useRef(due);
  const dueKey = due?.key;
  const shownKey = shown?.key;
  useEffect(() => { latest.current = due; });
  useEffect(() => { shownAt.current = Date.now(); }, [shownKey]);
  useEffect(() => {
    if (dueKey === shownKey) return;
    const timer = setTimeout(() => setShown(latest.current), Math.max(0, HOLD_MS - (Date.now() - shownAt.current)));
    return () => clearTimeout(timer);
  }, [dueKey, shownKey]);
  return shown;
}

/** Beside the current step of a plan: what the tool in use works on, and how many more are out. */
export function ToolInUse({ calls }: { calls: readonly WorkStep[] }) {
  const call = useSteadyCall(calls.at(-1));
  if (!call) return null;
  const isExec = Boolean(call.call && canonicalTool(call.call.name) === 'exec');
  const label = isExec
    ? explainToolUse(call.call!.name, call.call!.input)
    : (subjectOf(call) || call.live?.explanation || call.preview);
  // A script and the call it is making are one thing
  const others = calls.filter((one) => !calls.some((child) => child.live?.parentId === one.callId)).length - 1;
  return (
    <span aria-live="polite" aria-atomic="true">
      <span className={isExec ? 'type-small' : 'step-subject'} title={call.preview.length > TOOLTIP_LIMIT ? `${call.preview.slice(0, TOOLTIP_LIMIT)}…` : call.preview}>{label}</span>
      {others > 0 && <span className="type-small"> and {others} more</span>}
    </span>
  );
}
