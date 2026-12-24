/**
 * Finds words where nothing marks them: code is drawn in many small pieces, and a diff line by line. The
 * browser can light a range of such a text without a change to the page.
 */

const LIT = 'search-current';

/** The first place under `root` where the words stand, ignoring case, however many elements they run through. */
export function rangeOfWords(root: Element, words: string): Range | null {
  const wanted = words.trim().toLowerCase();
  if (!wanted) return null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const pieces: { node: Text; from: number }[] = [];
  let all = '';
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    pieces.push({ node, from: all.length });
    all += node.data;
  }
  const at = all.toLowerCase().indexOf(wanted);
  if (at < 0) return null;
  const pieceAt = (offset: number) => pieces.filter(({ from }) => from <= offset).at(-1) ?? pieces[0];
  const start = pieceAt(at);
  const end = pieceAt(at + wanted.length - 1);
  const range = document.createRange();
  range.setStart(start.node, at - start.from);
  range.setEnd(end.node, at + wanted.length - end.from);
  return range;
}

/** Scrolls a long line of code sideways until the words are in it. */
export function bringIntoLine(range: Range): void {
  let box = range.startContainer.parentElement;
  while (box && box.scrollWidth <= box.clientWidth + 1) box = box.parentElement;
  if (!box) return;
  const words = range.getBoundingClientRect();
  const line = box.getBoundingClientRect();
  if (words.left >= line.left && words.right <= line.right) return;
  box.scrollLeft += words.left - line.left - (box.clientWidth - words.width) / 2;
}

/** Lights the words until the returned function is called. Where the browser cannot, they are only scrolled to. */
export function lightWords(range: Range): () => void {
  if (typeof CSS === 'undefined' || !('highlights' in CSS) || typeof Highlight === 'undefined') return () => {};
  const lit = new Highlight(range);
  CSS.highlights.set(LIT, lit);
  return () => {
    if (CSS.highlights.get(LIT) === lit) CSS.highlights.delete(LIT);
  };
}
