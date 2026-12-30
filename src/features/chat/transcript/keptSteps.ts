/**
 * What the operator opened, and where they stand, in the work of one reply.
 *
 * The steps move while somebody reads them: a call gets its row, reads fold into one line, a plan takes the
 * steps in, the run ends. React then draws a step anew in its new place, and a step that kept its own state
 * would shut and lose the keyboard. So the work keeps both, by the name each step has as long as it is on
 * screen (`namesOf`).
 */

import { createContext, useContext, useLayoutEffect, useRef, useState, type FocusEvent, type MouseEvent } from 'react';
import { useDisclosure } from './useDisclosure';
import type { WorkStep } from './steps';

interface KeptSteps {
  nameOf: (step: WorkStep) => string;
  /** Whether it was opened. Undefined when nobody touched it. */
  wasOpen: (name: string) => boolean | undefined;
  /** The step or fold the keyboard stands on. */
  focused: string | null;
  keep: (name: string, open: boolean) => void;
}

export const KeptStepsContext = createContext<KeptSteps>({
  nameOf: (step) => step.key, wasOpen: () => undefined, focused: null, keep: () => {},
});

export const useStepNames = () => useContext(KeptStepsContext).nameOf;

/** The step or fold something on the page belongs to. */
function nameAt(target: Element): { name: string; row: Element } | null {
  const row = target.closest('.turn-step') ?? target;
  const name = (target.closest<HTMLElement>('[data-step-name]') ?? row.querySelector<HTMLElement>('[data-step-name]'))?.dataset.stepName;
  return name === undefined ? null : { name, row };
}

/** Where the keyboard goes when what it stood on is gone: to the same step, to the first of a fold that came apart, or to the line. */
function placeFor(name: string, work: Element): HTMLElement | undefined {
  const places = [...work.querySelectorAll<HTMLElement>('button[data-step-name]')];
  const named = (wanted: string) => places.find((place) => place.dataset.stepName === wanted);
  return named(name) ?? named(name.replace(/^group-/, '')) ?? work.querySelector<HTMLElement>('.work-press') ?? places[0];
}

/** For the work: what it gives its steps, what listens around them, and which of them have to stay where they are. */
export function useKeptSteps(names: ReadonlyMap<WorkStep, string>) {
  const [opened, setOpened] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [held, setHeld] = useState<ReadonlySet<string>>(() => new Set());
  const [focused, setFocused] = useState<string | null>(null);
  const place = useRef<{ element: Element; name: string; work: Element } | null>(null);

  const hold = (target: Element) => {
    const at = nameAt(target);
    if (!at) return null;
    setFocused(at.name);
    // Inside a fold a step moves with it; one that stands by itself stays
    if (!at.row.parentElement?.closest('.turn-step, .work-earlier')) setHeld((all) => (all.has(at.name) ? all : new Set(all).add(at.name)));
    return at.name;
  };

  // The browser drops the keyboard with the element it stood on, and tells nobody
  useLayoutEffect(() => {
    const from = place.current;
    if (!from || from.element.isConnected) return;
    place.current = null;
    const { activeElement, body } = document;
    if (activeElement === null || activeElement === body) placeFor(from.name, from.work)?.focus({ preventScroll: true });
  });

  const nameOf = (step: WorkStep) => names.get(step) ?? step.key;
  const kept: KeptSteps = {
    nameOf, focused,
    wasOpen: (name) => opened.get(name),
    keep: (name, open) => setOpened((all) => new Map(all).set(name, open)),
  };
  return {
    kept, nameOf,
    isHeld: (name: string) => held.has(name),
    /** For the element around the steps. */
    watch: {
      onFocus: ({ target, currentTarget }: FocusEvent) => {
        const name = hold(target);
        const work = currentTarget.closest('[data-work]') ?? currentTarget.parentElement;
        place.current = name !== null && work ? { element: target, name, work } : null;
      },
      onBlur: ({ target }: FocusEvent) => {
        // Another window took the focus: the step still has it in this one
        if (document.activeElement === target) return;
        place.current = null;
        setFocused(null);
      },
      // A press does not give a button the focus in every browser
      onClick: ({ target }: MouseEvent) => {
        if (target instanceof Element && target.closest('button, a')) hold(target);
      },
    },
  };
}

/** Whether a step is open, also after it moved. */
export function useStepDisclosure(name: string, reveal: string | null) {
  const { wasOpen, keep } = useContext(KeptStepsContext);
  const { open, toggle } = useDisclosure(wasOpen(name) ?? false, reveal);
  return { open, toggle: () => { toggle(); keep(name, !open); } };
}

/** The same for what holds other steps. It opens when a step moves into it that is open, or that the keyboard stands on. */
export function useFoldDisclosure(name: string, steps: readonly WorkStep[], reveal: string | null) {
  const { nameOf, wasOpen, keep, focused } = useContext(KeptStepsContext);
  const inUse = steps.map(nameOf).filter((one) => wasOpen(one) === true || one === focused);
  // A fold the operator shut stays shut where it is drawn anew, whatever is open inside
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set(wasOpen(name) === false ? inUse.filter((one) => one !== focused) : []));
  const { open, toggle, show } = useDisclosure(wasOpen(name) ?? false, reveal);
  const news = inUse.filter((one) => !seen.has(one));
  if (news.length > 0) {
    setSeen(new Set([...seen, ...news]));
    show();
  }
  return { open, toggle: () => { toggle(); keep(name, !open); } };
}
