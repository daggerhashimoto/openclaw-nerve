import { Keycap } from '@/components/ui/Keycap';

/** The key that does the same, after the words of an action, while the keyboard is on its item. */
export function KeyHint({ show, k }: { show: boolean; k: string | null | undefined }) {
  if (!show || !k) return null;
  return <span data-testid="key-hint" className="desk-key-hint"><Keycap>{k}</Keycap></span>;
}
