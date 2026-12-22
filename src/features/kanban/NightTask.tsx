import { CalendarDays } from 'lucide-react';
import { useSessionContext } from '@/contexts/SessionContext';
import { nameHueStyle } from '@/lib/agentColors';
import { isGranularLive } from '@/lib/paneState';
import { getStatusMeta } from '@/features/sessions/statusUtils';
import { RunRetryText } from '@/features/sessions/RunRetryText';
import { assigneeName, priorityWord, RUN_WORD, RUN_WORD_CLASS } from './tone';
import type { KanbanTask, TaskRunLink } from './types';

function LiveStep({ run }: { run: TaskRunLink }) {
  const { agentStatus } = useSessionContext();
  const state = (run.childSessionKey && agentStatus[run.childSessionKey]) || agentStatus[run.sessionKey];
  if (!state || !isGranularLive(state)) return null;
  if (state.retry) return <RunRetryText retry={state.retry} short className="night-task-step" />;
  const meta = getStatusMeta(state);
  const summary = [meta.name, meta.text].filter(Boolean).join(' · ');
  return <span className="night-task-step" title={summary}>{summary}</span>;
}

export function NightTask({ task, hue, elapsed }: { task: KanbanTask; hue?: string; elapsed: React.ReactNode }) {
  const run = task.run;
  const priority = priorityWord(task.priority);
  const owner = assigneeName(task.assignee);
  const message = run?.resultUnavailable ? 'Result unavailable' : run?.error || task.descriptionPreview || task.description;
  return (
    <span className="night-task">
      <strong>{task.title}</strong>
      {!!task.unresolvedPrerequisiteCount && (
        <span className="text-operator-text">Waiting on {task.unresolvedPrerequisiteCount} {task.unresolvedPrerequisiteCount === 1 ? 'task' : 'tasks'}</span>
      )}
      {message && <span className="night-task-copy" title={message}>{message}</span>}
      {task.labels.length > 0 && <span className="night-task-labels" title={task.labels.join(', ')}>
        {task.labels.slice(0, 2).join(' · ')}{task.labels.length > 2 && ' +' + (task.labels.length - 2)}
      </span>}
      {run && (
        <span className="night-task-run">
          <span className={RUN_WORD_CLASS[run.status]}>{task.status === 'review' && run.status === 'done' ? 'Awaiting review' : RUN_WORD[run.status]}</span>
          {run.status === 'running' && <><LiveStep run={run} />{elapsed}</>}
        </span>
      )}
      <span className="night-task-meta">
        <span className={owner && hue ? 'name-hued' : undefined} style={owner && hue ? nameHueStyle(hue) : undefined}>
          {owner || 'Unassigned'}
        </span>
        {priority && <span className={priority.className}>{priority.word}</span>}
        {!!task.dueAt && <time title={'Due ' + new Date(task.dueAt).toLocaleString()}>
          <CalendarDays size={12} aria-hidden="true" /><span className="sr-only">Due </span>
          {new Date(task.dueAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
        </time>}
      </span>
    </span>
  );
}
