/**
 * The models this page has seen in any catalog it loaded, by `provider/model` ref, so a surface that
 * only has a ref (a cron's saved model, say) can name it without loading a catalog of its own.
 */

import { useSyncExternalStore } from 'react';
import type { ModelLabelSource } from './modelLabels';

export interface KnownModel extends ModelLabelSource {
  /** The effort levels it offers, lowest first; absent when the catalog did not say. */
  levels?: readonly string[];
}

let known: ReadonlyMap<string, KnownModel> = new Map();
const listeners = new Set<() => void>();

const same = (a: KnownModel | undefined, b: KnownModel) => JSON.stringify(a) === JSON.stringify(b);

/** Take in a catalog. Models it leaves out stay known: another agent's catalog may have them. */
export function learnModels(models: readonly KnownModel[]): void {
  const news = models.filter((model) => !same(known.get(model.id), model));
  if (news.length === 0) return;
  known = new Map([...known, ...news.map((model) => [model.id, model] as const)]);
  for (const listener of listeners) listener();
}

export function useKnownModel(ref: string | null): KnownModel | undefined {
  const read = () => (ref === null ? undefined : known.get(ref));
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, read, read);
}
