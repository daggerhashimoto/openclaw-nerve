import { afterEach, describe, expect, it } from 'vitest';
import { EarlyKeys } from './earlyKeys';

const heard: string[] = [];
const hear = (event: KeyboardEvent) => { heard.push(event.code); };
const press = (code: string) => {
  const event = new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true });
  document.body.dispatchEvent(event);
  return event;
};

afterEach(() => {
  document.removeEventListener('keydown', hear);
  heard.length = 0;
});

describe('keys pressed too early', () => {
  it('are kept from the page, and sent again in their order', () => {
    document.addEventListener('keydown', hear);
    const early = new EarlyKeys();
    expect(press('ArrowDown').defaultPrevented).toBe(true);
    press('Space');
    expect(heard).toEqual([]);
    early.release();
    expect(heard).toEqual(['ArrowDown', 'Space']);
    press('ArrowUp');
    expect(heard).toEqual(['ArrowDown', 'Space', 'ArrowUp']);
    early.release();
    expect(heard).toHaveLength(3);
  });
});
