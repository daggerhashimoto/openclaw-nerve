import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { AgentKeyButton, KeyWordButton } from '@/components/ui/AgentKey';
import { Button } from '@/components/ui/button';
import { ChipButton } from '@/components/ui/Chip';
import { ToolButton } from '@/components/ui/ToolButton';
import type { KnownAgent } from '@/features/sessions/useAgents';
import { useChanges } from '@/features/workspace/panel';
import { assigneeValue, canHoldTasks } from './lib/people';
import { reasonWords } from './lib/moves';
import type { CreateTaskPayload } from './lib/taskRequests';
import './board.css';

const LONGEST_TITLE = 500;

interface Draft {
  title: string;
  /** An assignee as a task keeps it, or nothing for nobody. */
  who: string;
  high: boolean;
}

// What was typed stays for the next look, until it was added or cancelled
let kept: Draft | null = null;

interface NewTaskCardProps {
  agents: readonly KnownAgent[];
  /** The agent whose chat is open is picked at first. */
  agentId?: string | null;
  /** Creates the task. When it fails, the reason is shown here and the words stay. */
  onAdd: (task: Omit<CreateTaskPayload, 'status'>) => Promise<void>;
  onClose: () => void;
}

/** A new task starts as a card on top of To do: a title, who does it, and whether it is urgent. */
export function NewTaskCard({ agents, agentId, onAdd, onClose }: NewTaskCardProps) {
  const changes = useChanges();
  const holders = agents.filter(canHoldTasks);
  const [draft, setDraft] = useState<Draft>(() => kept ?? {
    title: '', who: holders.some((agent) => agent.id === agentId) ? assigneeValue(agentId ?? '') : '', high: false,
  });
  const [adding, setAdding] = useState(false);
  const [failed, setFailed] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const open = useRef(true);

  useEffect(() => {
    open.current = true;
    field.current?.focus({ preventScroll: true });
    // The whole card, with its buttons
    card.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    return () => { open.current = false; };
  }, []);

  const change = (next: Partial<Draft>) => {
    const changed = { ...draft, ...next };
    kept = changed;
    setDraft(changed);
  };
  const cancel = () => {
    kept = null;
    onClose();
  };
  const add = async () => {
    const title = draft.title.trim();
    if (adding) return;
    if (!title) {
      setFailed('Say what needs doing first.');
      field.current?.focus();
      return;
    }
    // Enter in the field comes here past the button, which is dimmed then
    if (changes['aria-disabled']) {
      setFailed('Not connected, so the task was not added. Your words stay here.');
      return;
    }
    setAdding(true);
    setFailed('');
    try {
      await onAdd({ title, ...(draft.who ? { assignee: draft.who } : {}), ...(draft.high ? { priority: 'high' as const } : {}) });
      kept = null;
      if (open.current) onClose();
    } catch (err) {
      if (!open.current) return;
      setFailed(`The task was not added. ${reasonWords(err)}`);
      setAdding(false);
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancel();
    } else if (event.key === 'Enter' && event.target === field.current) {
      event.preventDefault();
      void add();
    }
  };

  return (
    <div ref={card} className="new-task surface-plate" role="group" aria-label="New task" data-owns-escape="" onKeyDown={onKeyDown}>
      <input
        ref={field}
        className="new-task-title"
        aria-label="What needs doing?"
        placeholder="What needs doing?"
        aria-invalid={failed ? true : undefined}
        aria-describedby={failed ? 'new-task-failed' : undefined}
        maxLength={LONGEST_TITLE}
        autoComplete="off"
        value={draft.title}
        onChange={(event) => { setFailed(''); change({ title: event.target.value }); }}
      />
      {failed && <p id="new-task-failed" role="alert" className="type-small text-red-text">{failed}</p>}
      <div className="new-task-bar">
        <div role="group" aria-label="Who does it" className="flex flex-wrap gap-[0.2667rem]">
          {holders.map((agent) => {
            const value = assigneeValue(agent.id);
            return <AgentKeyButton key={agent.id} name={agent.name} letters={agent.letters} agentId={agent.id} picked={draft.who === value} onClick={() => change({ who: draft.who === value ? '' : value })} />;
          })}
          <KeyWordButton picked={draft.who === 'operator'} onClick={() => change({ who: draft.who === 'operator' ? '' : 'operator' })}>You</KeyWordButton>
        </div>
        <ChipButton picked={draft.high} aria-label="High priority" onClick={() => change({ high: !draft.high })}>High</ChipButton>
        <span className="ms-auto flex items-center gap-[0.5333rem]">
          <ToolButton label="Cancel" word onClick={cancel} />
          <Button {...changes} variant="main" size="row" keycap="↵" busy={adding} onClick={() => void add()}>Add</Button>
        </span>
      </div>
    </div>
  );
}
