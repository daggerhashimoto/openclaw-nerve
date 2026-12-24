import { flattenAllTreeNodes, type TreeNode } from './sessionTree';

/**
 * The rows that match and the ones above them, in the order of the list, so every match stands
 * under its agent. Folded or not makes no difference: what was asked for is on screen.
 */
export function onlyThese(tree: TreeNode[], matches: (key: string) => boolean): { rows: TreeNode[]; matches: number } {
  const nodes = flattenAllTreeNodes(tree);
  const included = new Set<string>();
  let count = 0;
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const { key, children } = nodes[i];
    const own = matches(key);
    if (own) count += 1;
    if (own || children.some((child) => included.has(child.key))) included.add(key);
  }
  return { rows: nodes.filter((node) => included.has(node.key)), matches: count };
}
