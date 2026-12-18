import { useEffect, useRef, useState } from 'react';
import { Terminal } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { validId, type InputAction } from './intervention';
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

interface Process {
  processId: string;
  instanceId: string;
  name: string;
  status: string;
  canStop: boolean;
}

export function ProcessList({ target }: { target: NonNullable<Intervention['processes']> }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Process[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [confirm, setConfirm] = useState<Process>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const submitted = useRef(new Set<string>());
  useEffect(() => () => { ++seq.current; }, []);
  // Keyboard and screen reader users land in the confirmation, and back on its Stop after Cancel.
  const cancelRef = useRef<HTMLButtonElement>(null);
  const stopButtons = useRef(new Map<string, HTMLButtonElement>());
  const returnTo = useRef<string>(undefined);
  useEffect(() => {
    if (confirm) cancelRef.current?.focus();
    else if (returnTo.current) stopButtons.current.get(returnTo.current)?.focus();
    returnTo.current = undefined;
  }, [confirm]);

  async function load(notice = '') {
    if (!target.current()) return;
    const ticket = ++seq.current;
    setBusy(true);
    setMessage(notice);
    setConfirm(undefined);
    setRows([]);
    setTruncated(false);
    try {
      const read = await target.rpc('sessions.processes.list', { key: target.key }) as {
        sessionId?: string; processes?: Process[]; truncated?: boolean;
      };
      if (!target.current() || ticket !== seq.current) return;
      if (read?.sessionId !== target.sessionId || !Array.isArray(read.processes) ||
        !read.processes.every(row => validId(row?.processId) && validId(row.instanceId) &&
          typeof row.name === 'string' && ['running', 'completed', 'failed', 'killed'].includes(row.status))) {
        setMessage('Process list changed or unavailable. Refresh the conversation.');
        return;
      }
      setRows(read.processes);
      setTruncated(read.truncated === true);
      if (!read.processes.length && read.truncated === false) setMessage(notice + ' No background processes.');
    } catch {
      if (target.current() && ticket === seq.current) setMessage('Cannot read background processes. Check access and refresh.');
    } finally {
      if (target.current() && ticket === seq.current) setBusy(false);
    }
  }

  async function stop(row: Process) {
    if (!target.current() || busy || !target.canStop || row !== confirm || !rows.includes(row) ||
      row.status !== 'running' || row.canStop !== true || submitted.current.has(row.instanceId)) return;
    submitted.current.add(row.instanceId);
    const ticket = ++seq.current;
    setConfirm(undefined);
    setBusy(true);
    try {
      const answer = await target.rpc('sessions.processes.stop', {
        key: target.key, sessionId: target.sessionId, processId: row.processId, instanceId: row.instanceId,
      }) as { requested?: boolean };
      // Not confirmed: a fresh list may offer it again, with a new confirmation.
      if (answer?.requested !== true) submitted.current.delete(row.instanceId);
      if (ticket !== seq.current || !target.current()) return;
      await load(answer?.requested === true ? 'Stop requested.' : 'Stop not confirmed.');
    } catch {
      submitted.current.delete(row.instanceId);
      if (ticket !== seq.current || !target.current()) return;
      setRows([]);
      setMessage('Stop not confirmed. Refresh to check the process.');
      setBusy(false);
    }
  }

  return <>
    <button type="button" title="Background processes" aria-label="Background processes" className={button}
      onClick={() => { setOpen(true); void load(); }}><Terminal size={14} aria-hidden="true" /><span className="hidden @min-[50rem]:inline">Processes</span></button>
    <Dialog open={open} onOpenChange={next => {
      setOpen(next);
      if (!next) { ++seq.current; setConfirm(undefined); setRows([]); }
    }}>
      <DialogContent className="max-h-[80dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Background processes</DialogTitle>
          <DialogDescription>Stopping a reply does not stop these commands. Stop only the process you select.</DialogDescription>
        </DialogHeader>
        <ul className="min-w-0 divide-y divide-border">
          {rows.map(row => { const label = `${row.name || 'Command'} (${row.processId})`; return <li key={row.instanceId} className="flex flex-wrap items-center gap-2 py-2 text-sm">
            <div className="min-w-0 flex-[1_1_12rem] break-all">
              <p>{row.name || 'Command'}</p>
              <p className="font-mono text-xs text-muted-foreground">{row.processId} · {row.status}</p>
            </div>
            {target.canStop && row.canStop === true && row.status === 'running' && !submitted.current.has(row.instanceId) &&
              (confirm === row ? <div role="group" aria-label={`Stop ${label}?`} className="flex flex-wrap items-center gap-2">
                <span>Stop this process?</span>
                <button type="button" ref={cancelRef} className={button}
                  onClick={() => { returnTo.current = row.instanceId; setConfirm(undefined); }}>Cancel</button>
                <button type="button" aria-label={`Confirm stop of ${label}`} className={button + ' text-destructive'}
                  onClick={() => void stop(row)}>Confirm stop</button>
              </div> : <button type="button" aria-label={`Stop process ${label}`} className={button} disabled={busy}
                ref={element => { if (element) stopButtons.current.set(row.instanceId, element); else stopButtons.current.delete(row.instanceId); }}
                onClick={() => setConfirm(row)}>Stop process</button>)}
          </li>; })}
        </ul>
        {truncated && <p className="text-sm text-muted-foreground">Partial list. Other processes may be running.</p>}
        <p role="status" className="text-sm">{busy ? 'Checking processes…' : message}</p>
        <button type="button" className={button} disabled={busy} onClick={() => void load()}>Refresh</button>
      </DialogContent>
    </Dialog>
  </>;
}
