import { giveKeys } from '@/lib/freshPress';

/** Takes the keys to a command that was not read to its end yet. The next key comes from before it was in view. */
export function goToCommand(within: Element | null): void {
  const command = within?.querySelector<HTMLElement>('.command-text');
  command?.focus({ preventScroll: true });
  // Into the middle: at the lower edge the box at the foot of the Desk would stand over it
  command?.scrollIntoView?.({ block: 'center', behavior: 'instant' });
  giveKeys(command);
}
