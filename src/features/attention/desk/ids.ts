/** An id for `aria-controls` from the key of an item. */
export const idOf = (kind: string, key: string) => `desk-${kind}-${key.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
