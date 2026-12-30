import { PreviewAction } from '@/features/canvas/PreviewAction';
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import type { PluggableList } from 'unified';
import remarkGfm from 'remark-gfm';
import rehypeKatex from 'rehype-katex';
// Imported here rather than from the app entry so the KaTeX stylesheet ships
// in this lazily loaded chunk and stays out of the entry CSS.
import 'katex/dist/katex.min.css';
import { hljs } from '@/lib/highlight';
import { sanitizeHtml } from '@/lib/sanitize';
import { escapeRegex } from '@/lib/constants';
import { CodeBlockActions } from './CodeBlockActions';
import { BarsBlock } from './BarsBlock';
import { parseBarsSpec } from './barsSpec';
import { FlowBlock } from './FlowBlock';
import { parseFlowSpec } from './flowSpec';
import { parseBeadLinkHref, type BeadLinkTarget } from '@/features/beads';
import { DiffBlock } from '@/features/chat/DiffView';
import { carryLine, peekLine } from '@/features/chat/box/mentions';
import { parsePatch } from '@/features/chat/patch';
import { renderInlineChips } from './inlineChips';
import { renderInlinePathReferences } from './inlineReferences';
import { remarkDetails } from './remarkDetails';
import { remarkTexMath } from './remarkTexMath';

// KaTeX options (D4): trust=false blocks \href and other vector commands;
// strict='ignore' silences warnings on assistant-emitted unknown commands;
// maxSize/maxExpand bound rendered-element size and macro expansion so untrusted
// LaTeX cannot DoS the UI. We let KaTeX write its default inline errorColor
// (#cc0000) on .katex-error spans; src/index.css overrides with !important so
// the themed destructive token wins the cascade against KaTeX's inline style.
// (rehype-katex hardcodes throwOnError internally, so we do not pass it.)
const REHYPE_KATEX_OPTIONS = {
  strict: 'ignore' as const,
  trust: false,
  maxSize: 100,
  maxExpand: 1000,
};

// rehype-katex targets <code class="language-math|math-display|math-inline"> nodes.
// That picks up both legit math (remarkTexMath emits these classes alongside
// math-inline/math-display on its own <code> nodes) AND fenced ```math code
// blocks (markdown emits only language-math). We want the former typeset and
// the latter preserved as a code block (R3). The heuristic: when a <code> has
// language-math but NOT math-inline/math-display, rename language-math to
// language-latex (LaTeX is a real hljs language, and math source IS LaTeX-shaped)
// so rehype-katex does not match the node and the downstream code component still
// routes through CodeBlock with proper highlighting.
type HastNode = { type?: string; tagName?: string; value?: string; properties?: { className?: unknown }; children?: HastNode[] };
function rehypeRenameFencedMathToLatex() {
  const walk = (node: HastNode | undefined) => {
    if (!node) return;
    if (node.type === 'element' && node.tagName === 'code' && node.properties) {
      const raw = node.properties.className;
      const list = Array.isArray(raw) ? (raw as string[]) : raw ? [raw as string] : [];
      const isRemarkMath = list.includes('math-inline') || list.includes('math-display');
      if (!isRemarkMath && list.includes('language-math')) {
        node.properties.className = list.map((cls) => (cls === 'language-math' ? 'language-latex' : cls));
      }
    }
    node.children?.forEach(walk);
  };
  return (tree: HastNode) => walk(tree);
}

// remarkTexMath parses $...$, $$...$$, \(...\) and \[...\] with Pandoc's
// single-dollar rule, so currency prose ("$5 and $10") stays text.
// remarkDetails turns <details><summary> into a disclosure and reads no other
// HTML; it runs before the heading ids so headings inside one get theirs.
const REMARK_PLUGINS: PluggableList = [remarkGfm, remarkTexMath, remarkDetails, remarkStableHeadingIds];
const REHYPE_PLUGINS: PluggableList = [
  rehypeRenameFencedMathToLatex,
  [rehypeKatex, REHYPE_KATEX_OPTIONS],
];

/** Elements that can hold the last line of a text; anything else is part of a line. */
const BLOCKS = new Set(['p', 'ul', 'ol', 'li', 'blockquote', 'pre', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'details', 'summary', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

/**
 * Marks the block that holds the last word. The mark goes on the whole block, not on its last element:
 * a paragraph can end in plain words after a piece of code, and the text's end is after those words.
 */
function rehypeMarkEnd() {
  return (tree: HastNode) => {
    let end: HastNode | undefined;
    let node: HastNode | undefined = tree;
    while (node) {
      const children: HastNode[] | undefined = node.children?.filter((child) => child.type === 'element' || (child.type === 'text' && child.value?.trim()));
      const last: HastNode | undefined = children?.[children.length - 1];
      const inside: boolean = last?.type === 'element' && (BLOCKS.has(last.tagName ?? '') || (node.tagName === 'pre' && last.tagName === 'code'));
      node = inside ? last : undefined;
      end = node ?? end;
    }
    if (!end) return;
    const { className } = end.properties ?? {};
    end.properties = { ...end.properties, className: [...(Array.isArray(className) ? className as string[] : className ? [String(className)] : []), 'arriving'] };
  };
}

const ARRIVING_PLUGINS: PluggableList = [...REHYPE_PLUGINS, rehypeMarkEnd];

interface MarkdownRendererProps {
  reviewedPreviews?: boolean;
  content: string;
  className?: string;
  searchQuery?: string;
  suppressImages?: boolean;
  currentDocumentPath?: string;
  onOpenWorkspacePath?: (path: string, basePath?: string) => void | Promise<void>;
  pathLinkPrefixes?: string[];
  pathLinkAliases?: Record<string, string>;
  onOpenBeadId?: (target: BeadLinkTarget) => void | Promise<void>;
  workspaceAgentId?: string;
  /** An @agent or $skill the `References` around it know is drawn as a chip. */
  references?: boolean;
  /** Render Google's share-generated map embeds in chat messages. */
  embedGoogleMaps?: boolean;
  /** The text is still being written: the blue block (`.arriving`) stands at its true end. */
  arriving?: boolean;
  /**
   * Document views only: scroll to the URL hash when the view first mounts, and write the hash
   * when an in-document link is followed. Chat messages leave it off, because footnote and
   * heading ids repeat from message to message and a hash from one would pull the chat to another.
   */
  syncLocationHash?: boolean;
}

interface MarkdownAstNode {
  type?: string;
  tagName?: string;
  properties?: { href?: unknown };
  value?: string;
  alt?: string;
  children?: MarkdownAstNode[];
  data?: {
    hProperties?: Record<string, unknown>;
  };
}

interface MarkdownNodeProps {
  node?: { tagName?: string };
}

type HeadingProps = React.HTMLAttributes<HTMLHeadingElement> & MarkdownNodeProps & {
  children?: React.ReactNode;
};

type ParagraphProps = React.HTMLAttributes<HTMLParagraphElement> & MarkdownNodeProps & {
  children?: React.ReactNode;
};

type PreProps = React.HTMLAttributes<HTMLPreElement> & MarkdownNodeProps & {
  children?: React.ReactNode;
};

function getGoogleMapsEmbedUrl(node?: MarkdownAstNode): string | null {
  // Only a standalone link, never arbitrary HTML or a normal Maps page.
  const children = node?.children;
  if (children?.length !== 1 || children[0].tagName !== 'a') return null;
  const href = children[0].properties?.href;
  if (typeof href !== 'string') return null;

  try {
    const url = new URL(href);
    if (url.protocol !== 'https:' || url.hostname !== 'www.google.com' || url.pathname !== '/maps/embed') return null;
    if (!url.searchParams.get('pb')) return null;
    return url.href;
  } catch {
    return null;
  }
}

type ListItemProps = React.LiHTMLAttributes<HTMLLIElement> & MarkdownNodeProps & {
  children?: React.ReactNode;
};

type TableCellProps = React.TdHTMLAttributes<HTMLTableCellElement> & MarkdownNodeProps & {
  children?: React.ReactNode;
};

type TableHeaderProps = React.ThHTMLAttributes<HTMLTableHeaderCellElement> & MarkdownNodeProps & {
  children?: React.ReactNode;
};

type MarkdownLinkProps = React.AnchorHTMLAttributes<HTMLAnchorElement> & MarkdownNodeProps & {
  children?: React.ReactNode;
  href?: string;
};

const MarkdownLinkContext = createContext(false);

function InlineCodeContent({
  codeString,
  children,
  pathLinkPrefixes,
  pathLinkAliases,
  currentDocumentPath,
  onOpenWorkspacePath,
}: {
  codeString: string;
  children?: React.ReactNode;
  pathLinkPrefixes?: string[];
  pathLinkAliases?: Record<string, string>;
  currentDocumentPath?: string;
  onOpenWorkspacePath?: (path: string, basePath?: string) => void | Promise<void>;
}) {
  const isInsideMarkdownLink = useContext(MarkdownLinkContext);

  if (isInsideMarkdownLink) {
    return <>{children}</>;
  }

  return renderInlinePathReferences(codeString, {
    prefixes: pathLinkPrefixes,
    aliases: pathLinkAliases,
    onOpenPath: onOpenWorkspacePath
      ? (path: string) => onOpenWorkspacePath(path, currentDocumentPath)
      : undefined,
  });
}

function slugifyHeadingText(text: string): string {
  const normalized = text
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');

  return normalized || 'section';
}

function collectMarkdownAstText(node?: MarkdownAstNode): string {
  if (!node) return '';

  let result = '';
  if (typeof node.value === 'string') result += node.value;
  if (typeof node.alt === 'string') result += node.alt;
  if (Array.isArray(node.children)) {
    node.children.forEach((child) => {
      result += collectMarkdownAstText(child);
    });
  }

  return result;
}

function walkMarkdownAst(node: MarkdownAstNode | undefined, visit: (node: MarkdownAstNode) => void): void {
  if (!node) return;
  visit(node);
  if (!Array.isArray(node.children)) return;
  node.children.forEach((child) => walkMarkdownAst(child, visit));
}

function remarkStableHeadingIds() {
  return (tree: MarkdownAstNode) => {
    const headingSlugCounts = new Map<string, number>();

    walkMarkdownAst(tree, (node) => {
      if (node.type !== 'heading') return;

      const baseSlug = slugifyHeadingText(collectMarkdownAstText(node));
      const seenCount = headingSlugCounts.get(baseSlug) ?? 0;
      headingSlugCounts.set(baseSlug, seenCount + 1);
      const id = seenCount === 0 ? baseSlug : `${baseSlug}-${seenCount}`;

      node.data ??= {};
      node.data.hProperties ??= {};
      node.data.hProperties.id = id;
    });
  };
}

function highlightText(text: string, query: string): React.ReactNode {
  if (!query.trim()) return text;

  const regex = new RegExp(`(${escapeRegex(query)})`, 'gi');
  const parts = text.split(regex);

  return parts.map((part, i) =>
    i % 2 === 1 ? (
      <mark key={i} className="search-highlight">{part}</mark>
    ) : part,
  );
}

type ParsedElement = React.ReactElement<{ children?: React.ReactNode; node?: { tagName?: string }; className?: string }>;

/** Code, links and formulas are drawn as they are, with no paths, references or matches looked for in them. */
function isLeftAlone({ type, props }: ParsedElement): boolean {
  const tagName = typeof type === 'string' ? type : '';
  const markdownTagName = props.node?.tagName ?? '';
  if (tagName === 'code' || tagName === 'pre' || tagName === 'a' || markdownTagName === 'code' || markdownTagName === 'pre' || markdownTagName === 'a') {
    return true;
  }

  // Skip KaTeX subtrees: their inner spans are pure presentation (math
  // glyphs) and walking them for path-linkification / search-highlighting
  // is both pointless and a real cost on every render of a message that
  // contains equations.
  const className = props.className ?? '';
  return typeof className === 'string' && (className.includes('katex') || className === 'math');
}

/** Stands for code, a link, a formula, a picture or a chip: no reference begins right after one, and no name goes on in one. */
const NO_BOUNDARY = '\uFFFC';

/** What an element that is not walked into adds to the line. */
const lineMark = ({ type }: ParsedElement) => (type === 'br' ? '\n' : NO_BOUNDARY);

/** What `peekLine` sees after each piece that `processChildren` passes, the first piece last. The line is read once, from its end. */
function readAhead(children: React.ReactNode): string[] {
  // null is the edge of a block, where a line ends without a character for it
  const pieces: Array<string | null> = [];
  const walk = (nodes: React.ReactNode) => React.Children.forEach(nodes, (child) => {
    if (typeof child === 'string') pieces.push(child);
    if (!React.isValidElement<ParsedElement['props']>(child)) return;
    if (isLeftAlone(child) || !child.props.children) {
      pieces.push(lineMark(child));
      return;
    }
    const isBlock = BLOCKS.has((typeof child.type === 'string' ? child.type : child.props.node?.tagName) ?? '');
    if (isBlock) pieces.push(null);
    walk(child.props.children);
    if (isBlock) pieces.push(null);
  });
  walk(children);

  const ahead: string[] = [];
  let after = '';
  for (const piece of pieces.reverse()) {
    if (piece !== null) ahead.push(after);
    after = piece === null ? '\n' : peekLine(piece, after);
  }
  return ahead;
}

function processChildren(
  children: React.ReactNode,
  options: {
    searchQuery?: string;
    pathLinkPrefixes?: string[];
    pathLinkAliases?: Record<string, string>;
    onOpenWorkspacePath?: (path: string) => void | Promise<void>;
    references?: boolean;
  } = {},
  /** The line the children go on with, through any formatting. The walk adds each piece as it passes it, once, and takes what follows it off `ahead`. */
  line = { before: '', ahead: options.references ? readAhead(children) : [] },
): React.ReactNode {
  const { searchQuery, pathLinkPrefixes, pathLinkAliases, onOpenWorkspacePath, references } = options;
  const renderWords = (text: string) => highlightText(text, searchQuery ?? '');

  return React.Children.map(children, (child) => {
    if (typeof child === 'string') {
      const { before } = line;
      const after = line.ahead.pop();
      line.before = carryLine(before, child);
      const renderPlainText = references
        ? (text: string, atStart?: boolean, atEnd?: boolean) => renderInlineChips(text, {
            renderText: renderWords, searchQuery, before: atStart ? before : '', after: atEnd ? after : '',
          })
        : renderWords;
      return renderInlinePathReferences(child, {
        prefixes: pathLinkPrefixes,
        aliases: pathLinkAliases,
        onOpenPath: onOpenWorkspacePath,
        renderPlainText,
      });
    }

    if (!React.isValidElement<ParsedElement['props']>(child)) return child;

    if (!isLeftAlone(child) && child.props.children) {
      return React.cloneElement(child, {
        children: processChildren(child.props.children, options, line),
      });
    }

    line.before = carryLine(line.before, lineMark(child));
    line.ahead.pop();
    return child;
  });
}

function isWorkspacePathLink(href: string): boolean {
  if (!href) return false;
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith('#')) return false;
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed)) return false;
  if (trimmed.startsWith('//')) return false;
  return true;
}

function decodeWorkspacePathLink(href: string): string {
  try {
    return decodeURIComponent(href);
  } catch {
    return href;
  }
}

function canHandleBeadLink(
  url: string,
  options: {
    currentDocumentPath?: string;
    workspaceAgentId?: string;
    onOpenBeadId?: MarkdownRendererProps['onOpenBeadId'];
  } = {},
): boolean {
  if (!options.onOpenBeadId) return false;
  return parseBeadLinkHref(url, {
    currentDocumentPath: options.currentDocumentPath,
    workspaceAgentId: options.workspaceAgentId,
  }) !== null;
}

function transformMarkdownUrl(
  url: string,
  options: {
    currentDocumentPath?: string;
    workspaceAgentId?: string;
    onOpenBeadId?: MarkdownRendererProps['onOpenBeadId'];
  } = {},
): string {
  if (canHandleBeadLink(url, options) || isWorkspacePathLink(url)) {
    return url;
  }
  return defaultUrlTransform(url);
}

function splitWorkspaceLinkTarget(href: string): { path: string; fragment: string | null } {
  const trimmed = href.trim();
  const hashIndex = trimmed.indexOf('#');
  const rawPath = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
  const rawFragment = hashIndex >= 0 ? trimmed.slice(hashIndex + 1) : '';

  return {
    path: decodeWorkspacePathLink(rawPath).trim(),
    fragment: rawFragment ? decodeWorkspacePathLink(rawFragment).trim() : null,
  };
}

function normalizeWorkspaceLinkTarget(href: string): string {
  return splitWorkspaceLinkTarget(href).path;
}

function getWorkspaceLinkFragment(href: string): string | null {
  return splitWorkspaceLinkTarget(href).fragment;
}

/** Exact whitespace-delimited language class, so `flow-json` stays a code fence. */
function hasFlowLanguageClass(className: string): boolean {
  return /(?:^|\s)language-flow(?:\s|$)/.test(className);
}

/** The same exact match for `bars`, so `bars-json` stays a code fence. */
function hasBarsLanguageClass(className: string): boolean {
  return /(?:^|\s)language-bars(?:\s|$)/.test(className);
}

/** A diff, by either of the names it is written under. */
function hasDiffLanguageClass(className: string): boolean {
  return /(?:^|\s)language-(?:diff|patch)(?:\s|$)/.test(className);
}

function CodeBlock({ code, language, highlightedHtml, arriving = false }: {
  code: string;
  language: string;
  highlightedHtml?: string;
  arriving?: boolean;
}) {
  const end = arriving ? 'arriving' : undefined;
  return (
    <div className="code-block-wrapper">
      <CodeBlockActions code={code} language={language} />
      <pre className="hljs">
        <span className="code-lang">{language}</span>
        {highlightedHtml
          ? <code className={end} dangerouslySetInnerHTML={{ __html: highlightedHtml }} />
          : <code className={end}>{code}</code>
        }
      </pre>
    </div>
  );
}

/** A ```flow fence renders a diagram when its JSON is valid, otherwise a code block. */
function FlowFence({ code }: { code: string }) {
  const parsed = parseFlowSpec(code);
  if (!parsed.ok) return <CodeBlock code={code} language="flow" />;
  return <FlowBlock spec={parsed.spec} />;
}

/** A ```bars fence renders a bar list when its JSON is valid, otherwise a code block. */
function BarsFence({ code, renderText }: { code: string; renderText: (text: string) => React.ReactNode }) {
  const parsed = parseBarsSpec(code);
  if (!parsed.ok) return <CodeBlock code={code} language="bars" />;
  return <BarsBlock spec={parsed.spec} renderText={renderText} />;
}

/** A ```diff fence is drawn as the changes of each file it names. Without a changed line it is a code block. */
function DiffFence({ code, language, arriving }: { code: string; language: string; arriving: boolean }) {
  const files = useMemo(() => parsePatch(code), [code]);
  if (!files) return <CodeBlock code={code} language={language} arriving={arriving} />;
  return files.map(({ path, rows, source }, i) => (
    <DiffBlock key={i} path={path} rows={rows} arriving={arriving && i === files.length - 1}
      tools={<CodeBlockActions code={source} language={language} />} />
  ));
}

/** Render markdown content with syntax highlighting, search highlighting, inline path refs, and in-doc anchors. */
export function MarkdownRenderer({
  reviewedPreviews = false,
  content,
  className = '',
  searchQuery,
  suppressImages,
  currentDocumentPath,
  onOpenWorkspacePath,
  pathLinkPrefixes,
  pathLinkAliases,
  onOpenBeadId,
  workspaceAgentId,
  references = false,
  embedGoogleMaps = false,
  arriving = false,
  syncLocationHash = false,
}: MarkdownRendererProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  const childOptions = useMemo(() => ({
    searchQuery,
    pathLinkPrefixes,
    pathLinkAliases,
    onOpenWorkspacePath: onOpenWorkspacePath
      ? (path: string) => onOpenWorkspacePath(path, currentDocumentPath)
      : undefined,
    references,
  }), [searchQuery, pathLinkPrefixes, pathLinkAliases, onOpenWorkspacePath, currentDocumentPath, references]);

  const scrollToAnchorId = useCallback((anchorId: string, behavior: ScrollBehavior = 'smooth') => {
    const root = containerRef.current;
    if (!root || !anchorId) return false;

    const escapedAnchorId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(anchorId)
      : anchorId.replace(/([ #;?%&,.+*~':"!^$[\]()=>|/@])/g, '\\$1');

    const target = root.querySelector<HTMLElement>(`#${escapedAnchorId}, a[name="${escapedAnchorId}"]`);
    if (!target) return false;

    target.scrollIntoView({ behavior, block: 'start' });
    return true;
  }, []);

  const updateLocationHash = useCallback((anchorId: string) => {
    if (typeof window !== 'undefined' && window.history?.replaceState) {
      // Keep the history state: the back navigator stores its guard marker there.
      window.history.replaceState(window.history.state, '', `#${anchorId}`);
    }
  }, []);

  const scrollToAnchor = useCallback((href: string, behavior: ScrollBehavior = 'smooth') => {
    const rawAnchor = href.replace(/^#/, '').trim();
    if (!rawAnchor) return false;

    const anchorId = decodeWorkspacePathLink(rawAnchor);
    const didScroll = scrollToAnchorId(anchorId, behavior);
    if (didScroll && syncLocationHash) {
      updateLocationHash(anchorId);
    }
    return didScroll;
  }, [scrollToAnchorId, syncLocationHash, updateLocationHash]);

  useEffect(() => {
    if (!syncLocationHash || typeof window === 'undefined') return undefined;
    const rawHash = window.location.hash.replace(/^#/, '').trim();
    if (!rawHash) return undefined;

    const frame = window.requestAnimationFrame(() => {
      scrollToAnchor(`#${rawHash}`, 'auto');
    });

    return () => window.cancelAnimationFrame(frame);
  }, [syncLocationHash, scrollToAnchor]);

  const components = useMemo(() => {
    const createHeading = (Tag: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6') =>
      ({ children, node, ...props }: HeadingProps) => {
        void node;
        return <Tag {...props}>{processChildren(children, childOptions)}</Tag>;
      };

    return {
      h1: createHeading('h1'),
      h2: createHeading('h2'),
      h3: createHeading('h3'),
      h4: createHeading('h4'),
      h5: createHeading('h5'),
      h6: createHeading('h6'),
      p: ({ children, node, ...props }: ParagraphProps) => {
        const mapUrl = embedGoogleMaps ? getGoogleMapsEmbedUrl(node as MarkdownAstNode) : null;
        if (mapUrl) {
          return (
            <div className="google-map-embed">
              <p {...props}>{processChildren(children, childOptions)}</p>
              <iframe
                src={mapUrl}
                title="Google Maps"
                loading="lazy"
                referrerPolicy="strict-origin-when-cross-origin"
                allowFullScreen
              />
            </div>
          );
        }
        return <p {...props}>{processChildren(children, childOptions)}</p>;
      },
      li: ({ children, node, ...props }: ListItemProps) => {
        void node;
        return <li {...props}>{processChildren(children, childOptions)}</li>;
      },
      td: ({ children, node, ...props }: TableCellProps) => {
        void node;
        return <td {...props}>{processChildren(children, childOptions)}</td>;
      },
      th: ({ children, node, ...props }: TableHeaderProps) => {
        void node;
        return <th {...props}>{processChildren(children, childOptions)}</th>;
      },
      // FlowBlock and BarsBlock are figures, not code plates. Drop react-markdown's
      // outer <pre> only for flow and bars fences so its padding/background cannot
      // wrap the figure, nor a diff, which brings its own; every other fence keeps the default <pre>.
      pre: ({ children, node, ...props }: PreProps) => {
        void node;
        const child = React.Children.toArray(children)[0];
        const childClassName = React.isValidElement<{ className?: string }>(child)
          ? child.props.className ?? ''
          : '';
        if (hasFlowLanguageClass(childClassName) || hasBarsLanguageClass(childClassName) || hasDiffLanguageClass(childClassName)) {
          return <>{children}</>;
        }
        return <pre {...props}>{children}</pre>;
      },
      code: ({ className: codeClassName, children, ...props }: { className?: string; children?: React.ReactNode }) => {
        const match = /language-(\w+)/.exec(codeClassName || '');
        const lang = match ? match[1] : '';
        const codeString = String(children).replace(/\n$/, '');
        const writing = /(?:^|\s)arriving(?:\s|$)/.test(codeClassName || '');
        const inline = !codeClassName;

        if (!inline && hasFlowLanguageClass(codeClassName || '')) {
          return <FlowFence code={codeString} />;
        }

        if (!inline && hasBarsLanguageClass(codeClassName || '')) {
          return <BarsFence code={codeString} renderText={(text) => highlightText(text, childOptions.searchQuery ?? '')} />;
        }

        if (!inline && hasDiffLanguageClass(codeClassName || '')) {
          return <DiffFence code={codeString} language={lang} arriving={writing} />;
        }

        if (!inline && lang) {
          try {
            // Only the languages Nerve registers get colour. Anything else (text, console,
            // output, log, java) stays plain: guessing paints command output as code.
            // Colour for a long block that is still being written would be worked out again for every word.
            const highlighted = hljs.getLanguage(lang) && !(writing && codeString.length > 4000)
              ? hljs.highlight(codeString, { language: lang }).value
              : '';

            return (
              <CodeBlock
                code={codeString}
                language={lang}
                highlightedHtml={sanitizeHtml(highlighted)}
                arriving={writing}
              />
            );
          } catch {
            return <CodeBlock code={codeString} language={lang} arriving={writing} />;
          }
        }

        const inlineContent = inline
          ? (
            <InlineCodeContent
              codeString={codeString}
              pathLinkPrefixes={pathLinkPrefixes}
              pathLinkAliases={pathLinkAliases}
              currentDocumentPath={currentDocumentPath}
              onOpenWorkspacePath={onOpenWorkspacePath}
            >
              {children}
            </InlineCodeContent>
          )
          : children;

        return (
          <code className={codeClassName} {...props}>
            {inlineContent}
          </code>
        );
      },
      table: ({ children }: { children?: React.ReactNode }) => (
        <div className="table-wrapper">
          <table className="markdown-table">{children}</table>
        </div>
      ),
      a: ({ children, href, className: linkClassName, node, ...props }: MarkdownLinkProps) => {
        void node;
        if (!href) {
          return <span>{children}</span>;
        }

        const mergedClassName = [linkClassName, 'markdown-link'].filter(Boolean).join(' ');

        if (href.trim().startsWith('#')) {
          return (
            <a
              {...props}
              href={href}
              className={mergedClassName}
              onClick={(event) => {
                event.preventDefault();
                scrollToAnchor(href);
              }}
            >
              {children}
            </a>
          );
        }

        const beadTarget = parseBeadLinkHref(href, { currentDocumentPath, workspaceAgentId });
        if (onOpenBeadId && beadTarget) {
          return (
            <a
              {...props}
              href={href}
              className={mergedClassName}
              onClick={(event) => {
                event.preventDefault();
                Promise.resolve()
                  .then(() => onOpenBeadId(beadTarget))
                  .catch((error) => {
                    console.error('Failed to open bead link:', error);
                  });
              }}
            >
              {children}
            </a>
          );
        }

        if (onOpenWorkspacePath && isWorkspacePathLink(href)) {
          const normalizedTarget = normalizeWorkspaceLinkTarget(href);
          const fragment = getWorkspaceLinkFragment(href);
          return (
            <MarkdownLinkContext.Provider value={true}>
              <a
                {...props}
                href={href}
                className={mergedClassName}
                onClick={(event) => {
                  event.preventDefault();
                  Promise.resolve()
                    .then(() => onOpenWorkspacePath(normalizedTarget, currentDocumentPath))
                    .then(() => {
                      if (fragment) {
                        updateLocationHash(fragment);
                      }
                    })
                    .catch((error) => {
                      console.error('Failed to open workspace path link:', error);
                    });
                }}
              >
                {children}
              </a>
              {reviewedPreviews && <PreviewAction href={href} />}
            </MarkdownLinkContext.Provider>
          );
        }

        return (
          <MarkdownLinkContext.Provider value={true}>
            <a
              {...props}
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className={mergedClassName}
            >
              {children}
            </a>
          </MarkdownLinkContext.Provider>
        );
      },
      ...(suppressImages ? { img: () => null } : {}),
    };
  }, [
    childOptions,
    reviewedPreviews,
    embedGoogleMaps,
    currentDocumentPath,
    onOpenBeadId,
    onOpenWorkspacePath,
    pathLinkPrefixes,
    pathLinkAliases,
    scrollToAnchor,
    suppressImages,
    updateLocationHash,
    workspaceAgentId,
  ]);

  return (
    <div ref={containerRef} className={`markdown-content ${className}`}>
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={arriving ? ARRIVING_PLUGINS : REHYPE_PLUGINS}
        urlTransform={(url) => transformMarkdownUrl(url, {
          currentDocumentPath,
          workspaceAgentId,
          onOpenBeadId,
        })}
        components={components}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
