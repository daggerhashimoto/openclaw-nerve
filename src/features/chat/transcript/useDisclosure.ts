import { useState } from 'react';

/**
 * Whether something is open, and the press that turns it over.
 *
 * A search opens what holds its match for as long as it stands there: `reveal` names that visit. Moving on
 * folds it again, so nothing the operator opened or folded is lost. A press meanwhile makes it theirs.
 */
export function useDisclosure(openAtFirst: boolean, reveal: string | null = null): { open: boolean; toggle: () => void; show: () => void; touched: boolean } {
  const [own, setOwn] = useState<boolean | null>(null);
  const [handedOver, setHandedOver] = useState<string | null>(null);
  // Once the search has moved on, coming back opens it again
  if (handedOver !== null && handedOver !== reveal) setHandedOver(null);
  const revealed = reveal !== null && handedOver !== reveal;
  const open = revealed || (own ?? openAtFirst);
  return {
    open,
    touched: own !== null,
    show: () => setOwn(true),
    toggle: () => {
      setHandedOver(reveal);
      setOwn(!open);
    },
  };
}
