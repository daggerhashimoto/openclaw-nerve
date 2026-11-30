/**
 * `<details><summary>...</summary>...</details>` as a disclosure in chat.
 *
 * OpenClaw tells every webchat turn that the surface renders `<details>`, so
 * agents write it. The markdown pipeline has no raw HTML (an `html` node is
 * shown as escaped text), and this plugin is the one exception: it recognises
 * exactly five tags, `<details>`, `<details open>`, `</details>`, `<summary>`
 * and `</summary>`, and turns a matching group into a `details` element with a
 * `summary` element and the content between them. Nothing else is read from
 * the HTML. Attributes other than the bare `open` are never copied: a tag that
 * carries `onclick`, `ontoggle`, `style` or anything else does not match, and
 * stays text. So does a `<details>` that is never closed (an unfinished
 * stream, a stray tag) and every other element, which is how `<script>`,
 * `<img onerror>` and `<iframe>` stay inert.
 *
 * Markdown in a disclosure is real markdown: the fragments that micromark
 * leaves inside an `html` node are parsed again with the processor's own
 * parser, so GFM, math and code fences work inside, and a nested disclosure
 * is found the same way.
 *
 * What micromark hands over depends on how the agent wrote it:
 * - tags on lines of their own with a blank line between them and the content
 *   (the form GitHub documents) arrive as sibling nodes: an opening `html`
 *   node (with the `<summary>` line in it), the content as ordinary nodes, a
 *   closing `html` node;
 * - everything without a blank line (a single line, or a short tight block)
 *   is one `html` node holding the whole disclosure, which is parsed again.
 */
import type { Html, Parent, PhrasingContent, Root, RootContent } from 'mdast';
import type { Processor } from 'unified';

const OPEN_TAG = '<details(?:\\s+(open))?\\s*>';
const SUMMARY = '<summary\\s*>([\\s\\S]*?)</summary\\s*>';
/** Any details tag at all; a fragment that still holds one is not a shape this plugin reads. */
const ANY_DETAILS_TAG = /<\/?details(?=[\s>/])/i;
const DETAILS_TAGS = /<(\/?)details(?=[\s>/])/gi;

/**
 * Whether the details tags in a fragment pair off: none closes what the fragment did not
 * open, and none is left open. The body of a complete disclosure runs to the last
 * `</details>` on its line, so a line with two disclosures, or one that opens a second
 * disclosure it never closes, hands over a body that fails this and stays text.
 */
function hasPairedDetailsTags(fragment: string): boolean {
  let depth = 0;
  for (const tag of fragment.matchAll(DETAILS_TAGS)) {
    depth += tag[1] ? -1 : 1;
    if (depth < 0) return false;
  }
  return depth === 0;
}

/** A whole disclosure in one `html` node. */
const COMPLETE = new RegExp(`^${OPEN_TAG}\\s*(?:${SUMMARY})?([\\s\\S]*?)</details\\s*>$`, 'i');
/** The opening of a disclosure whose content follows as sibling nodes. */
const START = new RegExp(`^${OPEN_TAG}\\s*(?:${SUMMARY})?([\\s\\S]*)$`, 'i');
/** A `<summary>` node that follows a bare opening node. */
const SUMMARY_NODE = new RegExp(`^${SUMMARY}([\\s\\S]*)$`, 'i');
const END = /^<\/details\s*>$/i;

type Piece =
  | { kind: 'complete'; open: boolean; summary?: string; body: string }
  | { kind: 'start'; open: boolean; summary?: string; body: string }
  | { kind: 'summary'; summary: string; body: string }
  | { kind: 'end' };

interface DisclosureNode extends Parent {
  type: 'details';
  data: { hName: 'details'; hProperties?: { open: true } };
}

interface SummaryNode extends Parent {
  type: 'summary';
  data: { hName: 'summary' };
}

/** Nodes whose children are blocks, where a disclosure can stand. */
const BLOCK_PARENTS = new Set(['root', 'blockquote', 'listItem', 'footnoteDefinition', 'details']);

function classify(node: RootContent): Piece | null {
  if (node.type !== 'html') return null;
  const value = (node as Html).value.trim();

  if (END.test(value)) return { kind: 'end' };

  const complete = COMPLETE.exec(value);
  if (complete) {
    const [, open, summary, body] = complete;
    if (ANY_DETAILS_TAG.test(summary ?? '') || !hasPairedDetailsTags(body)) return null;
    return { kind: 'complete', open: Boolean(open), summary, body };
  }

  const start = START.exec(value);
  if (start) {
    const [, open, summary, body] = start;
    if (ANY_DETAILS_TAG.test(body) || ANY_DETAILS_TAG.test(summary ?? '')) return null;
    return { kind: 'start', open: Boolean(open), summary, body };
  }

  const summaryNode = SUMMARY_NODE.exec(value);
  if (summaryNode) {
    const [, summary, body] = summaryNode;
    if (ANY_DETAILS_TAG.test(body) || ANY_DETAILS_TAG.test(summary)) return null;
    return { kind: 'summary', summary, body };
  }

  return null;
}

/** The index of the node that closes the disclosure opened just before `from`, or -1. */
function findEnd(children: RootContent[], from: number): number {
  let depth = 0;
  for (let index = from; index < children.length; index += 1) {
    const kind = classify(children[index])?.kind;
    if (kind === 'start') depth += 1;
    if (kind === 'end') {
      if (depth === 0) return index;
      depth -= 1;
    }
  }
  return -1;
}

export function remarkDetails(this: Processor): (tree: Root) => void {
  const parseFragment = (markdown: string): RootContent[] =>
    markdown.trim() ? (this.parse(markdown) as Root).children : [];

  /** The summary text as inline markdown; anything else it parses to stays as plain text. */
  const summaryContent = (text: string): PhrasingContent[] => {
    const trimmed = text.trim();
    const parsed = parseFragment(trimmed);
    if (parsed.length === 1 && parsed[0].type === 'paragraph') return parsed[0].children;
    return trimmed ? [{ type: 'text', value: trimmed }] : [];
  };

  const disclosure = (open: boolean, summary: string | undefined, body: RootContent[]): RootContent => {
    const children: RootContent[] = [];
    if (summary !== undefined) {
      const summaryNode: SummaryNode = {
        type: 'summary',
        data: { hName: 'summary' },
        children: summaryContent(summary),
      };
      children.push(summaryNode as unknown as RootContent);
    }
    children.push(...body);
    const node: DisclosureNode = {
      type: 'details',
      data: { hName: 'details', ...(open ? { hProperties: { open: true as const } } : {}) },
      children,
    };
    return node as unknown as RootContent;
  };

  const group = (children: RootContent[]): RootContent[] => {
    const grouped: RootContent[] = [];

    for (let index = 0; index < children.length; index += 1) {
      const piece = classify(children[index]);

      if (piece?.kind === 'complete') {
        grouped.push(disclosure(piece.open, piece.summary, parseFragment(piece.body)));
        continue;
      }

      if (piece?.kind === 'start') {
        const end = findEnd(children, index + 1);
        if (end !== -1) {
          let summary = piece.summary;
          let lead = piece.body;
          let bodyStart = index + 1;
          // A bare opening tag, then a `<summary>` of its own after a blank line.
          const next = summary === undefined && !lead.trim() && bodyStart < end ? classify(children[bodyStart]) : null;
          if (next?.kind === 'summary') {
            summary = next.summary;
            lead = next.body;
            bodyStart += 1;
          }
          grouped.push(
            disclosure(piece.open, summary, [...parseFragment(lead), ...children.slice(bodyStart, end)]),
          );
          index = end;
          continue;
        }
      }

      grouped.push(children[index]);
    }

    return grouped;
  };

  const visit = (parent: Parent): void => {
    if (BLOCK_PARENTS.has(parent.type)) {
      parent.children = group(parent.children as RootContent[]);
    }
    for (const child of parent.children) {
      if ('children' in child) visit(child as Parent);
    }
  };

  return (tree) => visit(tree);
}
