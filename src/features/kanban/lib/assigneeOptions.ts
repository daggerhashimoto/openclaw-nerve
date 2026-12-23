import type { KnownAgent } from '@/features/sessions/useAgents';
import { assigneeValue, canHoldTasks } from './people';

export interface AssigneeOption {
  value: string;
  label: string;
  disabled?: boolean;
}

/** The agents by name. Two of the same name are told apart by their ids. */
function agentOptions(agents: readonly KnownAgent[]): AssigneeOption[] {
  const holders = agents.filter(canHoldTasks);
  return holders
    .map(({ id, name }) => ({
      value: assigneeValue(id),
      label: holders.some((other) => other.id !== id && other.name === name) ? `${name} (${id})` : name,
    }))
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }));
}

function humanizeStaleValue(value: string): string {
  const readable = value
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[:/_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!readable) return value;
  return readable.charAt(0).toUpperCase() + readable.slice(1);
}

/** Somebody the gateway no longer lists: shown as the current value, and not to be picked again. */
function staleOption(value: string): AssigneeOption {
  const match = value.match(/^agent:([^:]+)(?::.*)?$/);
  const label = match?.[1] && match[1] !== 'main'
    ? `Agent ${humanizeStaleValue(match[1]).toLowerCase()}`
    : humanizeStaleValue(value);
  return { value, label: `${label} (inactive)`, disabled: true };
}

/** Who a task can be given to, with whoever has it now. */
export function buildAssigneeOptions(agents: readonly KnownAgent[], current?: string | null): AssigneeOption[] {
  const options: AssigneeOption[] = [{ value: '', label: 'Nobody' }, ...agentOptions(agents), { value: 'operator', label: 'You' }];
  const value = current?.trim() ?? '';
  return options.some((option) => option.value === value) ? options : [...options, staleOption(value)];
}
