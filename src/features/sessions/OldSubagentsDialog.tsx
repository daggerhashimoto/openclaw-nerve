import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Choice } from '@/components/ui/Choice';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { InlineSelect } from '@/components/ui/InlineSelect';
import { Meter } from '@/components/ui/Meter';
import type { DeleteSessionsOpts, DeleteSessionsResult } from '@/contexts/SessionContext';
import { timeInWords } from '@/lib/timeWords';
import { getSessionKey, type Session } from '@/types';
import { lastUsed, stayWords, SUBAGENT_AGES, type OldSubagents, type SubagentAge } from './oldSubagents';

const EVERYONE = '';

export interface OldSubagentsDialogProps {
  /** Whose are asked for first; null for everybody's. */
  agentId: string | null;
  agents: readonly { id: string; name: string }[];
  /** What can go now, for an agent and an age. */
  find: (agentId: string | null, age: SubagentAge) => OldSubagents;
  nameOf: (session: Session) => string;
  onDelete: (keys: readonly string[], opts: DeleteSessionsOpts) => Promise<DeleteSessionsResult>;
  onClose: () => void;
  onCloseAutoFocus?: (event: Event) => void;
}

const chats = (count: number) => `${count} ${count === 1 ? 'chat' : 'chats'}`;

/** Deletes the old subagents of an agent, or of all of them, together. */
export function OldSubagentsDialog({ agentId, agents, find, nameOf, onDelete, onClose, onCloseAutoFocus }: OldSubagentsDialogProps) {
  const [who, setWho] = useState(agentId ?? EVERYONE);
  const [age, setAge] = useState<SubagentAge>(() => (find(agentId, 'day').go.length > 0 ? 'day' : 'hour'));
  const [now] = useState(() => Date.now());
  const [run, setRun] = useState<{ done: number; of: number; stopping?: boolean } | null>(null);
  const [outcome, setOutcome] = useState<{ words: string; failed: { name: string; reason: string }[] } | null>(null);
  const stop = useRef<AbortController | null>(null);
  // The window can go with the page while it works: what was not begun then is left alone
  useEffect(() => () => stop.current?.abort(), []);

  const { go, stay } = find(who || null, age);
  const stays = stayWords(stay);
  const settled = run === null;

  const start = async () => {
    if (run || go.length === 0) return;
    const names = new Map(go.map((session) => [getSessionKey(session), nameOf(session)]));
    const controller = new AbortController();
    stop.current = controller;
    setOutcome(null);
    setRun({ done: 0, of: go.length });
    try {
      const { deleted, failed, isCut } = await onDelete([...names.keys()], {
        signal: controller.signal,
        onProgress: (done) => setRun((before) => before && { ...before, done }),
      });
      if (failed.length === 0 && !isCut && !controller.signal.aborted) {
        onClose();
        return;
      }
      setOutcome({
        words: `${chats(deleted)} deleted.${isCut ? ' Then the connection was lost.' : controller.signal.aborted ? ' Then it was stopped.' : ''}${failed.length > 0 ? ` ${chats(failed.length)} stayed:` : ''}`,
        failed: failed.map(({ key, reason }) => ({ name: names.get(key) ?? key, reason })),
      });
    } catch (err) {
      setOutcome({ words: err instanceof Error ? err.message : String(err), failed: [] });
    } finally {
      stop.current = null;
      setRun(null);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && settled) onClose(); }}>
      <DialogContent className="max-w-md" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>Delete old subagents</DialogTitle>
          <DialogDescription>Their chats are deleted for good, and their transcripts go to the archive of OpenClaw.</DialogDescription>
        </DialogHeader>

        <div className="border-y border-border py-[0.8rem] flex flex-col gap-[0.8rem]">
          <div className="flex flex-wrap items-center justify-between gap-[0.5333rem]">
            <span className="type-text text-heading">Agent</span>
            <InlineSelect
              ariaLabel="Whose subagents"
              value={who}
              onChange={setWho}
              disabled={!settled}
              options={[{ value: EVERYONE, label: 'Every agent' }, ...agents.map(({ id, name }) => ({ value: id, label: name }))]}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-[0.5333rem]">
            <span className="type-text text-heading">Not used for</span>
            <Choice label="Not used for" value={age} onChange={setAge} options={SUBAGENT_AGES} disabled={!settled} />
          </div>
        </div>

        {run ? (
          <div role="status" className="flex flex-col gap-[0.5333rem]">
            <p className="type-text">{run.stopping ? 'Stopping after this one' : `Deleting ${Math.min(run.done + 1, run.of)} of ${run.of}`}</p>
            <Meter percent={(run.done / run.of) * 100} />
          </div>
        ) : (
          <div className="flex flex-col gap-[0.5333rem]">
            <p role="status" className="type-text">{go.length === 0 ? 'There is nothing to delete.' : `${chats(go.length)} will be deleted.`}{stays && ` ${stays}`}</p>
            {go.length > 0 && (
              <ul aria-label="Will be deleted" tabIndex={0} className="old-subagents">
                {[...go].sort((a, b) => (lastUsed(b) ?? 0) - (lastUsed(a) ?? 0)).map((session) => {
                  const used = lastUsed(session);
                  return (
                    <li key={getSessionKey(session)}>
                      <span className="truncate" title={getSessionKey(session)}>{nameOf(session)}</span>
                      {used !== undefined && <span className="type-small">{timeInWords(used, now)}</span>}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {outcome && (
          <div role="alert" className="type-small text-red-text break-words">
            <p>{outcome.words}</p>
            {outcome.failed.length > 0 && (
              <div tabIndex={0} role="group" aria-label="What stayed" className="max-h-[8rem] overflow-y-auto">
                {outcome.failed.map(({ name, reason }, index) => <p key={index}>{name}: {reason}</p>)}
              </div>
            )}
          </div>
        )}

        <DialogFooter className="gap-2">
          {run ? (
            <Button disabled={run.stopping} onClick={() => { stop.current?.abort(); setRun({ ...run, stopping: true }); }}>Stop</Button>
          ) : (
            <>
              <Button onClick={onClose}>{outcome ? 'Close' : 'Cancel'}</Button>
              <Button variant="danger" disabled={go.length === 0} onClick={() => { void start(); }}>{go.length === 0 ? 'Delete' : `Delete ${chats(go.length)}`}</Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
