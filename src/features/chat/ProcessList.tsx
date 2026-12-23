import { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ToolButton } from '@/components/ui/ToolButton';
import { validId } from './intervention';
import type { Intervention } from './useIntervention';

type Target = NonNullable<Intervention['processes']>;

interface Process {
  processId: string;
  instanceId: string;
  name: string;
  status: string;
  canStop: boolean;
}

interface Listing {
  processes: Process[];
  /** True when the gateway left some out, false when these are all, undefined when it did not say. */
  truncated?: boolean;
}

/** Calls of a run come in quick succession, and any of them can start a process: read once they pause. */
const SETTLE_MS = 500;
/** How often the list is read again while something in it runs. */
const READ_AGAIN_MS = 20_000;

/** The processes of one chat, or null when the answer is not about the session on screen. */
async function listProcesses(target: Target): Promise<Listing | null> {
  const read = await target.rpc('sessions.processes.list', { key: target.key }) as {
    sessionId?: string; processes?: Process[]; truncated?: boolean;
  };
  if (read?.sessionId !== target.sessionId || !Array.isArray(read.processes) ||
    !read.processes.every(row => validId(row?.processId) && validId(row.instanceId) &&
      typeof row.name === 'string' && ['running', 'completed', 'failed', 'killed'].includes(row.status))) return null;
  return { processes: read.processes, truncated: read.truncated };
}

interface ProcessListProps {
  target: Target;
  /** Changes when a run began, went on or ended: that is when processes come and go. */
  moment?: string;
}

/** A button with the number of commands that run in the background of this chat. Without any there is none. */
export function ProcessList({ target, moment }: ProcessListProps) {
  const [running, setRunning] = useState({ of: target.key, count: 0 });
  // Another revision means other access or another session: a list from before must not stay open
  const [openAt, setOpenAt] = useState<string | null>(null);
  const open = openAt === target.revision;
  const latest = useRef(target);
  useEffect(() => { latest.current = target; });

  const { key, revision } = target;
  const listed = useCallback(({ processes }: Listing) => {
    setRunning({ of: key, count: processes.filter((row) => row.status === 'running').length });
  }, [key]);
  const shown = running.of === key ? running.count : 0;

  // Nobody asked for this read, so a failure says nothing: the number stays as it was
  useEffect(() => {
    if (open) return;
    let gone = false;
    const read = async () => {
      try {
        const listing = await listProcesses(latest.current);
        if (listing && !gone) listed(listing);
      } catch { /* the next read may succeed */ }
    };
    const soon = setTimeout(() => void read(), SETTLE_MS);
    const again = shown > 0 ? setInterval(() => { if (!document.hidden) void read(); }, READ_AGAIN_MS) : undefined;
    return () => {
      gone = true;
      clearTimeout(soon);
      clearInterval(again);
    };
  }, [open, listed, revision, moment, shown]);

  if (shown === 0 && !open) return null;
  return (
    <>
      <ToolButton icon={Terminal} word={shown} label={`${shown} background ${shown === 1 ? 'process' : 'processes'}`} title="Background processes" onClick={() => setOpenAt(revision)} />
      {open && <ProcessDialog key={revision} target={target} onListed={listed} onClose={() => setOpenAt(null)} />}
    </>
  );
}

function ProcessDialog({ target, onListed, onClose }: { target: Target; onListed: (listing: Listing) => void; onClose: () => void }) {
  const [rows, setRows] = useState<Process[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [confirm, setConfirm] = useState<Process>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const submitted = useRef(new Set<string>());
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
      const listing = await listProcesses(target);
      if (!target.current() || ticket !== seq.current) return;
      if (!listing) {
        setMessage('Process list changed or unavailable. Refresh the conversation.');
        return;
      }
      setRows(listing.processes);
      setTruncated(listing.truncated === true);
      onListed(listing);
      if (!listing.processes.length && listing.truncated === false) setMessage(`${notice} No background processes.`.trim());
    } catch {
      if (target.current() && ticket === seq.current) setMessage('Cannot read background processes. Check access and refresh.');
    } finally {
      if (target.current() && ticket === seq.current) setBusy(false);
    }
  }
  const loadOnce = useRef(load);
  useEffect(() => {
    const tickets = seq;
    void loadOnce.current();
    return () => { tickets.current += 1; };
  }, []);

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

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-h-[80dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Background processes</DialogTitle>
          <DialogDescription>Stopping a reply does not stop these commands. Stop only the process you select.</DialogDescription>
        </DialogHeader>
        {rows.length > 0 && (
          <ul className="process-list">
            {rows.map((row) => {
              const label = `${row.name || 'Command'} (${row.processId})`;
              const stops = target.canStop && row.canStop === true && row.status === 'running' && !submitted.current.has(row.instanceId);
              return (
                <li key={row.instanceId}>
                  <div className="process-name">
                    <p className="type-mono text-heading">{row.name || 'Command'}</p>
                    <p className="type-small">{row.processId}, {row.status}</p>
                  </div>
                  {stops && confirm === row && (
                    <div role="group" aria-label={`Stop ${label}?`} className="process-confirm">
                      <span className="type-small">Stop this process?</span>
                      <Button size="row" ref={cancelRef} onClick={() => { returnTo.current = row.instanceId; setConfirm(undefined); }}>Cancel</Button>
                      <Button size="row" variant="danger" aria-label={`Confirm stop of ${label}`} onClick={() => void stop(row)}>Confirm stop</Button>
                    </div>
                  )}
                  {stops && confirm !== row && (
                    <Button size="row" aria-label={`Stop process ${label}`} disabled={busy} onClick={() => setConfirm(row)}
                      ref={(element) => { if (element) stopButtons.current.set(row.instanceId, element); else stopButtons.current.delete(row.instanceId); }}>
                      Stop process
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {truncated && <p className="type-small">Partial list. Other processes may be running.</p>}
        <div className="process-foot">
          <p role="status" className="type-small">{busy ? 'Checking processes…' : message}</p>
          <Button size="row" disabled={busy} onClick={() => void load()}>Refresh</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
