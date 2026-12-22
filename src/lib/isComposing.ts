import type { KeyboardEvent } from 'react';

/**
 * Whether an input method is using the key, for example Enter to accept a suggestion. Safari reports that Enter
 * after the composition has ended, and marks it only with the key code 229.
 */
export function isComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}
