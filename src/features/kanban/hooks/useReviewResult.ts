/**
 * What came out of a task that waits for a review. The rows of the board leave results out, so a card
 * asks for its own when it comes on screen. Each result is read once, for every view that shows it.
 */
import { useEffect, useState } from 'react';
import type { KanbanTask } from '../types';
import { taskRequests } from '../lib/taskRequests';
import { openingOf } from '../lib/taskState';

/** Results by task and by the time they came in. A few hundred are more than one evening has. */
const results = new Map<string, string>();
const underWay = new Map<string, Promise<string>>();
const MOST_RESULTS = 300;

type Reviewed = Pick<KanbanTask, 'id' | 'creationId' | 'resultAt' | 'result'>;

const keyOf = ({ id, creationId, resultAt }: Reviewed) => `${id}:${creationId ?? ''}:${resultAt}`;

function read(id: string, key: string): Promise<string> {
  const known = underWay.get(key);
  if (known) return known;
  const reading = taskRequests.read(id)
    .then((task) => {
      const text = openingOf(task.result ?? '');
      results.set(key, text);
      if (results.size > MOST_RESULTS) results.delete(results.keys().next().value ?? '');
      return text;
    })
    .finally(() => underWay.delete(key));
  underWay.set(key, reading);
  return reading;
}

/** How the result begins, empty when there is none to read, and null while it is on its way. */
export function useReviewResult(task: Reviewed, seen: boolean): string | null {
  const key = task.resultAt && !task.result ? keyOf(task) : null;
  const [here, setHere] = useState<{ key: string; text: string } | null>(null);
  const known = key === null ? openingOf(task.result ?? '') : results.get(key) ?? (here?.key === key ? here.text : null);
  const wanted = seen && known === null;
  useEffect(() => {
    if (!wanted || key === null) return;
    let gone = false;
    read(task.id, key).then(
      (text) => { if (!gone) setHere({ key, text }); },
      // Then the card says what it knows. The task's page tells why
      () => { if (!gone) setHere({ key, text: '' }); },
    );
    return () => { gone = true; };
  }, [wanted, key, task.id]);
  return known;
}

/** Forgets every result (tests). */
export function resetReviewResults(): void {
  results.clear();
  underWay.clear();
}
