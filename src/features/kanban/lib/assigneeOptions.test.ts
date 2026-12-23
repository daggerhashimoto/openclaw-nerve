import { describe, expect, it } from 'vitest';
import type { KnownAgent } from '@/features/sessions/useAgents';
import { buildAssigneeOptions } from './assigneeOptions';

const agent = (id: string, name: string): KnownAgent => ({ id, name, letters: name[0] });
const NOBODY = { value: '', label: 'Nobody' };
const YOU = { value: 'operator', label: 'You' };
const reviewer = agent('reviewer', 'Rita');
const root = agent('main', 'Nerve');

describe('who a task can be given to', () => {
  it('is nobody, the agents by name, and you', () => {
    expect(buildAssigneeOptions([root, reviewer, agent('designer', 'Ada')])).toEqual([
      NOBODY, { value: 'agent:designer', label: 'Ada' }, { value: 'agent:reviewer', label: 'Rita' }, YOU,
    ]);
  });

  it('leaves out the agent the board refuses', () => {
    expect(buildAssigneeOptions([root]).map((option) => option.value)).toEqual(['', 'operator']);
  });

  it('tells two agents of the same name apart', () => {
    expect(buildAssigneeOptions([agent('one', 'Ada'), agent('two', 'Ada')]).map((option) => option.label)).toEqual(['Nobody', 'Ada (one)', 'Ada (two)', 'You']);
  });

  it('keeps an agent that is gone as the current one, but not to pick', () => {
    expect(buildAssigneeOptions([reviewer], 'agent:design-reviewer-2').at(-1)).toEqual({ value: 'agent:design-reviewer-2', label: 'Agent design reviewer 2 (inactive)', disabled: true });
  });

  it('adds nobody twice, and nothing for a blank value', () => {
    const plain = [NOBODY, { value: 'agent:reviewer', label: 'Rita' }, YOU];
    for (const current of ['', '   ', null, undefined, ' agent:reviewer ', 'operator']) expect(buildAssigneeOptions([reviewer], current)).toEqual(plain);
  });

  it('reads an older value as words when it can', () => {
    expect(buildAssigneeOptions([], 'legacy_assignee:qa-bot_2').at(-1)?.label).toBe('Legacy assignee qa bot 2 (inactive)');
  });
});
