import { formatClock } from '@/lib/timeWords';
import { receiptText, type HandledReceipt } from '../deferredActions';
import { ACTION_COPY } from '../useAttentionActions';
import { Fold } from './Fold';

/** What was done from the Desk on this visit, the latest first, and what did not go through. */
export function SentFold({ receipts }: { receipts: readonly HandledReceipt[] }) {
  if (receipts.length === 0) return null;
  const failed = receipts.filter(({ outcome }) => outcome === 'failed').length;
  return (
    <Fold id="attention-handled" testId="attention-handled" label={`Sent from here, ${receipts.length}${failed > 0 ? `, ${failed} failed` : ''}`}>
      <ul>
        {receipts.map((receipt) => (
          // One group can hand back several results under one id: the item tells them apart
          <li key={`${receipt.id}:${receipt.key}`} data-testid="handled-receipt" className="desk-line">
            <span className="desk-line-time type-mono">{formatClock(receipt.at)}</span>
            {receipt.outcome === 'done'
              ? <span className="desk-line-title">{receipt.text ?? receiptText(receipt.action, receipt.title)}</span>
              : (
                <span className="desk-line-title is-whole">
                  <span className="text-red-text">{`Could not ${ACTION_COPY[receipt.action].verb} ‘${receipt.title}’`}</span>
                  {receipt.error && <span className="type-small">{` ${receipt.error.replace(/^Could not [^:]+: /, '')}`}</span>}
                </span>
              )}
          </li>
        ))}
      </ul>
    </Fold>
  );
}
