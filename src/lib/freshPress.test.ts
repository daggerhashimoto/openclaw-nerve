import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FRESH, giveKeys, isFresh, watchPresses } from './freshPress';

let root: HTMLElement;
let stop: (() => void) | undefined;
const pressed = vi.fn();

/** Puts an element where the page would have laid it out. */
function lay(element: Element, top: number, height = 40) {
  element.getBoundingClientRect = () => ({ left: 0, right: 200, top, bottom: top + height, width: 200, height, x: 0, y: top, toJSON: () => ({}) });
}
function region(name: string, top = 0): HTMLButtonElement {
  const part = document.createElement('div');
  part.dataset.stands = name;
  lay(part, top);
  const button = document.createElement('button');
  button.textContent = name;
  button.addEventListener('click', () => pressed(part.dataset.stands));
  part.append(button);
  return button;
}
const partOf = (button: Element) => button.parentElement as HTMLElement;
/** Lets the page notice what changed. */
const noticed = () => Promise.resolve();
const wait = (ms: number) => vi.advanceTimersByTime(ms);
const click = (button: Element, { detail = 1, y = 20 } = {}) => button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail, clientX: 10, clientY: y }));
const down = (button: Element) => button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
const key = (target: Element, name: string, repeat = false) => target.dispatchEvent(new KeyboardEvent('keydown', { key: name, repeat, bubbles: true, cancelable: true }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['performance'] });
  FRESH.ms = 1000;
  pressed.mockReset();
  root = document.createElement('div');
  document.body.append(root);
  stop = watchPresses(root);
});
afterEach(() => {
  stop?.();
  root.remove();
  FRESH.ms = 0;
  vi.useRealTimers();
});

describe('a press on something that has just come up', () => {
  it('does nothing for a second, by hand and by key, and works after it', async () => {
    const first = region('first');
    root.append(first.parentElement!);
    await noticed();
    click(first);
    click(first, { detail: 0 });
    wait(990);
    click(first);
    expect(pressed).not.toHaveBeenCalled();
    wait(20);
    click(first);
    click(first, { detail: 0 });
    expect(pressed).toHaveBeenCalledTimes(2);
  });

  it('counts from when it came up, and not from the first press on it', async () => {
    const first = region('first');
    root.append(partOf(first));
    await noticed();
    wait(1200);
    click(first);
    expect(pressed).toHaveBeenCalledWith('first');
  });

  it('is new again when the same place answers something else', async () => {
    const button = region('open the row');
    root.append(partOf(button));
    await noticed();
    wait(1200);
    partOf(button).dataset.stands = 'allow it';
    await noticed();
    wait(300);
    click(button);
    expect(pressed).not.toHaveBeenCalled();
    wait(800);
    click(button);
    expect(pressed).toHaveBeenCalledWith('allow it');
  });

  it('knows it at the press too, before the page has noticed the change', () => {
    const button = region('first');
    root.append(partOf(button));
    click(button);
    expect(pressed).not.toHaveBeenCalled();
  });

  it('takes the second press of a double press for nothing, however slow it is', async () => {
    const button = region('first');
    root.append(partOf(button));
    await noticed();
    wait(2000);
    FRESH.ms = 200;
    down(button);
    click(button);
    partOf(button).dataset.stands = 'second';
    await noticed();
    wait(600);
    down(button);
    click(button, { detail: 2 });
    expect(pressed.mock.calls).toEqual([['first']]);
  });

  it('lets a double press through where nothing changed', async () => {
    const button = region('first');
    root.append(partOf(button));
    await noticed();
    wait(1200);
    click(button);
    wait(100);
    click(button, { detail: 2 });
    expect(pressed).toHaveBeenCalledTimes(2);
  });

  it('counts a press from when it went down', async () => {
    const button = region('first');
    root.append(partOf(button));
    await noticed();
    wait(1200);
    down(button);
    partOf(button).dataset.stands = 'second';
    await noticed();
    wait(3000);
    click(button);
    expect(pressed).not.toHaveBeenCalled();
    click(button);
    expect(pressed).toHaveBeenCalledWith('second');
  });
});

it('takes every press on a button that answers nothing, also inside of what is new', async () => {
  const main = region('command');
  const show = region('');
  partOf(main).append(partOf(show));
  root.append(partOf(main));
  await noticed();
  click(show);
  click(main);
  expect(pressed.mock.calls).toEqual([['']]);
});

describe('a press on something that moved', () => {
  it('does nothing when room above it was given up a moment ago, which only a style tells', async () => {
    const above = region('above', 0);
    const below = region('below', 300);
    partOf(above).style.minHeight = '300px';
    root.append(partOf(above), partOf(below));
    await noticed();
    wait(1200);
    partOf(above).style.minHeight = '';
    lay(partOf(below), 40);
    await noticed();
    click(below, { y: 60 });
    expect(pressed).not.toHaveBeenCalled();
    wait(1200);
    click(below, { y: 60 });
    expect(pressed).toHaveBeenCalledTimes(1);
  });

  it('does nothing where something else stood a moment ago, and works where it stood itself', async () => {
    const above = region('above', 0);
    const below = region('below', 40);
    root.append(partOf(above), partOf(below));
    await noticed();
    wait(1200);
    partOf(above).remove();
    lay(partOf(below), 0);
    await noticed();
    wait(100);
    click(below, { y: 20 });
    expect(pressed).not.toHaveBeenCalled();
    click(below, { detail: 0 });
    expect(pressed).toHaveBeenCalledTimes(1);
    wait(1000);
    click(below, { y: 20 });
    expect(pressed).toHaveBeenCalledTimes(2);
  });

  it('works at once in the part it still covers', async () => {
    const button = region('first', 40);
    root.append(partOf(button));
    await noticed();
    wait(1200);
    lay(partOf(button), 20);
    root.append(document.createElement('p'));
    await noticed();
    click(button, { y: 50 });
    expect(pressed).toHaveBeenCalledTimes(1);
    click(button, { y: 30 });
    expect(pressed).toHaveBeenCalledTimes(1);
  });

  it('stays the same when it only grows, and when the reader scrolls', async () => {
    const button = region('first', 0);
    root.append(partOf(button));
    await noticed();
    wait(1200);
    lay(partOf(button), 0, 200);
    root.append(document.createElement('p'));
    await noticed();
    click(button, { y: 150 });
    expect(pressed).toHaveBeenCalledTimes(1);
    lay(partOf(button), 300, 200);
    document.dispatchEvent(new Event('scroll'));
    click(button, { y: 350 });
    expect(pressed).toHaveBeenCalledTimes(2);
  });
});

describe('keys', () => {
  it('a held key presses a button once', async () => {
    const button = region('first');
    root.append(partOf(button));
    const field = document.createElement('textarea');
    root.append(field);
    expect(key(button, 'Enter')).toBe(true);
    expect(key(button, 'Enter', true)).toBe(false);
    expect(key(button, ' ', true)).toBe(false);
    expect(key(button, 'ArrowDown', true)).toBe(true);
    expect(key(field, 'Enter', true)).toBe(true);
  });

  it('says for keys heard elsewhere what has just come up, or has just got them', async () => {
    const button = region('first');
    root.append(partOf(button));
    await noticed();
    expect(isFresh(button)).toBe(true);
    wait(1200);
    expect(isFresh(button)).toBe(false);
    giveKeys(button);
    expect(isFresh(button)).toBe(true);
    click(button, { detail: 0 });
    expect(pressed).not.toHaveBeenCalled();
    click(button);
    expect(pressed).toHaveBeenCalledTimes(1);
    expect(isFresh(document.body)).toBe(false);
    expect(isFresh(null)).toBe(false);
  });
});
