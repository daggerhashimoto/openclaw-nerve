import { Diamond } from '@/components/ui/Diamond';
import { ToolButton } from '@/components/ui/ToolButton';
import { WordButton } from '@/components/ui/WordButton';
import type { InputAction } from '../intervention';
import type { Intervention } from '../useIntervention';
import { BoxRow } from './BoxRow';
import { waitingWords } from './waitingWords';

const LABEL: Record<InputAction, string> = { steer: 'Steer', now: 'Send now', dismiss: 'Dismiss' };
const DOES: Record<InputAction, string> = {
  steer: 'Add it to the reply in progress',
  now: 'Interrupts the wait, not background commands',
  dismiss: 'Take the line away',
};

const COULD_NOT_CHECK = 'Could not check pending inputs.';

/**
 * Messages sent while the agent works. Each waits here until the reply takes it, and is never shown
 * as sent before. An ordinary installation refuses them, and then there is nothing here.
 */
export function WaitingMessages({ value }: { value: Intervention }) {
  const { rows, notice, more, busy, actions, act, refresh, hideNotice } = value;
  if (!rows.length && !notice && !more) return null;
  const unsure = rows.some((row) => row.state === 'unknown' || row.locked) || notice === COULD_NOT_CHECK;
  return (
    <section aria-label="Your waiting messages">
      {rows.length > 0 && (
        <div className="box-waiting">
          {rows.map((row) => (
            <BoxRow
              key={row.id}
              size={48}
              stands={`message ${row.runId ?? row.id} ${actions(row).join(' ')}`}
              mark={<Diamond state="next" label="Waiting" />}
              actions={actions(row).map((action) => (
                <ToolButton key={action} label={LABEL[action]} word title={DOES[action]} className="text-heading" disabled={busy} onClick={() => act(row, action)} />
              ))}
            >
              <span className="waiting-text" title={row.preview}>{row.preview || 'Message'}</span>
              {row.attachments > 0 && <span className="type-small">{row.attachments} attached</span>}
              <span className="waiting-words type-small" role="status">{waitingWords(row)}</span>
            </BoxRow>
          ))}
        </div>
      )}
      {(notice || more || unsure) && (
        <BoxRow
          actions={(
            <>
              {more && <WordButton disabled={busy} onClick={more}>Older messages</WordButton>}
              {unsure && <WordButton disabled={busy} onClick={refresh}>Check status</WordButton>}
              {notice && !busy && <WordButton onClick={hideNotice}>Close</WordButton>}
            </>
          )}
        >
          {notice && <span role="status">{notice}</span>}
        </BoxRow>
      )}
    </section>
  );
}
