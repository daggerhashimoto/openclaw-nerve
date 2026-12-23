/** The number a key press stands for, 1 to 9, or null: a modifier is held, or somebody is typing. */
export function numberKeyOf(event: Pick<globalThis.KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'target'>): number | null {
  if (event.metaKey || event.ctrlKey || event.altKey || !/^[1-9]$/.test(event.key)) return null;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .cm-editor')) return null;
  return Number(event.key);
}
