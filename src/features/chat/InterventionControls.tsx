import type { InputAction } from './intervention';
import type { Intervention } from './useIntervention';

const button = 'inline-flex items-center justify-center gap-1 min-h-11 min-w-11 sm:min-h-7 sm:min-w-0 rounded-[3px] border border-border px-2 text-[0.8rem] font-medium text-foreground hover:bg-raised disabled:opacity-50';
const label: Record<InputAction, string> = { steer: 'Steer', now: 'Send now', dismiss: 'Dismiss' };
const states = { queued: 'Queued', waiting: 'Pending', cancelled: 'Cancelled', revoked: 'Cancelled · access changed', unknown: 'Unconfirmed' };

export function InputQueue({ value }: { value: Intervention }) {
  if (!value.rows.length && !value.notice && !value.more) return null;
  return (
    <section aria-label="Your pending inputs" className="max-h-[25dvh] shrink-0 overflow-y-auto border-t border-border bg-background px-3 py-1 text-[0.8rem]">
      {value.rows.map(row => (
        <div key={row.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1">
          <div className="min-w-0 flex-[1_1_13rem]">
            <div className="flex items-baseline gap-2">
              <strong className="shrink-0 text-live-text">{states[row.state]}</strong>
              <span className="truncate" title={row.preview}>{row.preview || 'Message'}</span>
              {!!row.attachments && <span className="shrink-0 text-muted-foreground">{row.attachments} attached</span>}
            </div>
            <p className="break-words text-muted-foreground" role="status">
              {row.note || row.reason || (row.now === 'blocked'
                ? row.tools.length ? 'Waiting for ' + row.tools.join(', ') + ' to finish safely.' : 'This runtime cannot interrupt the wait.'
                : row.now === 'available' ? 'Send now interrupts the wait, not background commands.'
                : row.state === 'queued' ? value.actions(row).includes('steer')
                  ? 'Waits for a later turn. Steer asks the current reply to take it.' : 'Waiting for a later turn.'
                : row.state === 'revoked' ? 'Recovered for you only. Not sent again.' : null)}
            </p>
          </div>
          {value.actions(row).map(action => <button type="button" key={action} className={button}
            disabled={value.busy} onClick={() => value.act(row, action)}>{label[action]}</button>)}
        </div>
      ))}
      <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
        {value.notice && <span role="status">{value.notice}</span>}
        {value.notice && !value.busy && <button type="button" className="min-h-11 underline sm:min-h-6" onClick={value.hideNotice}>Close</button>}
        {value.more && <button type="button" className={button} onClick={value.more} disabled={value.busy}>Older inputs</button>}
        {(value.rows.length > 0 || value.notice === 'Could not check pending inputs.') && <button type="button" className="min-h-11 underline sm:min-h-6" disabled={value.busy} onClick={value.refresh}>Check status</button>}
      </div>
    </section>
  );
}
