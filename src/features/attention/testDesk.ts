/** What the tests of the Desk share: its counts, its menu of agents, and its one blue button. */
import { fireEvent, renderHook, screen, within } from '@testing-library/react';
import { useBoardFleet } from './boardFleet';

/** The counts the Desk tells the top bar, in words: "1 failing · 2 waiting on you · 3 working". */
export function countsInTopBar(): string {
  const { result, unmount } = renderHook(() => useBoardFleet());
  const fleet = result.current;
  unmount();
  if (!fleet) return 'Not known';
  const parts = [[fleet.failed, 'failing'], [fleet.waiting, 'waiting on you'], [fleet.running, 'working']] as const;
  return parts.filter(([n]) => n > 0).map(([n, words]) => `${n} ${words}`).join(' · ') || (fleet.known ? 'Not known' : 'Nothing needs you');
}

/** Picks who the box writes to, from its menu. */
export function pickAgent(name: string): void {
  fireEvent.keyDown(screen.getByTestId('attention-ask-target'), { key: 'Enter' });
  fireEvent.click(within(screen.getByRole('listbox', { name: 'Who gets it' })).getByRole('option', { name }));
}

/** Opens Later on an item and picks a time. */
export function pickLater(scope: HTMLElement, choice: RegExp | string): void {
  fireEvent.keyDown(within(scope).getAllByRole('button', { name: /^Later/ })[0], { key: 'Enter' });
  fireEvent.click(screen.getByRole('menuitem', { name: choice }));
}

/** The thing a row or the large form is about, without the words around it. */
export function bare(text: string | null | undefined): string {
  return (text ?? '')
    .replace(/ New$/, '')
    .replace(/ is ready to review$| failed (?:at|on) .*$| may not have stopped$/, '')
    .replace(/^.* proposes (?:a change to )?/, '')
    .replace(/ has a question.*$/, '');
}

/** What a row or the large form is about. A command is named by itself, because its title only says who asks. */
function about(title: Element): string {
  const thing = title.closest('[data-kind="approval"]');
  return thing ? (thing.querySelector('[data-testid="attention-row-text"], .command-text')?.textContent ?? '').trim() : bare(title.textContent);
}

/** What needs you, from top to bottom. */
export function titlesInOrder(): string[] {
  return [...document.querySelectorAll('[data-nav-group="work"] :is(.desk-lead-title, [data-testid="attention-row-title"])')].map(about);
}

/** The whole row about `title`, open or closed. */
export function rowOf(title: string): HTMLElement {
  const found = screen.getAllByTestId('attention-row-title').find((el) => about(el) === title);
  if (!found) throw new Error(`No row about ${title}`);
  return found.closest<HTMLElement>('.desk-item')!;
}

/** Every solid blue button on the page. There is never more than one. */
export function mainButtons(): HTMLElement[] {
  return screen.queryAllByRole('button').filter((button) => button.dataset.variant === 'main');
}

/** What stands large, whichever form it has. */
export function lead(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.desk-lead');
}
