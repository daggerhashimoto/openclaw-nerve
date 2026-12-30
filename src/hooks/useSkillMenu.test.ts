import { act, renderHook } from '@testing-library/react';
import type { KeyboardEvent } from 'react';
import { expect, it, vi } from 'vitest';
import { useSkillMenu } from './useSkillMenu';

it('clamps the active row and keyboard choice after a skills refresh', () => {
  const apply = vi.fn();
  const read = () => ({ text: '$', caret: 1 });
  const initialProps = ['alpha', 'bravo', 'charlie'].map((name) => ({ name }));
  const { result, rerender } = renderHook((skills) => useSkillMenu({ skills, read, apply }), { initialProps });
  const press = (key: string) => act(() => {
    result.current.handleKeyDown({ key, preventDefault: vi.fn() } as unknown as KeyboardEvent<HTMLTextAreaElement>);
  });
  act(() => result.current.sync('$', 1));
  press('ArrowUp');
  expect(result.current.selected).toBe(2);
  rerender(initialProps.slice(0, 2));
  expect(result.current.selected).toBe(1);
  press('Enter');
  expect(apply).toHaveBeenCalledWith(expect.objectContaining({ text: '$bravo ' }));
});
