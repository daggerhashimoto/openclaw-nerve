import { memo } from 'react';
import { WordButton } from '@/components/ui/WordButton';
import type { ParkedItem } from '../buildBoard';
import { isDismissal, laterWords } from '../later';
import { Fold } from './Fold';

interface LaterFoldProps {
  items: readonly ParkedItem[];
  now: number;
  onBringBack: (key: string) => void;
}

/** What was set aside, with when it comes back, and what was dismissed. Neither is counted as waiting. */
export const LaterFold = memo(function LaterFold({ items, now, onBringBack }: LaterFoldProps) {
  if (items.length === 0) return null;
  const dismissed = items.filter(({ entry }) => isDismissal(entry)).length;
  const later = items.length - dismissed;
  const label = [later > 0 && `Later, ${later}`, dismissed > 0 && `Dismissed, ${dismissed}`].filter(Boolean).join(' · ');
  return (
    <Fold id="attention-later" testId="attention-later" label={label}>
      <ul>
        {items.map(({ item, entry }) => (
          <li key={item.key} data-testid="later-line" data-jump={`${item.source}:${item.sourceId}`} className="desk-line">
            <span className="desk-line-title">
              {item.title}
              {/* A question from a chat is titled with its agent, so the question follows */}
              {item.kind === 'ask' && item.detail.ask && item.detail.ask !== item.title && <span className="text-muted-foreground">: {item.detail.ask}</span>}
            </span>
            <span className="type-small whitespace-nowrap">{laterWords(entry, now)}</span>
            <WordButton aria-label={`Bring back ${item.title}`} onClick={() => onBringBack(item.key)}>Bring back</WordButton>
          </li>
        ))}
      </ul>
    </Fold>
  );
});
