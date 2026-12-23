/**
 * A Markdown text cut between its top-level blocks.
 *
 * Text that arrives is drawn block by block, so that a new word draws only the last one again. The cuts
 * fall on blank lines, and never inside a fence, a formula, a disclosure, or between the points of a list.
 */

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const LIST_POINT = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;
const INDENTED = /^(?: {2,}|\t)/;

export function splitBlocks(text: string): string[] {
  const lines = text.split('\n');
  const blocks: string[] = [];
  let block: string[] = [];
  let fence = '';
  let formula = false;
  let details = 0;
  let inList = false;

  const close = () => {
    if (block.some((line) => line.trim() !== '')) blocks.push(block.join('\n').replace(/^\n+|\s+$/g, ''));
    block = [];
    inList = false;
  };

  for (const line of lines) {
    const mark = FENCE.exec(line);
    if (fence) {
      block.push(line);
      if (mark && mark[1].startsWith(fence) && mark[2].trim() === '') fence = '';
      continue;
    }
    const afterBlank = block.length > 0 && block[block.length - 1].trim() === '';
    const goesOn = formula || details > 0 || line.trim() === '' || (inList && (INDENTED.test(line) || LIST_POINT.test(line)));
    if (afterBlank && !goesOn) close();
    if (LIST_POINT.test(line) && !formula) inList = true;
    block.push(line);
    if (mark) {
      fence = mark[1];
      continue;
    }
    if ((line.match(/\$\$/g)?.length ?? 0) % 2 === 1) formula = !formula;
    details = Math.max(0, details + (line.match(/<details\b/gi)?.length ?? 0) - (line.match(/<\/details>/gi)?.length ?? 0));
  }
  close();
  return blocks;
}

/**
 * Where in an answer the card of handed-over work stands: after the words that lead to it. That is a line
 * that ends in a colon with nothing under it, else the first one that names the agent, else the end.
 */
export function placeForCard(blocks: readonly string[], name: string): number {
  const plain = (block: string | undefined) => block !== undefined && !/^\s*(?:[-*+>|#]|\d+[.)]\s|`{3}|~{3}|\$\$|<)/.test(block);
  const lead = blocks.findIndex((block, i) => plain(block) && /:\s*$/.test(block) && (i === blocks.length - 1 || plain(blocks[i + 1])));
  if (lead >= 0) return lead + 1;
  const named = name ? blocks.findIndex((block) => plain(block) && block.toLowerCase().includes(name.toLowerCase())) : -1;
  return named >= 0 ? named + 1 : blocks.length;
}
